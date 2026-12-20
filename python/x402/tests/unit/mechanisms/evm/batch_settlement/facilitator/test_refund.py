"""Facilitator refund: receipt-derived channelState, delegated refunds, pending reconcile."""

from __future__ import annotations

import time

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.errors import (
        ERR_AUTHORIZER_ADDRESS_MISMATCH,
        ERR_RECEIPT_LOGS_UNAVAILABLE,
        ERR_RECEIVER_MISMATCH,
        ERR_REFUND_AUTHORIZER_SIGNATURE,
        ERR_REFUND_TRANSACTION_FAILED,
        ERR_REFUNDED_EVENT_MISMATCH,
        ERR_RPC_READ_FAILED,
        ERR_TRANSACTION_REVERTED,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator import refund as refund_mod
    from x402.mechanisms.evm.batch_settlement.facilitator.refund import (
        execute_refund_with_signature,
        refund_settlement_cache_key,
    )
    from x402.mechanisms.evm.batch_settlement.types import (
        ChannelConfig,
        ChannelState,
        EnrichedRefundPayload,
    )
    from x402.mechanisms.evm.batch_settlement.utils import compute_channel_id
    from x402.mechanisms.evm.constants import ERR_SETTLEMENT_PENDING, TX_STATUS_SUCCESS
    from x402.pending_settlement_store import InMemoryPendingSettlementStore
    from x402.schemas import PaymentRequirements

    from ..receipt_logs import channel_closed_log, claimed_log, deposited_log, refunded_log
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:8453"
PAYER = "0x1111111111111111111111111111111111111111"
RECEIVER = "0x3333333333333333333333333333333333333333"
AUTHORIZER = "0x4444444444444444444444444444444444444444"
TOKEN = "0x5555555555555555555555555555555555555555"
TX_HASH = "0x" + "cd" * 32
WITHDRAW_DELAY = 900


def _config() -> ChannelConfig:
    return ChannelConfig(
        payer=PAYER,
        payer_authorizer=PAYER,
        receiver=RECEIVER,
        receiver_authorizer=AUTHORIZER,
        token=TOKEN,
        withdraw_delay=WITHDRAW_DELAY,
        salt="0x" + "00" * 32,
    )


CHANNEL_ID = compute_channel_id(_config(), NETWORK)


def _requirements(**extra) -> PaymentRequirements:
    return PaymentRequirements(
        scheme="batch-settlement",
        network=NETWORK,
        asset=TOKEN,
        amount="0",
        pay_to=RECEIVER,
        max_timeout_seconds=60,
        extra={"receiverAuthorizer": AUTHORIZER, **extra},
    )


def _payload(
    *, amount: str = "300", nonce: str = "2", signed: bool = True
) -> EnrichedRefundPayload:
    p = EnrichedRefundPayload()
    p.channel_config = _config()
    p.amount = amount
    p.refund_nonce = nonce
    p.claims = []
    p.refund_authorizer_signature = "0x" + "11" * 65 if signed else None
    p.claim_authorizer_signature = None
    return p


def _pre_state(**overrides) -> ChannelState:
    values = {
        "balance": 1000,
        "total_claimed": 100,
        "withdraw_requested_at": 0,
        "refund_nonce": 2,
        "withdraw_amount": 0,
        "read_at": int(time.time() * 1000),
    }
    values.update(overrides)
    return ChannelState(**values)


class _Receipt:
    def __init__(self, logs: list | None, status: int = TX_STATUS_SUCCESS) -> None:
        self.status = status
        self.logs = logs


class _Signer:
    def __init__(self, receipt: _Receipt | None = None, wait_error: Exception | None = None):
        self.receipt = receipt or _Receipt([refunded_log(CHANNEL_ID, 300)])
        self.wait_error = wait_error
        self.write_calls = 0
        self.read_calls = 0

    def read_contract(self, *args, **kwargs):
        self.read_calls += 1

    def write_contract(self, *args, **kwargs) -> str:
        self.write_calls += 1
        return TX_HASH

    def wait_for_transaction_receipt(self, tx_hash: str) -> _Receipt:
        if self.wait_error is not None:
            raise self.wait_error
        return self.receipt


class _Authorizer:
    def __init__(self, address: str = AUTHORIZER) -> None:
        self.address = address
        self.signed = 0

    def sign_typed_data(self, **kwargs) -> str:
        self.signed += 1
        return "0x" + "22" * 65


@pytest.fixture
def pre_state(monkeypatch):
    holder = {"state": _pre_state()}

    def _read(_signer, _channel_id):
        state = holder["state"]
        if isinstance(state, Exception):
            raise state
        return state

    monkeypatch.setattr(refund_mod, "read_channel_state", _read)
    return holder


def _refund(signer, payload=None, **kwargs):
    return execute_refund_with_signature(
        signer, payload or _payload(), _requirements(), kwargs.pop("authorizer", None), **kwargs
    )


class TestRefundChannelState:
    def test_balance_is_pre_read_minus_refunded_amount(self, pre_state):
        out = _refund(_Signer())

        assert out.success is True
        assert out.amount == "300"
        assert out.extra == {
            "channelState": {
                "channelId": CHANNEL_ID,
                "balance": "700",
                "totalClaimed": "100",
                "withdrawRequestedAt": 0,
                "refundNonce": "3",
            }
        }

    def test_balance_omitted_while_withdrawal_pending(self, pre_state):
        pre_state["state"] = _pre_state(withdraw_requested_at=123, withdraw_amount=500)

        out = _refund(_Signer())

        state = out.extra["channelState"]
        assert "balance" not in state
        assert state["withdrawRequestedAt"] == 123

    def test_withdrawal_cleared_when_refund_covers_withdraw_amount(self, pre_state):
        pre_state["state"] = _pre_state(withdraw_requested_at=123, withdraw_amount=300)

        out = _refund(_Signer())

        assert out.extra["channelState"]["withdrawRequestedAt"] == 0

    def test_balance_omitted_for_stale_pre_read(self, pre_state):
        stale_ms = int(time.time() * 1000) - WITHDRAW_DELAY * 500
        pre_state["state"] = _pre_state(read_at=stale_ms)

        out = _refund(_Signer())

        assert "balance" not in out.extra["channelState"]

    def test_same_receipt_deposit_balance_wins(self, pre_state):
        logs = [deposited_log(CHANNEL_ID, 50, 1050), refunded_log(CHANNEL_ID, 300)]

        out = _refund(_Signer(_Receipt(logs)))

        assert out.extra["channelState"]["balance"] == "750"

    def test_channel_closed_reports_empty_channel(self, pre_state):
        logs = [refunded_log(CHANNEL_ID, 300), channel_closed_log(CHANNEL_ID)]

        out = _refund(_Signer(_Receipt(logs)))

        assert out.extra["channelState"] == {
            "channelId": CHANNEL_ID,
            "balance": "0",
            "totalClaimed": "0",
            "withdrawRequestedAt": 0,
            "refundNonce": "3",
        }

    def test_bundled_claim_sets_total_claimed(self, pre_state):
        logs = [claimed_log(CHANNEL_ID, 50, 150), refunded_log(CHANNEL_ID, 300)]

        out = _refund(_Signer(_Receipt(logs)))

        assert out.extra["channelState"]["totalClaimed"] == "150"

    def test_missing_refunded_event_fails(self, pre_state):
        out = _refund(_Signer(_Receipt([])))

        assert out.success is False
        assert out.error_reason == ERR_REFUNDED_EVENT_MISMATCH
        assert out.transaction == TX_HASH

    def test_receipt_without_logs_fails(self, pre_state):
        out = _refund(_Signer(_Receipt(None)))

        assert out.error_reason == ERR_RECEIPT_LOGS_UNAVAILABLE

    def test_reverted_receipt_fails_with_transaction_reverted(self, pre_state):
        out = _refund(_Signer(_Receipt([], status=0)))

        assert out.error_reason == ERR_TRANSACTION_REVERTED

    def test_pre_read_failure_is_rpc_read_failed(self, pre_state):
        pre_state["state"] = RuntimeError("rpc down")
        signer = _Signer()

        out = _refund(signer)

        assert out.error_reason == ERR_RPC_READ_FAILED
        assert signer.write_calls == 0


class TestDelegatedRefund:
    def test_unsigned_refund_rejected_when_not_delegated(self, pre_state):
        signer = _Signer()

        out = _refund(signer, _payload(signed=False), authorizer=_Authorizer())

        assert out.error_reason == ERR_REFUND_AUTHORIZER_SIGNATURE
        assert signer.write_calls == 0

    def test_delegated_refund_signs_with_authorizer(self, pre_state):
        authorizer = _Authorizer()
        signer = _Signer()

        out = _refund(signer, _payload(signed=False), authorizer=authorizer, delegated_refund=True)

        assert out.success is True
        assert authorizer.signed == 1
        assert signer.write_calls == 1

    def test_delegated_refund_requires_matching_receiver_authorizer(self, pre_state):
        authorizer = _Authorizer("0x" + "77" * 20)

        out = _refund(
            _Signer(), _payload(signed=False), authorizer=authorizer, delegated_refund=True
        )

        assert out.error_reason == ERR_AUTHORIZER_ADDRESS_MISMATCH
        assert authorizer.signed == 0

    def test_delegated_refund_validates_channel_config(self, pre_state):
        authorizer = _Authorizer()
        requirements = _requirements()
        requirements.pay_to = "0x" + "88" * 20

        out = execute_refund_with_signature(
            _Signer(), _payload(signed=False), requirements, authorizer, delegated_refund=True
        )

        assert out.error_reason == ERR_RECEIVER_MISMATCH
        assert authorizer.signed == 0


class TestRefundPendingReconcile:
    def _key(self, nonce: str = "2") -> str:
        return refund_settlement_cache_key(CHANNEL_ID, nonce)

    def test_receipt_timeout_records_pending_refund(self, pre_state):
        store = InMemoryPendingSettlementStore()

        out = _refund(_Signer(wait_error=TimeoutError("timeout")), pending_store=store)

        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert store.get(self._key()) == TX_HASH

    def test_retry_reconciles_without_rebroadcast(self, pre_state):
        store = InMemoryPendingSettlementStore()
        store.set(self._key(), TX_HASH)
        pre_state["state"] = _pre_state(balance=700, refund_nonce=3)
        signer = _Signer()

        out = _refund(signer, _payload(amount="999"), pending_store=store)

        assert out.success is True
        assert out.amount == "300"
        assert out.extra["channelState"]["balance"] == "700"
        assert out.extra["channelState"]["refundNonce"] == "3"
        assert signer.write_calls == 0
        assert signer.read_calls == 0
        assert store.get(self._key()) is None

    def test_retry_stays_pending_until_nonce_advances(self, pre_state):
        store = InMemoryPendingSettlementStore()
        store.set(self._key(), TX_HASH)
        pre_state["state"] = _pre_state(refund_nonce=2)

        out = _refund(_Signer(), pending_store=store)

        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert out.transaction == TX_HASH
        assert store.get(self._key()) == TX_HASH

    def test_retry_wait_failure_keeps_entry(self, pre_state):
        store = InMemoryPendingSettlementStore()
        store.set(self._key(), TX_HASH)
        signer = _Signer(wait_error=TimeoutError("timeout"))

        out = _refund(signer, pending_store=store)

        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert store.get(self._key()) == TX_HASH
        assert signer.write_calls == 0

    def test_retry_of_reverted_refund_is_terminal_and_clears_entry(self, pre_state):
        store = InMemoryPendingSettlementStore()
        store.set(self._key(), TX_HASH)

        out = _refund(_Signer(_Receipt([], status=0)), pending_store=store)

        assert out.error_reason == ERR_TRANSACTION_REVERTED
        assert store.get(self._key()) is None

    def test_store_read_error_fails_closed_before_broadcast(self, pre_state):
        class _BrokenStore(InMemoryPendingSettlementStore):
            def get(self, key):
                raise RuntimeError("redis down")

        signer = _Signer()

        out = _refund(signer, pending_store=_BrokenStore())

        assert out.error_reason == ERR_REFUND_TRANSACTION_FAILED
        assert signer.write_calls == 0
        assert signer.read_calls == 0

    def test_store_write_failure_on_timeout_is_terminal(self, pre_state):
        """A broadcast whose pending record cannot be written must not report pending.

        Returning ``settlement_pending`` would invite a retry with nothing to
        reconcile against, which is how a double refund gets sent.
        """

        class _UnwritableStore(InMemoryPendingSettlementStore):
            def set(self, key, tx_hash):
                raise RuntimeError("store unavailable")

        out = _refund(_Signer(wait_error=TimeoutError("timeout")), pending_store=_UnwritableStore())

        assert out.success is False
        assert out.error_reason == ERR_REFUND_TRANSACTION_FAILED
        assert out.transaction == TX_HASH
        assert "failed to persist for retry" in (out.error_message or "")
