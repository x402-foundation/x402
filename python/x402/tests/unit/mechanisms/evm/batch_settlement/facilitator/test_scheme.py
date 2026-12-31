"""Unit tests for `BatchSettlementEvmFacilitator` dispatch."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.constants import SCHEME_BATCH_SETTLEMENT
    from x402.mechanisms.evm.batch_settlement.errors import (
        ERR_AUTHORIZER_NOT_CONFIGURED,
        ERR_CLAIM_SIMULATION_FAILED,
        ERR_CLAIM_TRANSACTION_FAILED,
        ERR_DEPOSIT_TRANSACTION_FAILED,
        ERR_INVALID_PAYLOAD_TYPE,
        ERR_INVALID_SCHEME,
        ERR_NETWORK_MISMATCH,
        ERR_REFUND_AUTHORIZER_SIGNATURE,
        ERR_SETTLE_TRANSACTION_FAILED,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator import claim as claim_mod
    from x402.mechanisms.evm.batch_settlement.facilitator import refund as refund_mod
    from x402.mechanisms.evm.batch_settlement.facilitator.claim import (
        execute_claim_with_signature,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator.refund import (
        execute_refund_with_signature,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator.scheme import (
        BatchSettlementEvmFacilitator,
        BatchSettlementEvmFacilitatorConfig,
    )
    from x402.mechanisms.evm.batch_settlement.facilitator.settle import execute_settle
    from x402.mechanisms.evm.batch_settlement.types import (
        ChannelConfig,
        ChannelState,
        ClaimPayload,
        EnrichedRefundPayload,
        SettlePayload,
        VoucherClaim,
        VoucherFields,
    )
    from x402.mechanisms.evm.batch_settlement.utils import compute_channel_id
    from x402.mechanisms.evm.constants import ERR_SETTLEMENT_PENDING, TX_STATUS_SUCCESS
    from x402.schemas import PaymentPayload, PaymentRequirements, VerifyResponse

    from ..receipt_logs import deposited_log, refunded_log
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


NETWORK = "eip155:8453"


class _FakeAuthorizerSigner:
    def __init__(self, address: str) -> None:
        self.address = address

    def sign_typed_data(self, **kwargs) -> str:  # pragma: no cover
        return "0x" + "11" * 65


class _FakeFacilitatorSigner:
    def get_addresses(self) -> list[str]:
        return ["0xabc"]


def _requirements(scheme: str = SCHEME_BATCH_SETTLEMENT, network: str = NETWORK):
    return PaymentRequirements(
        scheme=scheme,
        network=network,
        asset="0x0000000000000000000000000000000000000001",
        amount="0",
        pay_to="0x0000000000000000000000000000000000000002",
        max_timeout_seconds=60,
        extra={},
    )


def _payload(payload_body: dict, scheme: str = SCHEME_BATCH_SETTLEMENT, network: str = NETWORK):
    return PaymentPayload(
        x402_version=2,
        payload=payload_body,
        accepted=_requirements(scheme=scheme, network=network),
    )


class TestFacilitatorMetadata:
    def test_get_extra_includes_receiver_authorizer(self):
        fac = BatchSettlementEvmFacilitator(
            _FakeFacilitatorSigner(),  # type: ignore[arg-type]
            _FakeAuthorizerSigner("0xauth"),  # type: ignore[arg-type]
        )
        assert fac.get_extra(NETWORK) == {
            "receiverAuthorizer": "0xauth",
            "delegatedRefund": False,
        }

    def test_get_extra_advertises_delegated_refund_when_enabled(self):
        fac = BatchSettlementEvmFacilitator(
            _FakeFacilitatorSigner(),  # type: ignore[arg-type]
            _FakeAuthorizerSigner("0xauth"),  # type: ignore[arg-type]
            BatchSettlementEvmFacilitatorConfig(delegated_refund=True),
        )
        assert fac.get_extra(NETWORK) == {"receiverAuthorizer": "0xauth", "delegatedRefund": True}

    def test_delegated_refund_requires_authorizer_signer(self):
        with pytest.raises(ValueError, match="authorizer_signer"):
            BatchSettlementEvmFacilitator(
                _FakeFacilitatorSigner(),  # type: ignore[arg-type]
                None,
                BatchSettlementEvmFacilitatorConfig(delegated_refund=True),
            )

    def test_get_extra_returns_none_without_authorizer(self):
        fac = BatchSettlementEvmFacilitator(_FakeFacilitatorSigner())  # type: ignore[arg-type]
        assert fac.get_extra(NETWORK) is None

    def test_get_signers_returns_addresses(self):
        fac = BatchSettlementEvmFacilitator(
            _FakeFacilitatorSigner(),  # type: ignore[arg-type]
            _FakeAuthorizerSigner("0xauth"),  # type: ignore[arg-type]
        )
        assert fac.get_signers(NETWORK) == ["0xabc"]

    def test_uses_provided_pending_store_instead_of_a_fresh_default(self):
        """A caller-supplied PendingSettlementStore must be the instance actually used,
        not merely accepted and ignored in favor of the default. This is what lets a
        multi-instance facilitator inject a shared, network-backed store."""
        from x402.pending_settlement_store import InMemoryPendingSettlementStore

        custom_store = InMemoryPendingSettlementStore()

        fac = BatchSettlementEvmFacilitator(
            _FakeFacilitatorSigner(),  # type: ignore[arg-type]
            pending_store=custom_store,
        )

        assert fac._pending_store is custom_store


class TestVerifyDispatchErrors:
    def _fac(self):
        return BatchSettlementEvmFacilitator(
            _FakeFacilitatorSigner(),  # type: ignore[arg-type]
            _FakeAuthorizerSigner("0xauth"),  # type: ignore[arg-type]
        )

    def test_wrong_scheme_returns_invalid(self):
        fac = self._fac()
        payload = _payload({"type": "voucher"}, scheme="exact")
        out = fac.verify(payload, _requirements(scheme="exact"))
        assert out.is_valid is False
        assert out.invalid_reason == ERR_INVALID_SCHEME

    def test_network_mismatch(self):
        fac = self._fac()
        payload = _payload({"type": "voucher"}, network="eip155:1")
        out = fac.verify(payload, _requirements(network=NETWORK))
        assert out.is_valid is False
        assert out.invalid_reason == ERR_NETWORK_MISMATCH

    def test_unknown_payload_type(self):
        fac = self._fac()
        payload = _payload({"type": "junk"})
        out = fac.verify(payload, _requirements())
        assert out.is_valid is False
        assert out.invalid_reason == ERR_INVALID_PAYLOAD_TYPE


class TestSettleDispatchErrors:
    def test_unknown_payload_type(self):
        fac = BatchSettlementEvmFacilitator(
            _FakeFacilitatorSigner(),  # type: ignore[arg-type]
            _FakeAuthorizerSigner("0xauth"),  # type: ignore[arg-type]
        )
        payload = _payload({"type": "junk"})
        out = fac.settle(payload, _requirements())
        assert out.success is False
        assert out.error_reason == ERR_INVALID_PAYLOAD_TYPE
        assert out.network == NETWORK


def _channel_config() -> ChannelConfig:
    return ChannelConfig(
        payer="0x1111111111111111111111111111111111111111",
        payer_authorizer="0x2222222222222222222222222222222222222222",
        receiver="0x3333333333333333333333333333333333333333",
        receiver_authorizer="0x4444444444444444444444444444444444444444",
        token="0x5555555555555555555555555555555555555555",
        withdraw_delay=900,
        salt="0x" + "00" * 31 + "01",
    )


def _voucher_claim() -> VoucherClaim:
    return VoucherClaim(
        channel=_channel_config(),
        max_claimable_amount="1000",
        signature="0xdead",
        total_claimed="0",
    )


class _SignerNotExpected:
    """Facilitator signer whose use signals the guard failed to short-circuit."""

    def read_contract(self, *args, **kwargs):  # pragma: no cover - must not run
        raise AssertionError("read_contract should not be called before the guard")

    def write_contract(self, *args, **kwargs):  # pragma: no cover - must not run
        raise AssertionError("write_contract should not be called before the guard")

    def wait_for_transaction_receipt(self, tx):  # pragma: no cover - must not run
        raise AssertionError("wait_for_transaction_receipt should not be called")


class _FakeReceipt:
    def __init__(self, logs: list | None = None) -> None:
        self.status = TX_STATUS_SUCCESS
        self.logs = logs


_SUCCESSFUL_TX_HASH = "0x" + "ab" * 32


class _SuccessfulSigner:
    def read_contract(self, *args, **kwargs):
        return None

    def write_contract(self, *args, **kwargs):
        return _SUCCESSFUL_TX_HASH

    def wait_for_transaction_receipt(self, tx):
        return _FakeReceipt()


class _RecordingSigner(_SuccessfulSigner):
    def __init__(self) -> None:
        self.write_calls = 0

    def write_contract(self, *args, **kwargs):
        self.write_calls += 1
        return super().write_contract(*args, **kwargs)


class TestClaimAuthorizerNotConfigured:
    def test_missing_signature_without_signer_returns_not_configured(self):
        payload = ClaimPayload(claims=[_voucher_claim()], claim_authorizer_signature=None)

        out = execute_claim_with_signature(
            _SignerNotExpected(),  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert out.success is False
        assert out.error_reason == ERR_AUTHORIZER_NOT_CONFIGURED
        assert out.network == NETWORK

    def test_supplied_signature_proceeds_without_signer(self):
        payload = ClaimPayload(
            claims=[_voucher_claim()],
            claim_authorizer_signature="0x" + "11" * 65,
        )

        out = execute_claim_with_signature(
            _SuccessfulSigner(),  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert out.success is True
        assert out.transaction == _SUCCESSFUL_TX_HASH


class _SimulationRevertsSigner(_SignerNotExpected):
    def read_contract(self, *args, **kwargs):
        raise RuntimeError("execution reverted: 0x7d8242b6")


class TestClaimSimulationFailureChannelState:
    def _execute(self, claims: list[VoucherClaim]):
        return execute_claim_with_signature(
            _SimulationRevertsSigner(),
            ClaimPayload(claims=claims, claim_authorizer_signature="0x" + "11" * 65),
            _requirements(),
            None,
        )

    def test_single_claim_failure_returns_onchain_channel_state(self, monkeypatch):
        read_ids: list[str] = []

        def read_state(signer, channel_id):
            read_ids.append(channel_id)
            return ChannelState(
                balance=200, total_claimed=50, withdraw_requested_at=0, refund_nonce=3
            )

        monkeypatch.setattr(claim_mod, "read_channel_state", read_state)

        out = self._execute([_voucher_claim()])

        channel_id = compute_channel_id(_channel_config(), NETWORK)
        assert out.success is False
        assert out.error_reason == ERR_CLAIM_SIMULATION_FAILED
        assert read_ids == [channel_id]
        assert out.extra == {
            "channelState": {
                "channelId": channel_id,
                "balance": "200",
                "totalClaimed": "50",
                "withdrawRequestedAt": 0,
                "refundNonce": "3",
            }
        }

    def test_multi_claim_failure_omits_channel_state(self, monkeypatch):
        def read_state(signer, channel_id):  # pragma: no cover
            raise AssertionError("read_channel_state should not be called for multi-claim")

        monkeypatch.setattr(claim_mod, "read_channel_state", read_state)

        out = self._execute([_voucher_claim(), _voucher_claim()])

        assert out.error_reason == ERR_CLAIM_SIMULATION_FAILED
        assert not out.extra

    def test_failed_state_read_still_returns_simulation_failure(self, monkeypatch):
        def read_state(signer, channel_id):
            raise RuntimeError("rpc down")

        monkeypatch.setattr(claim_mod, "read_channel_state", read_state)

        out = self._execute([_voucher_claim()])

        assert out.error_reason == ERR_CLAIM_SIMULATION_FAILED
        assert not out.extra

    def test_failed_channel_id_computation_still_returns_simulation_failure(self, monkeypatch):
        def bad_channel_id(channel, network):
            raise ValueError("malformed channel config")

        monkeypatch.setattr(claim_mod, "compute_channel_id", bad_channel_id)

        out = self._execute([_voucher_claim()])

        assert out.success is False
        assert out.error_reason == ERR_CLAIM_SIMULATION_FAILED
        assert not out.extra


class TestRefundAuthorizerNotConfigured:
    def _enriched_refund(
        self, *, with_claims: bool, refund_sig: str | None
    ) -> EnrichedRefundPayload:
        payload = EnrichedRefundPayload()
        payload.channel_config = _channel_config()
        payload.amount = "500"
        payload.refund_nonce = "0"
        payload.claims = [_voucher_claim()] if with_claims else []
        payload.refund_authorizer_signature = refund_sig
        payload.claim_authorizer_signature = None
        return payload

    @pytest.mark.parametrize("authorizer_signer", [None, _FakeAuthorizerSigner("0x" + "44" * 20)])
    @pytest.mark.parametrize("with_claims", [False, True])
    @pytest.mark.parametrize("refund_sig", [None, ""])
    def test_unsigned_refund_is_rejected_without_onchain_access(
        self, authorizer_signer, with_claims, refund_sig
    ):
        payload = self._enriched_refund(with_claims=with_claims, refund_sig=refund_sig)

        out = execute_refund_with_signature(
            _SignerNotExpected(),  # type: ignore[arg-type]
            payload,
            _requirements(),
            authorizer_signer,  # type: ignore[arg-type]
        )

        assert out.success is False
        assert out.error_reason == ERR_REFUND_AUTHORIZER_SIGNATURE
        assert out.transaction == ""

    def test_facilitator_settle_rejects_unsigned_refund(self):
        fac = BatchSettlementEvmFacilitator(
            _SignerNotExpected(),  # type: ignore[arg-type]
            _FakeAuthorizerSigner("0x" + "44" * 20),  # type: ignore[arg-type]
        )
        refund = self._enriched_refund(with_claims=False, refund_sig=None)
        refund.voucher = VoucherFields(
            channel_id="0x" + "00" * 32, max_claimable_amount="0", signature="0x" + "22" * 65
        )

        out = fac.settle(_payload(refund.to_dict()), _requirements())

        assert out.success is False
        assert out.error_reason == ERR_REFUND_AUTHORIZER_SIGNATURE

    def test_signed_refund_is_submitted_without_signer(self, monkeypatch):
        monkeypatch.setattr(
            refund_mod,
            "read_channel_state",
            lambda signer, channel_id: ChannelState(
                balance=1000, total_claimed=0, withdraw_requested_at=0, refund_nonce=0
            ),
        )
        signer = _RecordingSigner()
        payload = self._enriched_refund(with_claims=False, refund_sig="0x" + "11" * 65)

        out = execute_refund_with_signature(
            signer,  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert signer.write_calls == 1
        assert out.error_reason != ERR_REFUND_AUTHORIZER_SIGNATURE

    def test_missing_claim_signature_without_signer_returns_not_configured(self, monkeypatch):
        monkeypatch.setattr(
            refund_mod,
            "read_channel_state",
            lambda signer, channel_id: ChannelState(
                balance=1000, total_claimed=0, withdraw_requested_at=0, refund_nonce=0
            ),
        )
        payload = self._enriched_refund(with_claims=True, refund_sig="0x" + "11" * 65)

        out = execute_refund_with_signature(
            _SignerNotExpected(),  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert out.success is False
        assert out.error_reason == ERR_AUTHORIZER_NOT_CONFIGURED


class _TimeoutOnceSigner:
    """Fails the first receipt wait, then confirms a refunded receipt."""

    def __init__(self) -> None:
        self.write_calls = 0
        self.read_calls = 0
        self._waits = 0

    def read_contract(self, *args, **kwargs):
        self.read_calls += 1
        return (1000, 0)

    def write_contract(self, *args, **kwargs):
        self.write_calls += 1
        return _SUCCESSFUL_TX_HASH

    def wait_for_transaction_receipt(self, tx):
        self._waits += 1
        if self._waits == 1:
            raise TimeoutError("rpc: timeout")
        return _FakeReceipt([refunded_log(compute_channel_id(_channel_config(), NETWORK), 300)])


class TestRefundPendingStoreSettlePath:
    def test_settle_retry_reconciles_without_a_second_broadcast(self, monkeypatch):
        """The facilitator's refund branch must use the same pending store as deposits."""
        from x402.mechanisms.evm.batch_settlement.facilitator.refund import (
            refund_settlement_cache_key,
        )
        from x402.pending_settlement_store import InMemoryPendingSettlementStore

        channel_id = compute_channel_id(_channel_config(), NETWORK)
        states = [
            ChannelState(balance=1000, total_claimed=0, withdraw_requested_at=0, refund_nonce=2),
            ChannelState(balance=700, total_claimed=0, withdraw_requested_at=0, refund_nonce=3),
        ]
        monkeypatch.setattr(refund_mod, "read_channel_state", lambda *a, **k: states.pop(0))
        signer = _TimeoutOnceSigner()
        store = InMemoryPendingSettlementStore()
        fac = BatchSettlementEvmFacilitator(signer, pending_store=store)  # type: ignore[arg-type]

        refund = EnrichedRefundPayload()
        refund.channel_config = _channel_config()
        refund.voucher = VoucherFields(
            channel_id=channel_id, max_claimable_amount="0", signature="0x" + "22" * 65
        )
        refund.amount = "300"
        refund.refund_nonce = "2"
        refund.refund_authorizer_signature = "0x" + "11" * 65
        payload = _payload(refund.to_dict())
        refund_key = refund_settlement_cache_key(channel_id, "2")

        first = fac.settle(payload, _requirements())

        assert first.error_reason == ERR_SETTLEMENT_PENDING
        assert first.transaction == _SUCCESSFUL_TX_HASH
        assert store.get(refund_key) == _SUCCESSFUL_TX_HASH
        assert signer.write_calls == 1

        retry = fac.settle(payload, _requirements())

        assert retry.success is True
        assert retry.transaction == _SUCCESSFUL_TX_HASH
        assert retry.amount == "300"
        assert retry.extra["channelState"]["refundNonce"] == "3"
        assert signer.write_calls == 1
        assert signer.read_calls == 1
        assert store.get(refund_key) is None


class _ReceiptWaitFailsSigner:
    """Broadcasts successfully but fails to confirm the receipt (RPC error/timeout)."""

    def __init__(
        self,
        tx_hash: str = _SUCCESSFUL_TX_HASH,
        error: Exception | None = None,
    ) -> None:
        self._tx_hash = tx_hash
        self._error = error or RuntimeError("rpc: timeout waiting for receipt")

    def read_contract(self, *args, **kwargs):
        return (1000, 0)

    def write_contract(self, *args, **kwargs):
        return self._tx_hash

    def wait_for_transaction_receipt(self, tx):
        raise self._error


class _MalformedReceiptSigner:
    """Broadcasts and confirms, but returns a receipt object missing `.status`."""

    def __init__(self, tx_hash: str = _SUCCESSFUL_TX_HASH) -> None:
        self._tx_hash = tx_hash

    def read_contract(self, *args, **kwargs):
        return (1000, 0)

    def write_contract(self, *args, **kwargs):
        return self._tx_hash

    def wait_for_transaction_receipt(self, tx):
        return object()


class TestSettleReceiptWait:
    def test_deposit_single_hash_without_deposited_event_fails(self, monkeypatch):
        """A single extension-signer hash is not blindly trusted as an atomic bundle.

        If the hash's receipt succeeds (e.g. because it is only the approve
        transaction from a non-conforming sequential signer) but carries no
        Deposited event, settlement must fail rather than report success without
        funds moving.
        """
        from x402.mechanisms.evm.batch_settlement.facilitator import deposit as deposit_mod

        class BaseSigner:
            def wait_for_transaction_receipt(self, tx_hash):
                raise AssertionError("base signer must not wait for extension transaction")

        class ExtensionSigner:
            def send_transactions(self, transactions):
                return [_SUCCESSFUL_TX_HASH]

            def wait_for_transaction_receipt(self, tx_hash):
                return _FakeReceipt(logs=[])

        payload = SimpleNamespace(
            channel_config=SimpleNamespace(payer="0xpayer"),
            voucher=SimpleNamespace(channel_id="0x" + "11" * 32),
            deposit=SimpleNamespace(amount="100"),
        )
        execution = deposit_mod._DepositExecution(
            kind="erc20Approval",
            collector="",
            collector_data=b"",
            signed_transaction="0xsigned",
            extension_signer=ExtensionSigner(),
        )
        monkeypatch.setattr(
            deposit_mod,
            "verify_deposit",
            lambda *args: VerifyResponse(is_valid=True, extra={"balance": "0"}),
        )
        monkeypatch.setattr(deposit_mod, "_resolve_deposit_execution", lambda *args: execution)
        monkeypatch.setattr(
            deposit_mod, "_resolve_deposit_transfer_method", lambda *args: "permit2"
        )
        monkeypatch.setattr(
            deposit_mod, "_build_deposit_write_call", lambda *args, **kwargs: object()
        )
        out = deposit_mod.settle_deposit(
            BaseSigner(),
            SimpleNamespace(),
            payload,
            _requirements(),  # type: ignore[arg-type]
        )

        assert out.success is False
        assert out.error_reason == ERR_DEPOSIT_TRANSACTION_FAILED
        assert out.transaction == _SUCCESSFUL_TX_HASH

    def test_deposit_single_hash_with_deposited_event_succeeds_without_reads(self, monkeypatch):
        """The bundle receipt's Deposited event proves the deposit ran; no read is needed."""
        from x402.mechanisms.evm.batch_settlement.facilitator import deposit as deposit_mod

        channel_id = "0x" + "11" * 32

        class BaseSigner:
            def wait_for_transaction_receipt(self, tx_hash):
                raise AssertionError("base signer must not wait for extension transaction")

        class ExtensionSigner:
            def send_transactions(self, transactions):
                return [_SUCCESSFUL_TX_HASH]

            def wait_for_transaction_receipt(self, tx_hash):
                return _FakeReceipt(logs=[deposited_log(channel_id, 100, 100)])

        payload = SimpleNamespace(
            channel_config=SimpleNamespace(payer="0xpayer"),
            voucher=SimpleNamespace(channel_id="0x" + "11" * 32),
            deposit=SimpleNamespace(amount="100"),
        )
        execution = deposit_mod._DepositExecution(
            kind="erc20Approval",
            collector="",
            collector_data=b"",
            signed_transaction="0xsigned",
            extension_signer=ExtensionSigner(),
        )
        monkeypatch.setattr(
            deposit_mod,
            "verify_deposit",
            lambda *args: VerifyResponse(is_valid=True, extra={"balance": "0"}),
        )
        monkeypatch.setattr(deposit_mod, "_resolve_deposit_execution", lambda *args: execution)
        monkeypatch.setattr(
            deposit_mod, "_resolve_deposit_transfer_method", lambda *args: "permit2"
        )
        monkeypatch.setattr(
            deposit_mod, "_build_deposit_write_call", lambda *args, **kwargs: object()
        )
        monkeypatch.setattr(
            deposit_mod,
            "read_channel_state",
            lambda *args: (_ for _ in ()).throw(AssertionError("must not read channel state")),
        )

        out = deposit_mod.settle_deposit(
            BaseSigner(),
            SimpleNamespace(),
            payload,
            _requirements(),  # type: ignore[arg-type]
        )

        assert out.success is True
        assert out.transaction == _SUCCESSFUL_TX_HASH
        assert out.extra["channelState"]["balance"] == "100"

    def test_receipt_wait_failure_returns_settlement_pending(self):
        payload = SettlePayload(
            receiver="0x3333333333333333333333333333333333333333",
            token="0x5555555555555555555555555555555555555555",
        )

        out = execute_settle(
            _ReceiptWaitFailsSigner(),  # type: ignore[arg-type]
            payload,
            _requirements(),
        )

        assert out.success is False
        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert out.transaction == _SUCCESSFUL_TX_HASH

    def test_receipt_wait_type_error_returns_settlement_pending(self):
        payload = SettlePayload(
            receiver="0x3333333333333333333333333333333333333333",
            token="0x5555555555555555555555555555555555555555",
        )

        out = execute_settle(
            _ReceiptWaitFailsSigner(error=TypeError("invalid receipt")),  # type: ignore[arg-type]
            payload,
            _requirements(),
        )

        assert out.success is False
        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert out.transaction == _SUCCESSFUL_TX_HASH

    def test_invalid_broadcast_hash_is_terminal(self):
        payload = SettlePayload(
            receiver="0x3333333333333333333333333333333333333333",
            token="0x5555555555555555555555555555555555555555",
        )

        out = execute_settle(
            _ReceiptWaitFailsSigner(tx_hash="not-a-hash"),  # type: ignore[arg-type]
            payload,
            _requirements(),
        )

        assert out.success is False
        assert out.error_reason == ERR_SETTLE_TRANSACTION_FAILED
        assert out.transaction == ""

    def test_malformed_receipt_is_settlement_pending(self):
        """A receipt missing `.status` must not escape as an unhandled exception. The
        broadcast confirmed but the receipt could not be processed, so the effect is
        unknown: non-terminal settlement_pending keeps the hash for reconciliation, matching
        the Go/TS SDKs. Only a reverted receipt or an absent transfer event is terminal."""
        payload = SettlePayload(
            receiver="0x3333333333333333333333333333333333333333",
            token="0x5555555555555555555555555555555555555555",
        )

        out = execute_settle(
            _MalformedReceiptSigner(),  # type: ignore[arg-type]
            payload,
            _requirements(),
        )

        assert out.success is False
        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert out.transaction == _SUCCESSFUL_TX_HASH


class TestClaimReceiptWait:
    def test_receipt_wait_failure_returns_settlement_pending(self):
        payload = ClaimPayload(
            claims=[_voucher_claim()],
            claim_authorizer_signature="0x" + "11" * 65,
        )

        out = execute_claim_with_signature(
            _ReceiptWaitFailsSigner(),  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert out.success is False
        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert out.transaction == _SUCCESSFUL_TX_HASH

    def test_invalid_broadcast_hash_is_terminal(self):
        payload = ClaimPayload(
            claims=[_voucher_claim()],
            claim_authorizer_signature="0x" + "11" * 65,
        )

        out = execute_claim_with_signature(
            _ReceiptWaitFailsSigner(tx_hash="not-a-hash"),  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert out.success is False
        assert out.error_reason == ERR_CLAIM_TRANSACTION_FAILED
        assert out.transaction == ""

    def test_malformed_receipt_is_settlement_pending(self):
        """A receipt missing `.status` must not escape as an unhandled exception. The
        broadcast confirmed but the receipt could not be processed, so the effect is
        unknown: non-terminal settlement_pending keeps the hash for reconciliation, matching
        the Go/TS SDKs. Only a reverted receipt or an absent transfer event is terminal."""
        payload = ClaimPayload(
            claims=[_voucher_claim()],
            claim_authorizer_signature="0x" + "11" * 65,
        )

        out = execute_claim_with_signature(
            _MalformedReceiptSigner(),  # type: ignore[arg-type]
            payload,
            _requirements(),
            None,
        )

        assert out.success is False
        assert out.error_reason == ERR_SETTLEMENT_PENDING
        assert out.transaction == _SUCCESSFUL_TX_HASH
