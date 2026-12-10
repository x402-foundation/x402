"""Voucher verification re-reads channel state until a just-landed deposit is visible."""

from __future__ import annotations

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.constants import CHANNEL_STATE_REREAD_DELAYS_S
    from x402.mechanisms.evm.batch_settlement.facilitator import voucher
    from x402.mechanisms.evm.batch_settlement.types import ChannelState
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


def _state(balance: int) -> ChannelState:
    return ChannelState(balance=balance, total_claimed=0, withdraw_requested_at=0, refund_nonce=0)


@pytest.fixture
def reads(monkeypatch):
    balances: list[int] = []
    calls: list[str] = []
    sleeps: list[float] = []

    def fake_read(_signer, channel_id):
        calls.append(channel_id)
        return _state(balances[min(len(calls), len(balances)) - 1])

    monkeypatch.setattr(voucher, "read_channel_state", fake_read)
    monkeypatch.setattr(voucher.time, "sleep", sleeps.append)
    return balances, calls, sleeps


def test_covered_on_first_read_does_not_sleep(reads):
    balances, calls, sleeps = reads
    balances.append(100)
    assert voucher._read_channel_state_covering(None, "0xc", 100).balance == 100
    assert len(calls) == 1
    assert sleeps == []


def test_rereads_until_balance_covers(reads):
    balances, calls, sleeps = reads
    balances.extend([0, 50, 100])
    assert voucher._read_channel_state_covering(None, "0xc", 100).balance == 100
    assert len(calls) == 3
    assert sleeps == list(CHANNEL_STATE_REREAD_DELAYS_S[:2])


def test_returns_last_read_when_never_covered(reads):
    balances, calls, sleeps = reads
    balances.append(10)
    assert voucher._read_channel_state_covering(None, "0xc", 100).balance == 10
    assert len(calls) == 1 + len(CHANNEL_STATE_REREAD_DELAYS_S)


def test_zero_floor_still_requires_a_funded_channel(reads):
    balances, calls, _ = reads
    balances.extend([0, 1])
    assert voucher._read_channel_state_covering(None, "0xc", 0).balance == 1
    assert len(calls) == 2
