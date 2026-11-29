"""Shared batch-settlement helpers: salts, charge counts, voucher store, claim selection."""

from __future__ import annotations

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.charge_counts import (
        CHARGE_COUNTS_METADATA_KEY,
        charge_counts_metadata,
        parse_charge_counts_metadata,
    )
    from x402.mechanisms.evm.batch_settlement.claims import (
        apply_claimed_totals,
        select_claimable_vouchers,
    )
    from x402.mechanisms.evm.batch_settlement.storage import Channel, InMemoryChannelStorage
    from x402.mechanisms.evm.batch_settlement.types import ChannelConfig
    from x402.mechanisms.evm.batch_settlement.utils import (
        compute_channel_id,
        is_onchain_state_fresh,
        normalize_channel_salt,
        pack_refund_authorizer_salt,
        unpack_refund_authorizer,
    )
    from x402.mechanisms.evm.batch_settlement.voucher_store import (
        MAX_PENDING_TTL_MS,
        MIN_PENDING_TTL_MS,
        advertised_voucher_managers,
        commit_voucher_charge,
        default_onchain_state_ttl_ms,
        is_facilitator_managed,
        payment_response_extra,
        pending_ttl_ms,
        request_context_ttl_ms,
        voucher_store_mode,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:8453"
REFUND_AUTHORIZER = "0xaaaabbbbccccddddeeeeffffaaaabbbbccccdddd"


class TestChannelSalt:
    @pytest.mark.parametrize(
        ("salt", "expected"),
        [
            (0, "0x" + "00" * 32),
            (17, "0x" + "00" * 31 + "11"),
            ("0x11", "0x" + "00" * 31 + "11"),
            ("0x" + "ab" * 32, "0x" + "ab" * 32),
        ],
    )
    def test_normalize(self, salt, expected):
        assert normalize_channel_salt(salt) == expected

    @pytest.mark.parametrize("salt", [-1, 1 << 256, True, "11", "0x", "0x01" + "00" * 32, "0xzz"])
    def test_normalize_rejects_invalid(self, salt):
        with pytest.raises(ValueError):
            normalize_channel_salt(salt)

    def test_increment_style_salts_use_low_96_bits(self):
        a = pack_refund_authorizer_salt("0x" + "00" * 31 + "11", REFUND_AUTHORIZER)
        b = pack_refund_authorizer_salt("0x" + "00" * 31 + "12", REFUND_AUTHORIZER)
        assert a != b
        assert a == pack_refund_authorizer_salt("0x11", REFUND_AUTHORIZER)
        assert a == "0x" + "00" * 11 + "11" + REFUND_AUTHORIZER[2:]
        assert unpack_refund_authorizer(a).lower() == REFUND_AUTHORIZER

    def test_keeps_high_12_bytes_when_nonzero(self):
        salt = "0xabc1230000000000000000000000000000000000000000000000000000000099"
        packed = pack_refund_authorizer_salt(salt, REFUND_AUTHORIZER)
        assert packed == "0x" + salt[2:26] + REFUND_AUTHORIZER[2:]

    def test_salt_above_2_pow_96_with_zero_high_bytes_is_truncated(self):
        low = pack_refund_authorizer_salt(1, REFUND_AUTHORIZER)
        wrapped = pack_refund_authorizer_salt(1 + (1 << 96), REFUND_AUTHORIZER)
        assert low == wrapped


class TestChargeCounts:
    def test_round_trip(self):
        metadata = charge_counts_metadata([1, 0, 3])
        assert metadata == {CHARGE_COUNTS_METADATA_KEY: [1, 0, 3]}
        assert parse_charge_counts_metadata(metadata) == [1, 0, 3]

    def test_empty_counts_have_no_metadata(self):
        assert charge_counts_metadata([]) is None

    @pytest.mark.parametrize(
        "metadata",
        [
            None,
            {},
            {CHARGE_COUNTS_METADATA_KEY: "1"},
            {CHARGE_COUNTS_METADATA_KEY: [1, -1]},
            {CHARGE_COUNTS_METADATA_KEY: [True]},
            {CHARGE_COUNTS_METADATA_KEY: [1.5]},
            {CHARGE_COUNTS_METADATA_KEY: [float(2**53)]},
        ],
    )
    def test_malformed_is_none(self, metadata):
        assert parse_charge_counts_metadata(metadata) is None

    def test_integral_floats_are_accepted(self):
        assert parse_charge_counts_metadata({CHARGE_COUNTS_METADATA_KEY: [2.0]}) == [2]


class TestVoucherManagerExtra:
    def test_mode_from_requirements_extra(self):
        assert voucher_store_mode(None) == "self"
        assert voucher_store_mode({"voucherManager": "server"}) == "self"
        assert voucher_store_mode({"voucherManager": "facilitator"}) == "facilitator"
        assert is_facilitator_managed({"voucherManager": "facilitator"}) is True

    @pytest.mark.parametrize(
        ("extra", "expected"),
        [
            (None, ["server"]),
            ({}, ["server"]),
            ({"voucherManager": ["server", "facilitator"]}, ["server", "facilitator"]),
            ({"voucherManager": ["facilitator", "bogus"]}, ["facilitator"]),
            ({"voucherManager": "facilitator"}, []),
        ],
    )
    def test_advertised_managers(self, extra, expected):
        assert advertised_voucher_managers(extra) == expected


class TestTtls:
    @pytest.mark.parametrize(
        ("seconds", "expected"),
        [
            (None, MIN_PENDING_TTL_MS),
            (0, MIN_PENDING_TTL_MS),
            (60, 60_000),
            (10**6, MAX_PENDING_TTL_MS),
        ],
    )
    def test_pending_ttl_is_clamped(self, seconds, expected):
        assert pending_ttl_ms(seconds) == expected

    def test_request_context_ttl_adds_grace_and_caps_at_24h(self):
        assert request_context_ttl_ms(0) == 15_000
        assert request_context_ttl_ms(60) == 70_000
        assert request_context_ttl_ms(10**9) == 24 * 60 * 60 * 1000 + 10_000

    def test_default_onchain_state_ttl(self):
        assert default_onchain_state_ttl_ms(0) == 30_000
        assert default_onchain_state_ttl_ms(900) == 300_000
        assert default_onchain_state_ttl_ms(120) == 40_000

    def test_pending_withdrawal_is_never_fresh(self):
        assert is_onchain_state_fresh(1000, 0, 500, 1200) is True
        assert is_onchain_state_fresh(1000, 5, 500, 1200) is False
        assert is_onchain_state_fresh(1000, 0, 500, 1600) is False
        assert is_onchain_state_fresh(None, 0, 500, 1200) is False
        assert is_onchain_state_fresh(1000, 0, 0, 1000) is False


def test_payment_response_extra_key_order():
    out = payment_response_extra({"channelId": "x"}, charged_amount="5", charge_count=1)
    assert list(out) == ["channelState", "chargedAmount", "chargeCount"]
    assert list(payment_response_extra({"channelId": "x"})) == ["channelState"]


def _config(salt: int = 1) -> ChannelConfig:
    return ChannelConfig(
        payer="0x" + "11" * 20,
        payer_authorizer="0x" + "00" * 20,
        receiver="0x" + "22" * 20,
        receiver_authorizer="0x" + "44" * 20,
        token="0x" + "55" * 20,
        withdraw_delay=900,
        salt=normalize_channel_salt(salt),
    )


def _channel(salt: int = 1, *, charged: str = "100", claimed: str = "0", last: int = 0) -> Channel:
    config = _config(salt)
    return Channel(
        channel_id=compute_channel_id(config, NETWORK),
        channel_config=config,
        charged_cumulative_amount=charged,
        signed_max_claimable=charged,
        signature="0xsig",
        balance="1000",
        total_claimed=claimed,
        last_request_timestamp=last,
    )


class TestCommitVoucherCharge:
    def _store(self, channel: Channel) -> InMemoryChannelStorage:
        storage = InMemoryChannelStorage()
        storage.update_channel(channel.channel_id, lambda _c: channel)
        return storage

    def test_commits_increment(self):
        ch = _channel(charged="100")
        storage = self._store(ch)
        voucher = {"maxClaimableAmount": "150", "signature": "0xnew"}

        out = commit_voucher_charge(
            storage, ch.channel_id, increment=50, signed_cap=150, voucher=voucher, now=7
        )

        assert out.status == "committed"
        stored = storage.get(ch.channel_id)
        assert stored.charged_cumulative_amount == "150"
        assert stored.signed_max_claimable == "150"
        assert stored.signature == "0xnew"
        assert stored.last_request_timestamp == 7

    def test_cap_exceeded_leaves_row(self):
        ch = _channel(charged="100")
        storage = self._store(ch)

        out = commit_voucher_charge(
            storage,
            ch.channel_id,
            increment=60,
            signed_cap=150,
            voucher={"maxClaimableAmount": "150"},
        )

        assert out.status == "cap_exceeded"
        assert storage.get(ch.channel_id).charged_cumulative_amount == "100"

    def test_watermark_mismatch(self):
        ch = _channel(charged="100")
        out = commit_voucher_charge(
            self._store(ch),
            ch.channel_id,
            increment=10,
            signed_cap=500,
            voucher={"maxClaimableAmount": "500"},
            expected_charged=90,
        )
        assert out.status == "watermark_mismatch"
        assert out.charged == "100"

    def test_missing_row_recovers_from_snapshot_only_when_allowed(self):
        ch = _channel(charged="0")
        storage = InMemoryChannelStorage()
        voucher = {"maxClaimableAmount": "10"}

        missing = commit_voucher_charge(
            storage,
            ch.channel_id,
            increment=10,
            signed_cap=10,
            voucher=voucher,
            snapshot=ch,
            recover_from_snapshot=False,
        )
        assert missing.status == "missing"
        assert storage.get(ch.channel_id) is None

        recovered = commit_voucher_charge(
            storage, ch.channel_id, increment=10, signed_cap=10, voucher=voucher, snapshot=ch
        )
        assert recovered.status == "committed"
        assert storage.get(ch.channel_id).charged_cumulative_amount == "10"

    def test_guard_balance_rejects_charge_above_balance(self):
        ch = _channel(charged="900")
        storage = self._store(ch)

        out = commit_voucher_charge(
            storage,
            ch.channel_id,
            increment=200,
            signed_cap=1100,
            voucher={"maxClaimableAmount": "1100"},
            guard_balance=True,
        )

        assert out.status == "balance_exceeded"
        assert out.charged == "1100"
        assert storage.get(ch.channel_id).charged_cumulative_amount == "900"

    def test_balance_is_not_guarded_by_default(self):
        ch = _channel(charged="900")
        out = commit_voucher_charge(
            self._store(ch),
            ch.channel_id,
            increment=200,
            signed_cap=1100,
            voucher={"maxClaimableAmount": "1100"},
        )
        assert out.status == "committed"

    def test_guard_balance_ignores_snapshot_older_than_stored_refund(self):
        # A refund landed after verify read the pre-refund balance; the commit must use the
        # stored (post-refund) balance rather than the stale snapshot.
        stored = _channel(charged="1000")
        stored.balance = "1500"
        stored.refund_nonce = 1
        stored.onchain_synced_at = 5_000
        storage = self._store(stored)
        snapshot = _channel(charged="1000")
        snapshot.balance = "5000"
        snapshot.refund_nonce = 0
        snapshot.onchain_synced_at = 4_000

        out = commit_voucher_charge(
            storage,
            stored.channel_id,
            increment=1000,
            signed_cap=2000,
            voucher={"maxClaimableAmount": "2000"},
            snapshot=snapshot,
            guard_balance=True,
        )

        assert out.status == "balance_exceeded"
        row = storage.get(stored.channel_id)
        assert row.balance == "1500"
        assert row.refund_nonce == 1

    def test_guard_balance_ignores_snapshot_older_than_stored_resync(self):
        stored = _channel(charged="100")
        stored.balance = "1000"
        stored.withdraw_requested_at = 77
        stored.onchain_synced_at = 5_000
        storage = self._store(stored)
        snapshot = _channel(charged="100")
        snapshot.balance = "9999"
        snapshot.withdraw_requested_at = 0
        snapshot.onchain_synced_at = 4_000

        out = commit_voucher_charge(
            storage,
            stored.channel_id,
            increment=50,
            signed_cap=150,
            voucher={"maxClaimableAmount": "150"},
            snapshot=snapshot,
            guard_balance=True,
        )

        assert out.status == "committed"
        row = storage.get(stored.channel_id)
        assert row.balance == "1000"
        assert row.withdraw_requested_at == 77
        assert row.onchain_synced_at == 5_000

    def test_fresh_snapshot_clears_withdrawal_and_never_lowers_claimed_or_nonce(self):
        stored = _channel(charged="100", claimed="40")
        stored.withdraw_requested_at = 77
        stored.refund_nonce = 2
        stored.onchain_synced_at = 1_000
        storage = self._store(stored)
        snapshot = _channel(charged="100", claimed="10")
        snapshot.balance = "6000"
        snapshot.withdraw_requested_at = 0
        snapshot.refund_nonce = 2
        snapshot.onchain_synced_at = 2_000

        out = commit_voucher_charge(
            storage,
            stored.channel_id,
            increment=50,
            signed_cap=150,
            voucher={"maxClaimableAmount": "150"},
            snapshot=snapshot,
            guard_balance=True,
        )

        assert out.status == "committed"
        row = storage.get(stored.channel_id)
        assert row.balance == "6000"
        assert row.withdraw_requested_at == 0
        assert row.total_claimed == "40"
        assert row.refund_nonce == 2
        assert row.onchain_synced_at == 2_000


class TestClaimSelection:
    def test_selects_unclaimed_charges_in_order(self):
        channels = [
            _channel(1, charged="100"),
            _channel(2, charged="50", claimed="50"),
            _channel(3),
        ]
        claims = select_claimable_vouchers(channels)
        assert [c.channel.salt for c in claims] == [
            channels[0].channel_config.salt,
            channels[2].channel_config.salt,
        ]
        assert claims[0].total_claimed == "100"

    def test_idle_filter_skips_recent_channels(self):
        recent = _channel(1, last=10_000)
        idle = _channel(2, last=0)
        claims = select_claimable_vouchers([recent, idle], now=10_500, idle_secs=5)
        assert [c.channel.salt for c in claims] == [idle.channel_config.salt]

    def test_apply_claimed_totals_is_monotonic(self):
        ch = _channel(1, charged="100", claimed="80")
        storage = InMemoryChannelStorage()
        storage.update_channel(ch.channel_id, lambda _c: ch)
        claims = select_claimable_vouchers([ch])

        apply_claimed_totals(storage, claims, NETWORK)
        assert storage.get(ch.channel_id).total_claimed == "100"

        stale = select_claimable_vouchers([_channel(1, charged="90", claimed="0")])
        apply_claimed_totals(storage, stale, NETWORK)
        assert storage.get(ch.channel_id).total_claimed == "100"

    def test_idle_filter_never_skips_withdraw_pending_channels(self):
        pending = _channel(1, last=10_000)
        pending.withdraw_requested_at = 1_700_000_000
        busy = _channel(2, last=10_000)

        claims = select_claimable_vouchers([pending, busy], now=10_500, idle_secs=5)

        assert [c.channel.salt for c in claims] == [pending.channel_config.salt]

    def test_cap_at_balance_skips_exhausted_and_caps_claims(self):
        capped = _channel(1, charged="1500")
        exhausted = _channel(2, charged="1500", claimed="1000")
        uncapped = _channel(3, charged="600")

        default = select_claimable_vouchers([capped, exhausted, uncapped])
        assert [c.total_claimed for c in default] == ["1500", "1500", "600"]

        claims = select_claimable_vouchers([capped, exhausted, uncapped], cap_at_balance=True)
        assert [(c.channel.salt, c.total_claimed) for c in claims] == [
            (capped.channel_config.salt, "1000"),
            (uncapped.channel_config.salt, "600"),
        ]

    def test_apply_claimed_totals_lifts_stale_low_balance(self):
        ch = _channel(1, charged="500")
        ch.balance = "200"
        storage = InMemoryChannelStorage()
        storage.update_channel(ch.channel_id, lambda _c: ch)
        claims = select_claimable_vouchers([ch])

        apply_claimed_totals(storage, claims, NETWORK)

        row = storage.get(ch.channel_id)
        assert row.total_claimed == "500"
        assert row.balance == "500"
