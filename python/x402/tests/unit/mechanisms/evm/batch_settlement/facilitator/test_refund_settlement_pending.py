"""Unit tests for PendingSettlementStore reconciliation on batch-settlement refunds."""

from __future__ import annotations

from typing import Any

import pytest

try:
    from eth_abi import encode
    from eth_utils import event_abi_to_log_topic, to_checksum_address
    from hexbytes import HexBytes
    from web3 import Web3

    from x402.mechanisms.evm.batch_settlement.abi import BATCH_SETTLEMENT_ABI
    from x402.mechanisms.evm.batch_settlement.constants import (
        BATCH_SETTLEMENT_ADDRESS,
        SCHEME_BATCH_SETTLEMENT,
    )
    from x402.mechanisms.evm.batch_settlement.errors import (
        ERR_REFUND_TRANSACTION_FAILED,
        ERR_REFUNDED_EVENT_MISMATCH,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator import refund as refund_mod
    from x402.mechanisms.evm.batch_settlement.facilitator.refund import (
        _refund_settlement_cache_key,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator.scheme import (
        BatchSettlementEvmFacilitator,
    )
    from x402.mechanisms.evm.batch_settlement.types import (
        ChannelConfig,
        ChannelState,
    )
    from x402.mechanisms.evm.batch_settlement.utils import compute_channel_id
    from x402.mechanisms.evm.constants import ERR_SETTLEMENT_PENDING, TX_STATUS_SUCCESS
    from x402.pending_settlement_store import InMemoryPendingSettlementStore
    from x402.schemas import PaymentPayload, PaymentRequirements
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:8453"
PAYER = "0x1111111111111111111111111111111111111111"
RECEIVER = "0x3333333333333333333333333333333333333333"
RECEIVER_AUTH = "0x4444444444444444444444444444444444444444"
TOKEN = "0x5555555555555555555555555555555555555555"
FACILITATOR_ADDR = "0x6666666666666666666666666666666666666666"
TX_HASH = "0x" + "cd" * 32


def _channel_config() -> ChannelConfig:
    return ChannelConfig(
        payer=PAYER,
        payer_authorizer=PAYER,
        receiver=RECEIVER,
        receiver_authorizer=RECEIVER_AUTH,
        token=TOKEN,
        withdraw_delay=900,
        salt="0x" + "00" * 32,
    )


def _channel_id() -> str:
    return compute_channel_id(_channel_config(), NETWORK)


def _requirements() -> PaymentRequirements:
    return PaymentRequirements(
        scheme=SCHEME_BATCH_SETTLEMENT,
        network=NETWORK,
        asset=TOKEN,
        amount="10000",
        pay_to=RECEIVER,
        max_timeout_seconds=60,
        extra={},
    )


def _refund_payment(amount: str = "9000", refund_nonce: str = "0") -> PaymentPayload:
    cfg = _channel_config()
    channel_id = _channel_id()
    return PaymentPayload(
        x402_version=2,
        accepted=_requirements(),
        payload={
            "type": "refund",
            "channelConfig": {
                "payer": cfg.payer,
                "payerAuthorizer": cfg.payer_authorizer,
                "receiver": cfg.receiver,
                "receiverAuthorizer": cfg.receiver_authorizer,
                "token": cfg.token,
                "withdrawDelay": cfg.withdraw_delay,
                "salt": cfg.salt,
            },
            "voucher": {
                "channelId": channel_id,
                "maxClaimableAmount": "0",
                "signature": "0x" + "11" * 65,
            },
            "amount": amount,
            "refundNonce": refund_nonce,
            "refundAuthorizerSignature": "0x" + "22" * 65,
            "claims": [],
        },
    )


class _Receipt:
    def __init__(self, status: int = TX_STATUS_SUCCESS, logs: list[dict[str, Any]] | None = None):
        self.status = status
        self.logs = logs


def _refunded_receipt(channel_id: str, amount: int) -> _Receipt:
    contract_addr = to_checksum_address(BATCH_SETTLEMENT_ADDRESS)
    refunded_abi = next(item for item in BATCH_SETTLEMENT_ABI if item.get("name") == "Refunded")
    sender_topic = HexBytes("0x" + FACILITATOR_ADDR[2:].lower().rjust(64, "0"))
    log = {
        "address": contract_addr,
        "topics": [
            HexBytes(event_abi_to_log_topic(refunded_abi)),
            HexBytes(channel_id),
            sender_topic,
        ],
        "data": "0x" + encode(["uint128"], [amount]).hex(),
        "logIndex": 0,
        "transactionIndex": 0,
        "transactionHash": HexBytes(TX_HASH),
        "blockHash": HexBytes("0x" + "ef" * 32),
        "blockNumber": 1,
    }
    return _Receipt(status=TX_STATUS_SUCCESS, logs=[log])


class _Signer:
    """Minimal FacilitatorEvmSigner stub for refund PendingSettlementStore tests."""

    def __init__(self, receipt_results: list[Any] | None = None) -> None:
        self.web3 = Web3()
        self.read_calls = 0
        self.write_calls = 0
        self.wait_calls = 0
        self._receipt_results = list(receipt_results or [_refunded_receipt(_channel_id(), 9000)])

    def get_addresses(self) -> list[str]:
        return [FACILITATOR_ADDR]

    def read_contract(self, *args: Any, **kwargs: Any) -> Any:
        self.read_calls += 1
        return None

    def write_contract(self, *args: Any, **kwargs: Any) -> str:
        self.write_calls += 1
        return TX_HASH

    def wait_for_transaction_receipt(self, tx_hash: str) -> Any:
        self.wait_calls += 1
        nxt = (
            self._receipt_results.pop(0)
            if len(self._receipt_results) > 1
            else self._receipt_results[0]
        )
        if isinstance(nxt, BaseException):
            raise nxt
        return nxt


class TestRefundPendingSettlementStore:
    def test_records_timeout_and_retry_reconciles_without_rebroadcast(self, monkeypatch):
        channel_id = _channel_id()
        store = InMemoryPendingSettlementStore()
        cache_key = _refund_settlement_cache_key(channel_id, "0")
        states = [
            ChannelState(balance=10000, total_claimed=0, withdraw_requested_at=0, refund_nonce=0),
            ChannelState(balance=1000, total_claimed=0, withdraw_requested_at=0, refund_nonce=1),
        ]
        monkeypatch.setattr(refund_mod, "read_channel_state", lambda *a, **k: states.pop(0))

        signer = _Signer(
            [
                TimeoutError("rpc: timeout"),
                _refunded_receipt(channel_id, 9000),
            ]
        )
        scheme = BatchSettlementEvmFacilitator(signer, pending_store=store)

        first = scheme.settle(_refund_payment(amount="9000"), _requirements())
        assert first.success is False
        assert first.error_reason == ERR_SETTLEMENT_PENDING
        assert first.transaction == TX_HASH
        assert store.get(cache_key) == TX_HASH
        assert signer.write_calls == 1
        assert signer.read_calls == 1

        # Retry with a different recomputed amount: the onchain Refunded event wins,
        # and simulation/broadcast are skipped completely.
        retry = scheme.settle(_refund_payment(amount="5000"), _requirements())
        assert retry.success is True
        assert retry.transaction == TX_HASH
        assert retry.amount == "9000"
        assert retry.payer == PAYER
        assert retry.extra == {
            "channelState": {
                "channelId": channel_id,
                "balance": "1000",
                "totalClaimed": "0",
                "withdrawRequestedAt": 0,
                "refundNonce": "1",
            }
        }
        assert signer.write_calls == 1
        assert signer.read_calls == 1
        assert store.get(cache_key) is None

    @pytest.mark.parametrize(
        ("receipt_result", "channel_state_or_err"),
        [
            (
                TimeoutError("rpc: timeout"),
                ChannelState(
                    balance=1000, total_claimed=0, withdraw_requested_at=0, refund_nonce=1
                ),
            ),
            (
                "refunded_receipt",
                ChannelState(
                    balance=10000, total_claimed=0, withdraw_requested_at=0, refund_nonce=0
                ),
            ),
            (
                "refunded_receipt",
                RuntimeError("rpc read failed"),
            ),
        ],
    )
    def test_keeps_pending_entry_untouched_while_still_pending(
        self, monkeypatch, receipt_result, channel_state_or_err
    ):
        channel_id = _channel_id()
        store = InMemoryPendingSettlementStore()
        cache_key = _refund_settlement_cache_key(channel_id, "0")
        store.set(cache_key, TX_HASH)

        set_calls: list[tuple[str, str]] = []
        orig_set = store.set

        def spy_set(key: str, tx_hash: str) -> None:
            set_calls.append((key, tx_hash))
            orig_set(key, tx_hash)

        monkeypatch.setattr(store, "set", spy_set)

        def read_state(*_args: Any, **_kwargs: Any) -> ChannelState:
            if isinstance(channel_state_or_err, BaseException):
                raise channel_state_or_err
            return channel_state_or_err

        monkeypatch.setattr(refund_mod, "read_channel_state", read_state)

        receipt = (
            _refunded_receipt(channel_id, 9000)
            if receipt_result == "refunded_receipt"
            else receipt_result
        )
        signer = _Signer([receipt])
        scheme = BatchSettlementEvmFacilitator(signer, pending_store=store)

        result = scheme.settle(_refund_payment(), _requirements())
        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == TX_HASH
        assert set_calls == []
        assert store.get(cache_key) == TX_HASH
        assert signer.write_calls == 0
        assert signer.read_calls == 0

    @pytest.mark.parametrize(
        ("receipt", "expected_reason"),
        [
            (_Receipt(status=0, logs=[]), ERR_REFUND_TRANSACTION_FAILED),
            (_Receipt(status=TX_STATUS_SUCCESS, logs=[]), ERR_REFUNDED_EVENT_MISMATCH),
            (_Receipt(status=TX_STATUS_SUCCESS, logs=None), ERR_REFUNDED_EVENT_MISMATCH),
        ],
    )
    def test_terminal_reconcile_outcome_clears_store_entry(self, receipt, expected_reason):
        channel_id = _channel_id()
        store = InMemoryPendingSettlementStore()
        cache_key = _refund_settlement_cache_key(channel_id, "0")
        store.set(cache_key, TX_HASH)

        signer = _Signer([receipt])
        scheme = BatchSettlementEvmFacilitator(signer, pending_store=store)

        result = scheme.settle(_refund_payment(), _requirements())
        assert result.success is False
        assert result.error_reason == expected_reason
        assert signer.write_calls == 0
        assert signer.read_calls == 0
        assert store.get(cache_key) is None

    def test_fails_closed_without_chain_access_when_store_read_fails(self, monkeypatch):
        store = InMemoryPendingSettlementStore()

        def failing_get(_key: str) -> str | None:
            raise RuntimeError("redis down")

        monkeypatch.setattr(store, "get", failing_get)
        monkeypatch.setattr(
            refund_mod,
            "read_channel_state",
            lambda *a, **k: (_ for _ in ()).throw(
                AssertionError("read_channel_state must not run when store.get fails")
            ),
        )

        signer = _Signer()
        scheme = BatchSettlementEvmFacilitator(signer, pending_store=store)

        result = scheme.settle(_refund_payment(), _requirements())
        assert result.success is False
        assert result.error_reason == ERR_REFUND_TRANSACTION_FAILED
        assert result.error_message == "failed to read pending refund store: redis down"
        assert signer.read_calls == 0
        assert signer.write_calls == 0
        assert signer.wait_calls == 0

    def test_downgrades_to_terminal_failure_when_store_set_fails_on_timeout(self, monkeypatch):
        store = InMemoryPendingSettlementStore()

        def failing_set(_key: str, _tx_hash: str) -> None:
            raise RuntimeError("redis write down")

        monkeypatch.setattr(store, "set", failing_set)
        monkeypatch.setattr(
            refund_mod,
            "read_channel_state",
            lambda *a, **k: ChannelState(
                balance=10000, total_claimed=0, withdraw_requested_at=0, refund_nonce=0
            ),
        )

        signer = _Signer([TimeoutError("rpc: timeout")])
        scheme = BatchSettlementEvmFacilitator(signer, pending_store=store)

        result = scheme.settle(_refund_payment(), _requirements())
        assert result.success is False
        assert result.error_reason == ERR_REFUND_TRANSACTION_FAILED
        assert result.transaction == TX_HASH
        assert result.error_message is not None
        assert "settlement_pending, but failed to persist for retry" in result.error_message
