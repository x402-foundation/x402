"""Unit tests for the in-memory server-side channel storage.

Mirrors go/mechanisms/evm/batch-settlement/server/storage_test.go.
"""

from __future__ import annotations

import threading

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.errors import ERR_INVALID_CHANNEL_ID
    from x402.mechanisms.evm.batch_settlement.storage import (
        Channel,
        FileChannelStorage,
        FileChannelStorageOptions,
        InMemoryChannelStorage,
    )
    from x402.mechanisms.evm.batch_settlement.storage.channel import is_channel_lock_storage
    from x402.mechanisms.evm.batch_settlement.types import ChannelConfig
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)

TEST_CH_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
TEST_CH_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"


def _sample_channel(channel_id: str = TEST_CH_A, charged: str = "10") -> Channel:
    return Channel(
        channel_id=channel_id,
        channel_config=ChannelConfig(
            payer="0x" + "11" * 20,
            payer_authorizer="0x" + "00" * 20,
            receiver="0x" + "22" * 20,
            receiver_authorizer="0x" + "44" * 20,
            token="0x" + "55" * 20,
            withdraw_delay=900,
            salt="0x" + "00" * 31 + "01",
        ),
        charged_cumulative_amount=charged,
        signed_max_claimable="1000",
        signature="0xsig",
        balance="900",
        total_claimed="100",
        last_request_timestamp=1,
    )


class TestGet:
    def test_missing_returns_none(self):
        s = InMemoryChannelStorage()
        assert s.get(TEST_CH_A) is None

    def test_malformed_raises(self):
        s = InMemoryChannelStorage()
        with pytest.raises(ValueError, match=ERR_INVALID_CHANNEL_ID):
            s.get("missing")

    def test_returns_a_copy(self):
        s = InMemoryChannelStorage()
        channel = _sample_channel()
        s.update_channel(channel.channel_id, lambda _: channel)

        got = s.get(channel.channel_id)
        assert got is not None
        got.balance = "9999"

        again = s.get(channel.channel_id)
        assert again is not None
        assert again.balance == "900"  # storage was not mutated


class TestList:
    def test_empty(self):
        assert InMemoryChannelStorage().list() == []

    def test_lists_all_channels(self):
        s = InMemoryChannelStorage()
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A, "1"))
        s.update_channel(TEST_CH_B, lambda _: _sample_channel(TEST_CH_B, "2"))

        ids = sorted(c.channel_id for c in s.list())
        assert ids == [TEST_CH_A, TEST_CH_B]


class TestUpdateChannel:
    def test_returns_updated_when_callback_returns_new(self):
        s = InMemoryChannelStorage()
        result = s.update_channel(TEST_CH_A, lambda _: _sample_channel())
        assert result.status == "updated"
        assert result.channel is not None
        assert result.channel.channel_id == TEST_CH_A

    def test_returns_unchanged_when_callback_returns_same_object(self):
        s = InMemoryChannelStorage()
        s.update_channel(TEST_CH_A, lambda _: _sample_channel())
        result = s.update_channel(TEST_CH_A, lambda current: current)
        assert result.status == "unchanged"

    def test_returns_deleted_when_callback_returns_none(self):
        s = InMemoryChannelStorage()
        s.update_channel(TEST_CH_A, lambda _: _sample_channel())
        result = s.update_channel(TEST_CH_A, lambda _: None)
        assert result.status == "deleted"
        assert s.get(TEST_CH_A) is None

    def test_returns_unchanged_when_deleting_missing_channel(self):
        s = InMemoryChannelStorage()
        result = s.update_channel(TEST_CH_A, lambda _: None)
        assert result.status == "unchanged"

    def test_callback_receives_current_snapshot(self):
        s = InMemoryChannelStorage()
        first = _sample_channel(TEST_CH_A, "10")
        s.update_channel(TEST_CH_A, lambda _: first)

        captured: list[Channel | None] = []

        def cb(current: Channel | None) -> Channel:
            captured.append(current)
            assert current is not None
            return _sample_channel(TEST_CH_A, "20")

        s.update_channel(TEST_CH_A, cb)
        assert len(captured) == 1
        assert captured[0] is not None
        assert captured[0].charged_cumulative_amount == "10"

    def test_callback_snapshot_is_a_copy(self):
        s = InMemoryChannelStorage()
        s.update_channel(TEST_CH_A, lambda _: _sample_channel(TEST_CH_A, "10"))

        def mutating_cb(current: Channel | None) -> Channel | None:
            assert current is not None
            current.balance = "9999"  # mutating the snapshot
            return current  # returning same identity → "unchanged"

        s.update_channel(TEST_CH_A, mutating_cb)
        assert s.get(TEST_CH_A).balance == "900"

    def test_channel_id_is_case_insensitive(self):
        s = InMemoryChannelStorage()
        upper = "0x" + "AB" * 32
        lower = upper.lower()
        s.update_channel(upper, lambda _: _sample_channel(upper, "10"))
        assert s.get(lower) is not None

    def test_malformed_raises(self):
        s = InMemoryChannelStorage()
        with pytest.raises(ValueError, match=ERR_INVALID_CHANNEL_ID):
            s.update_channel("../../evil", lambda _: _sample_channel())

    def test_concurrent_updates_do_not_deadlock(self):
        s = InMemoryChannelStorage()
        s.update_channel(TEST_CH_A, lambda _: _sample_channel())

        def loop() -> None:
            for _ in range(50):
                s.update_channel(TEST_CH_A, lambda c: _sample_channel(TEST_CH_A, "20"))
                s.list()

        threads = [threading.Thread(target=loop) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert s.get(TEST_CH_A) is not None


class TestChannelDataclass:
    def test_to_dict_uses_camel_case(self):
        ch = _sample_channel()
        d = ch.to_dict()
        assert "channelConfig" in d
        assert "chargedCumulativeAmount" in d
        assert "signedMaxClaimable" in d

    def test_round_trip(self):
        ch = _sample_channel()
        ch.onchain_synced_at = 500
        ch.network = "eip155:8453"
        d = ch.to_dict()
        assert "pendingRequest" not in d
        assert "onchainSyncedAt" in d
        assert d["network"] == "eip155:8453"
        assert Channel.from_dict(d) == ch

    def test_legacy_row_without_network_round_trips(self):
        d = _sample_channel().to_dict()
        assert "network" not in d
        assert Channel.from_dict(d).network is None

    def test_copy_is_independent(self):
        ch = _sample_channel()
        c2 = ch.copy()
        c2.balance = "999"
        assert ch.balance == "900"

    def test_copy_preserves_network(self):
        ch = _sample_channel()
        ch.network = "eip155:8453"
        assert ch.copy().network == "eip155:8453"

    def test_legacy_pending_request_field_is_ignored(self):
        d = _sample_channel().to_dict()
        d["pendingRequest"] = {"pendingId": "p", "signedMaxClaimable": "1", "expiresAt": 9}
        assert Channel.from_dict(d) == _sample_channel()


@pytest.fixture(params=["memory", "file"])
def lock_storage(request, tmp_path):
    if request.param == "memory":
        return InMemoryChannelStorage()
    return FileChannelStorage(FileChannelStorageOptions(directory=str(tmp_path)))


class TestChannelLockStorage:
    def test_implements_lock_protocol(self, lock_storage):
        assert is_channel_lock_storage(lock_storage)

    def test_acquire_is_exclusive_until_release(self, lock_storage):
        assert lock_storage.acquire(TEST_CH_A, "p1", 60_000) is True
        assert lock_storage.acquire(TEST_CH_A, "p2", 60_000) is False
        assert lock_storage.is_held(TEST_CH_A) is True
        assert lock_storage.is_held(TEST_CH_A, "p1") is True
        assert lock_storage.is_held(TEST_CH_A, "p2") is False

        lock_storage.release(TEST_CH_A, "p1")

        assert lock_storage.is_held(TEST_CH_A) is False
        assert lock_storage.acquire(TEST_CH_A, "p2", 60_000) is True

    def test_release_by_other_holder_is_noop(self, lock_storage):
        assert lock_storage.acquire(TEST_CH_A, "p1", 60_000) is True
        lock_storage.release(TEST_CH_A, "p2")
        assert lock_storage.is_held(TEST_CH_A, "p1") is True

    def test_expired_hold_can_be_taken_over(self, lock_storage):
        assert lock_storage.acquire(TEST_CH_A, "p1", -1) is True
        assert lock_storage.is_held(TEST_CH_A) is False
        assert lock_storage.acquire(TEST_CH_A, "p2", 60_000) is True

    def test_holds_are_per_channel(self, lock_storage):
        assert lock_storage.acquire(TEST_CH_A, "p1", 60_000) is True
        assert lock_storage.acquire(TEST_CH_B, "p2", 60_000) is True

    def test_channel_id_is_case_insensitive(self, lock_storage):
        assert lock_storage.acquire(TEST_CH_A, "p1", 60_000) is True
        assert lock_storage.is_held(TEST_CH_A.upper().replace("0X", "0x")) is True

    def test_malformed_channel_id_raises(self, lock_storage):
        with pytest.raises(ValueError, match=ERR_INVALID_CHANNEL_ID):
            lock_storage.acquire("missing", "p1", 60_000)

    def test_hold_is_not_a_channel_row(self, lock_storage):
        assert lock_storage.acquire(TEST_CH_A, "p1", 60_000) is True
        assert lock_storage.get(TEST_CH_A) is None
        assert lock_storage.list() == []
