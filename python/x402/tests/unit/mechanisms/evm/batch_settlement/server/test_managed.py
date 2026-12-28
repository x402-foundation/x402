"""Facilitator-managed voucher-store server hooks and scheme mode dispatch."""

from __future__ import annotations

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.constants import SCHEME_BATCH_SETTLEMENT
    from x402.mechanisms.evm.batch_settlement.errors import (
        ERR_CHANNEL_ID_MISMATCH,
        ERR_CUMULATIVE_AMOUNT_MISMATCH,
        ERR_MISSING_CHANNEL,
        ERR_UNEXPECTED_CANCEL,
        ERR_UNEXPECTED_PENDING_ID,
        ERR_VERIFICATION_STATE_UNAVAILABLE,
        ERR_VOUCHER_STORE_MODE_MISMATCH,
        ERR_WITHDRAWAL_PENDING,
    )
    from x402.mechanisms.evm.batch_settlement.server.scheme import (
        BatchSettlementEvmScheme,
        BatchSettlementEvmSchemeServerConfig,
    )
    from x402.mechanisms.evm.batch_settlement.storage import Channel
    from x402.mechanisms.evm.batch_settlement.types import ChannelConfig
    from x402.mechanisms.evm.batch_settlement.utils import compute_channel_id
    from x402.schemas import PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse
    from x402.schemas.hooks import (
        AbortResult,
        SettleContext,
        SettleResultContext,
        SkipHandlerResult,
        VerifiedPaymentCanceledContext,
        VerifyContext,
        VerifyResultContext,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)

NETWORK = "eip155:8453"
RECEIVER = "0x3333333333333333333333333333333333333333"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
AUTHORIZER = "0x4444444444444444444444444444444444444444"
PENDING_ID = "pending-1"


def _config() -> ChannelConfig:
    return ChannelConfig(
        payer="0x1111111111111111111111111111111111111111",
        payer_authorizer="0x0000000000000000000000000000000000000000",
        receiver=RECEIVER,
        receiver_authorizer=AUTHORIZER,
        token=USDC,
        withdraw_delay=900,
        salt="0x" + "00" * 31 + "01",
    )


CHANNEL_ID = compute_channel_id(_config(), NETWORK)


def _requirements(manager: str = "facilitator", amount: str = "100") -> PaymentRequirements:
    return PaymentRequirements(
        scheme=SCHEME_BATCH_SETTLEMENT,
        network=NETWORK,
        asset=USDC,
        amount=amount,
        pay_to=RECEIVER,
        max_timeout_seconds=60,
        extra={"receiverAuthorizer": AUTHORIZER, "voucherManager": manager},
    )


def _payload(kind: str = "voucher", max_claimable: str = "100", **extra) -> PaymentPayload:
    return PaymentPayload(
        x402_version=2,
        payload={
            "type": kind,
            "channelConfig": _config().to_dict(),
            "voucher": {
                "channelId": CHANNEL_ID,
                "maxClaimableAmount": max_claimable,
                "signature": "0x" + "11" * 65,
            },
            **extra,
        },
        accepted=_requirements(),
    )


def _state(**overrides) -> dict:
    state = {
        "channelId": CHANNEL_ID,
        "chargedCumulativeAmount": "100",
        "balance": "1000",
        "totalClaimed": "0",
        "withdrawRequestedAt": "0",
        "refundNonce": "0",
    }
    state.update(overrides)
    return state


def _scheme(**config) -> BatchSettlementEvmScheme:
    return BatchSettlementEvmScheme(
        RECEIVER, BatchSettlementEvmSchemeServerConfig(voucher_store_mode="facilitator", **config)
    )


def _verified(scheme: BatchSettlementEvmScheme, payload: PaymentPayload, **state) -> object:
    result = VerifyResponse(
        is_valid=True,
        payer="0xpayer",
        extra={"pendingId": PENDING_ID, **_state(**state)},
    )
    return scheme.after_verify(
        VerifyResultContext(payment_payload=payload, requirements=_requirements(), result=result)
    )


class TestConstruction:
    @pytest.mark.parametrize(
        "config",
        [
            {"withdraw_delay": 900},
            {"lock_storage": object()},
            {"receiver_authorizer_signer": object()},
        ],
    )
    def test_self_only_options_rejected(self, config):
        with pytest.raises(ValueError, match="self-managed only"):
            _scheme(**config)

    def test_refund_authorizer_requires_facilitator_mode(self):
        with pytest.raises(ValueError, match="refund_authorizer_signer"):
            BatchSettlementEvmScheme(
                RECEIVER, BatchSettlementEvmSchemeServerConfig(refund_authorizer_signer=object())
            )

    def test_no_local_lock_store(self):
        scheme = _scheme()
        assert scheme.get_lock_storage() is None
        assert scheme.is_facilitator_managed_voucher_store() is True


class TestModeDispatch:
    def test_self_scheme_rejects_facilitator_requirements(self):
        scheme = BatchSettlementEvmScheme(RECEIVER)
        out = scheme.before_verify(
            VerifyContext(payment_payload=_payload(), requirements=_requirements("facilitator"))
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VOUCHER_STORE_MODE_MISMATCH

    def test_managed_scheme_rejects_self_requirements(self):
        scheme = _scheme()
        ctx = SettleContext(payment_payload=_payload(), requirements=_requirements("server"))
        before = scheme.before_settle(ctx)
        assert isinstance(before, AbortResult)
        assert before.reason == ERR_VOUCHER_STORE_MODE_MISMATCH
        with pytest.raises(ValueError, match=ERR_VOUCHER_STORE_MODE_MISMATCH):
            scheme.enrich_settlement_payload(ctx)

    def test_self_scheme_never_settles_on_cancel(self):
        scheme = BatchSettlementEvmScheme(RECEIVER)
        ctx = VerifiedPaymentCanceledContext(
            payment_payload=_payload(), requirements=_requirements("server")
        )
        assert scheme.settle_on_cancel(ctx) is None


class TestManagedVerify:
    @pytest.mark.parametrize("value", ["x", None])
    @pytest.mark.parametrize(
        ("field", "reason"),
        [("pendingId", ERR_UNEXPECTED_PENDING_ID), ("cancel", ERR_UNEXPECTED_CANCEL)],
    )
    def test_before_verify_rejects_server_authored_fields(self, field, reason, value):
        out = _scheme().before_verify(
            VerifyContext(payment_payload=_payload(**{field: value}), requirements=_requirements())
        )
        assert isinstance(out, AbortResult)
        assert out.reason == reason

    def test_before_verify_rejects_unbound_channel_id(self):
        payload = _payload()
        payload.payload["voucher"]["channelId"] = "0x" + "ab" * 32
        out = _scheme().before_verify(
            VerifyContext(payment_payload=payload, requirements=_requirements())
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CHANNEL_ID_MISMATCH

    def test_before_verify_passes_through(self):
        scheme = _scheme()
        payload = _payload()
        assert (
            scheme.before_verify(
                VerifyContext(payment_payload=payload, requirements=_requirements())
            )
            is None
        )
        assert scheme.read_request_context(payload) is None

    def test_after_verify_stashes_pending_id_and_snapshot(self):
        scheme = _scheme()
        payload = _payload()
        assert _verified(scheme, payload) is None
        ctx = scheme.read_request_context(payload)
        assert ctx.pending_id == PENDING_ID
        assert ctx.reservation_committed is True
        assert ctx.channel_snapshot.charged_cumulative_amount == "100"
        assert ctx.channel_snapshot.balance == "1000"

    def test_after_verify_without_pending_id_fails_closed(self):
        scheme = _scheme()
        result = VerifyResponse(is_valid=True, payer="0xpayer", extra=_state())
        out = scheme.after_verify(
            VerifyResultContext(
                payment_payload=_payload(), requirements=_requirements(), result=result
            )
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VERIFICATION_STATE_UNAVAILABLE

    @pytest.mark.parametrize("field", ["balance", "refundNonce"])
    def test_after_verify_malformed_state_fails_closed(self, field):
        out = _verified(_scheme(), _payload(), **{field: "-1"})
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VERIFICATION_STATE_UNAVAILABLE

    def test_after_verify_unsafe_refund_nonce_fails_closed(self):
        out = _verified(_scheme(), _payload(), refundNonce=str(2**53))
        assert isinstance(out, AbortResult)

    def test_refund_skips_handler(self):
        out = _verified(_scheme(), _payload("refund"))
        assert isinstance(out, SkipHandlerResult)

    @pytest.mark.parametrize("kind", ["voucher", "deposit"])
    def test_after_verify_rejects_pending_withdrawal(self, kind):
        scheme = _scheme()
        extra = {"deposit": {"amount": "500", "authorization": {}}} if kind == "deposit" else {}
        payload = _payload(kind, **extra)
        out = _verified(scheme, payload, withdrawRequestedAt="1700000000")
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_WITHDRAWAL_PENDING
        ctx = scheme.read_request_context(payload)
        assert ctx is None or ctx.channel_snapshot is None

    def test_refund_is_admitted_with_pending_withdrawal(self):
        scheme = _scheme()
        payload = _payload("refund")
        out = _verified(scheme, payload, withdrawRequestedAt="1700000000")
        assert isinstance(out, SkipHandlerResult)
        assert scheme.read_request_context(payload).channel_snapshot.withdraw_requested_at == (
            1700000000
        )

    def test_corrective_mismatch_is_copied_to_402_accept(self):
        scheme = _scheme()
        payload = _payload()
        voucher_state = {"signedMaxClaimable": "50", "signature": "0x" + "22" * 65}
        result = VerifyResponse(
            is_valid=False,
            invalid_reason=ERR_CUMULATIVE_AMOUNT_MISMATCH,
            extra={
                "channelState": _state(chargedCumulativeAmount="50"),
                "voucherState": voucher_state,
            },
        )
        scheme.after_verify(
            VerifyResultContext(
                payment_payload=payload, requirements=_requirements(), result=result
            )
        )

        class _Ctx:
            error = ERR_CUMULATIVE_AMOUNT_MISMATCH
            payment_payload = payload
            requirements = [_requirements()]

        accepts = scheme.enrich_payment_required_response(_Ctx())
        assert accepts is not None
        extra = accepts[0].extra
        assert extra["channelState"]["chargedCumulativeAmount"] == "50"
        assert extra["voucherState"]["signedMaxClaimable"] == "50"
        assert scheme.read_request_context(payload) is None


class TestManagedSettle:
    def test_enrich_echoes_pending_id(self):
        scheme = _scheme()
        payload = _payload()
        _verified(scheme, payload)
        out = scheme.enrich_settlement_payload(
            SettleContext(payment_payload=payload, requirements=_requirements())
        )
        assert out == {"pendingId": PENDING_ID}

    def test_cancel_stamps_cancel(self):
        scheme = _scheme()
        payload = _payload()
        _verified(scheme, payload)
        out = scheme.enrich_settlement_payload(
            SettleContext(payment_payload=payload, requirements=_requirements(), phase="cancel")
        )
        assert out == {"pendingId": PENDING_ID, "cancel": True}

    def test_refund_enrichment_without_signer_omits_signature(self):
        scheme = _scheme()
        payload = _payload("refund")
        _verified(scheme, payload)
        out = scheme.enrich_settlement_payload(
            SettleContext(payment_payload=payload, requirements=_requirements())
        )
        assert out["amount"] == "900"
        assert out["refundNonce"] == "0"
        assert out["pendingId"] == PENDING_ID
        assert "refundAuthorizerSignature" not in out
        assert "claimAuthorizerSignature" not in out

    def test_refund_enrichment_without_snapshot_raises(self):
        with pytest.raises(ValueError, match=ERR_MISSING_CHANNEL):
            _scheme().enrich_settlement_payload(
                SettleContext(payment_payload=_payload("refund"), requirements=_requirements())
            )

    def test_settle_on_cancel_zeroes_amount(self):
        scheme = _scheme()
        payload = _payload()
        _verified(scheme, payload)
        ctx = VerifiedPaymentCanceledContext(
            payment_payload=payload, requirements=_requirements(), reason="handler_failed"
        )
        out = scheme.settle_on_cancel(ctx)
        assert out is not None
        assert out.amount == "0"

    def test_settle_on_cancel_recovers_pending_id_from_verify_result(self):
        scheme = _scheme()
        payload = _payload()
        ctx = VerifiedPaymentCanceledContext(
            payment_payload=payload,
            requirements=_requirements(),
            reason="handler_threw",
            verify_result=VerifyResponse(is_valid=True, extra={"pendingId": "from-verify"}),
        )
        assert scheme.settle_on_cancel(ctx).amount == "0"
        assert scheme.read_request_context(payload).pending_id == "from-verify"

    def test_settle_on_cancel_without_pending_id_is_noop(self):
        ctx = VerifiedPaymentCanceledContext(
            payment_payload=_payload(), requirements=_requirements(), reason="handler_failed"
        )
        assert _scheme().settle_on_cancel(ctx) is None

    def _after_settle(self, scheme, payload, *, phase="after-handler", **extra) -> None:
        scheme.after_settle(
            SettleResultContext(
                payment_payload=payload,
                requirements=_requirements(),
                phase=phase,
                result=SettleResponse(success=True, transaction="", network=NETWORK, extra=extra),
            )
        )

    def test_after_settle_upserts_replica_and_drops_context(self):
        scheme = _scheme()
        payload = _payload()
        _verified(scheme, payload)
        self._after_settle(scheme, payload, channelState=_state(chargedCumulativeAmount="200"))

        stored = scheme.get_storage().get(CHANNEL_ID)
        assert stored.charged_cumulative_amount == "200"
        assert scheme.read_request_context(payload) is None

    def test_after_settle_falls_back_to_verify_snapshot(self):
        scheme = _scheme()
        payload = _payload()
        _verified(scheme, payload, chargedCumulativeAmount="40")
        self._after_settle(scheme, payload)
        assert scheme.get_storage().get(CHANNEL_ID).charged_cumulative_amount == "40"

    def test_after_settle_never_regresses_replica_watermark(self):
        scheme = _scheme()
        current = Channel(
            channel_id=CHANNEL_ID,
            channel_config=_config(),
            charged_cumulative_amount="500",
            signed_max_claimable="500",
            signature="0x",
            balance="1000",
            total_claimed="0",
        )
        scheme.get_storage().update_channel(CHANNEL_ID, lambda _c: current)
        self._after_settle(scheme, _payload(), channelState=_state(chargedCumulativeAmount="100"))
        assert scheme.get_storage().get(CHANNEL_ID).charged_cumulative_amount == "500"

    def test_cancel_settle_leaves_replica_untouched(self):
        scheme = _scheme()
        payload = _payload()
        _verified(scheme, payload)
        self._after_settle(scheme, payload, phase="cancel", channelState=_state())
        assert scheme.get_storage().get(CHANNEL_ID) is None
        assert scheme.read_request_context(payload) is None

    def test_refund_drained_deletes_replica(self):
        scheme = _scheme()
        payload = _payload("refund")
        _verified(scheme, payload)
        self._after_settle(scheme, payload, channelState=_state(chargedCumulativeAmount="0"))
        assert scheme.get_storage().get(CHANNEL_ID) is not None

        self._after_settle(
            scheme, payload, channelState=_state(chargedCumulativeAmount="100", balance="100")
        )
        assert scheme.get_storage().get(CHANNEL_ID) is None
