"""Unit tests for server-side batch-settlement verify lifecycle hooks."""

from __future__ import annotations

import time

import pytest

try:
    from x402.http.x402_http_server_base import x402HTTPServerBase
    from x402.mechanisms.evm.batch_settlement.constants import SCHEME_BATCH_SETTLEMENT
    from x402.mechanisms.evm.batch_settlement.errors import (
        ERR_CHANNEL_BUSY,
        ERR_CHANNEL_ID_MISMATCH,
        ERR_CUMULATIVE_AMOUNT_MISMATCH,
        ERR_CUMULATIVE_EXCEEDS_BALANCE,
        ERR_DEPOSIT_BELOW_MIN_DEPOSIT,
        ERR_INVALID_CHANNEL_ID,
        ERR_MISSING_CHANNEL,
        ERR_REFUND_PAYLOAD,
        ERR_UNEXPECTED_CANCEL,
        ERR_UNEXPECTED_PENDING_ID,
        ERR_VERIFICATION_STATE_UNAVAILABLE,
        ERR_VOUCHER_STORE_UNAVAILABLE,
        ERR_WITHDRAWAL_PENDING,
    )
    from x402.mechanisms.evm.batch_settlement.server.scheme import (
        BatchSettlementEvmScheme,
        BatchSettlementEvmSchemeServerConfig,
    )
    from x402.mechanisms.evm.batch_settlement.server.settle import (
        handle_after_settle,
        handle_before_settle,
        handle_enrich_settlement_response,
        handle_settle_failure,
    )
    from x402.mechanisms.evm.batch_settlement.server.verify import (
        handle_after_verify,
        handle_before_verify,
        handle_enrich_payment_required_response,
        handle_verified_payment_canceled,
        handle_verify_failure,
    )
    from x402.mechanisms.evm.batch_settlement.storage import (
        Channel,
        ChannelUpdateResult,
        InMemoryChannelStorage,
        raise_withdraw_requested_at,
    )
    from x402.mechanisms.evm.batch_settlement.types import ChannelConfig
    from x402.mechanisms.evm.batch_settlement.utils import (
        compute_channel_id,
        is_onchain_state_fresh,
    )
    from x402.schemas import (
        AfterSettleAbortError,
        PaymentPayload,
        PaymentRequirements,
        SettleError,
        SettleResponse,
        VerifyResponse,
    )
    from x402.schemas.hooks import (
        AbortResult,
        SettleContext,
        SettleFailureContext,
        SettleResultContext,
        SkipHandlerResult,
        SkipSettleResult,
        VerifyContext,
        VerifyResultContext,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)

NETWORK = "eip155:8453"
RECEIVER = "0x3333333333333333333333333333333333333333"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
AUTHORIZER = "0x4444444444444444444444444444444444444444"


def _channel_config() -> ChannelConfig:
    return ChannelConfig(
        payer="0x1111111111111111111111111111111111111111",
        # Zero payerAuthorizer: the facilitator verifies the (fake) voucher signature.
        payer_authorizer="0x0000000000000000000000000000000000000000",
        receiver=RECEIVER,
        receiver_authorizer=AUTHORIZER,
        token=USDC,
        withdraw_delay=900,
        salt="0x" + "00" * 31 + "01",
    )


def _channel_id() -> str:
    return compute_channel_id(_channel_config(), NETWORK)


def _voucher_payload(
    max_claimable: str = "100",
    *,
    channel_id: str | None = None,
    payload_type: str = "voucher",
) -> PaymentPayload:
    return PaymentPayload(
        x402_version=2,
        payload={
            "type": payload_type,
            "channelConfig": _channel_config().to_dict(),
            "voucher": {
                "channelId": channel_id or _channel_id(),
                "maxClaimableAmount": max_claimable,
                "signature": "0x" + "11" * 65,
            },
        },
        accepted=_requirements(),
    )


def _deposit_payload(
    deposit_amount: str,
    max_claimable: str = "1000",
    *,
    channel_id: str | None = None,
) -> PaymentPayload:
    return PaymentPayload(
        x402_version=2,
        payload={
            "type": "deposit",
            "channelConfig": _channel_config().to_dict(),
            "voucher": {
                "channelId": channel_id or _channel_id(),
                "maxClaimableAmount": max_claimable,
                "signature": "0x" + "11" * 65,
            },
            "deposit": {
                "amount": deposit_amount,
                "authorization": {},
            },
        },
        accepted=_requirements(amount=max_claimable),
    )


def _requirements(amount: str = "100") -> PaymentRequirements:
    return PaymentRequirements(
        scheme=SCHEME_BATCH_SETTLEMENT,
        network=NETWORK,
        asset=USDC,
        amount=amount,
        pay_to=RECEIVER,
        max_timeout_seconds=60,
        extra={"receiverAuthorizer": AUTHORIZER},
    )


def _scheme() -> BatchSettlementEvmScheme:
    return BatchSettlementEvmScheme(RECEIVER)


def _is_held(scheme: BatchSettlementEvmScheme, pending_id: str | None = None) -> bool:
    lock = scheme.get_lock_storage()
    assert lock is not None
    return lock.is_held(_channel_id(), pending_id)


def _hold(scheme: BatchSettlementEvmScheme, pending_id: str) -> None:
    lock = scheme.get_lock_storage()
    assert lock is not None
    assert lock.acquire(_channel_id(), pending_id, 600_000) is True


def _seed_channel(scheme: BatchSettlementEvmScheme, **kwargs) -> Channel:
    channel_id = _channel_id()
    defaults = {
        "channel_id": channel_id,
        "channel_config": _channel_config(),
        "charged_cumulative_amount": "0",
        "signed_max_claimable": "0",
        "signature": "0x",
        "balance": "1000",
        "total_claimed": "0",
        "withdraw_requested_at": 0,
        "refund_nonce": 0,
        "last_request_timestamp": 0,
    }
    defaults.update(kwargs)
    ch = Channel(**defaults)
    scheme.get_storage().update_channel(channel_id, lambda _current: ch)
    return ch


def _valid_verify_result() -> VerifyResponse:
    return VerifyResponse(
        is_valid=True,
        payer="0xpayer",
        extra={"balance": "1000", "totalClaimed": "0"},
    )


def _reserve(scheme: BatchSettlementEvmScheme, payload: PaymentPayload) -> None:
    ctx_before = VerifyContext(payment_payload=payload, requirements=_requirements())
    assert handle_before_verify(scheme, ctx_before) is None
    ctx_after = VerifyResultContext(
        payment_payload=payload,
        requirements=_requirements(),
        result=_valid_verify_result(),
    )
    assert handle_after_verify(scheme, ctx_after) is None


class TestHandleBeforeVerify:
    def test_non_batch_payload_returns_none(self):
        scheme = _scheme()
        payload = PaymentPayload(
            x402_version=2,
            payload={"type": "junk"},
            accepted=_requirements(),
        )
        ctx = VerifyContext(payment_payload=payload, requirements=_requirements())
        assert handle_before_verify(scheme, ctx) is None

    def test_does_not_mutate_storage_on_match(self):
        scheme = _scheme()
        ctx = VerifyContext(
            payment_payload=_voucher_payload(max_claimable="100"),
            requirements=_requirements(amount="100"),
        )
        out = handle_before_verify(scheme, ctx)
        assert out is None
        assert scheme.get_storage().get(_channel_id()) is None
        request_ctx = scheme.read_request_context(ctx.payment_payload)
        assert request_ctx is not None
        assert request_ctx.pending_id is not None
        assert request_ctx.reservation_committed is True
        assert _is_held(scheme, request_ctx.pending_id)

    def test_snapshot_is_bound_to_request_network_without_mutating_storage(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="0", signed_max_claimable="100")
        payload = _voucher_payload(max_claimable="100")
        ctx = VerifyContext(payment_payload=payload, requirements=_requirements(amount="100"))

        assert handle_before_verify(scheme, ctx) is None

        snapshot = scheme.read_request_context(payload).channel_snapshot
        assert snapshot is not None
        assert snapshot.network == NETWORK
        assert scheme.get_storage().get(_channel_id()).network is None

    def test_non_canonical_channel_id_aborts_before_storage(self):
        scheme = _scheme()
        ctx = VerifyContext(
            payment_payload=_voucher_payload(channel_id="../../evil"),
            requirements=_requirements(),
        )
        out = handle_before_verify(scheme, ctx)
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_INVALID_CHANNEL_ID
        assert scheme.get_storage().list() == []

    def test_channel_id_mismatch_aborts(self):
        scheme = _scheme()
        ctx = VerifyContext(
            payment_payload=_voucher_payload(channel_id="0x" + "ab" * 32),
            requirements=_requirements(),
        )
        out = handle_before_verify(scheme, ctx)
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CHANNEL_ID_MISMATCH

    def test_cumulative_mismatch_aborts_and_releases_lock(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="500")
        ctx = VerifyContext(
            payment_payload=_voucher_payload(max_claimable="100"),
            requirements=_requirements(amount="100"),
        )
        out = handle_before_verify(scheme, ctx)
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CUMULATIVE_AMOUNT_MISMATCH
        assert not _is_held(scheme)
        assert scheme.read_request_context(ctx.payment_payload).channel_snapshot is not None

    def test_busy_channel_aborts_before_verify(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="0")
        _hold(scheme, "0xpending")
        ctx = VerifyContext(
            payment_payload=_voucher_payload(max_claimable="100"),
            requirements=_requirements(amount="100"),
        )
        out = handle_before_verify(scheme, ctx)
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CHANNEL_BUSY
        assert _is_held(scheme, "0xpending")
        assert scheme.read_request_context(ctx.payment_payload) is None

    @pytest.mark.parametrize("value", ["x", None])
    @pytest.mark.parametrize(
        ("field", "reason"),
        [("pendingId", ERR_UNEXPECTED_PENDING_ID), ("cancel", ERR_UNEXPECTED_CANCEL)],
    )
    def test_rejects_server_authored_settle_fields(self, field, reason, value):
        scheme = _scheme()
        payload = _voucher_payload()
        payload.payload[field] = value
        out = handle_before_verify(
            scheme, VerifyContext(payment_payload=payload, requirements=_requirements())
        )
        assert isinstance(out, AbortResult)
        assert out.reason == reason
        assert not _is_held(scheme)

    def test_storage_read_error_fails_closed_and_releases_lock(self):
        class _BrokenGet(InMemoryChannelStorage):
            def get(self, channel_id):
                raise RuntimeError("disk gone")

        scheme = BatchSettlementEvmScheme(
            RECEIVER, BatchSettlementEvmSchemeServerConfig(storage=_BrokenGet())
        )
        payload = _voucher_payload()
        out = handle_before_verify(
            scheme, VerifyContext(payment_payload=payload, requirements=_requirements())
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VERIFICATION_STATE_UNAVAILABLE
        assert not _is_held(scheme)
        assert scheme.read_request_context(payload) is None

    def test_lock_implementation_error_fails_closed(self):
        class _BuggyLock(InMemoryChannelStorage):
            def acquire(self, channel_id, pending_id, ttl_ms):
                raise TypeError("bug in lock adapter")

        scheme = BatchSettlementEvmScheme(
            RECEIVER, BatchSettlementEvmSchemeServerConfig(storage=_BuggyLock())
        )
        out = handle_before_verify(
            scheme, VerifyContext(payment_payload=_voucher_payload(), requirements=_requirements())
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VERIFICATION_STATE_UNAVAILABLE

    def test_lock_io_error_is_optimistic(self):
        class _FlakyLock(InMemoryChannelStorage):
            def acquire(self, channel_id, pending_id, ttl_ms):
                raise OSError("lock store unreachable")

        scheme = BatchSettlementEvmScheme(
            RECEIVER, BatchSettlementEvmSchemeServerConfig(storage=_FlakyLock())
        )
        payload = _voucher_payload()
        out = handle_before_verify(
            scheme, VerifyContext(payment_payload=payload, requirements=_requirements())
        )
        assert out is None
        assert scheme.read_request_context(payload).reservation_committed is False

    def test_does_not_reject_deposits_below_min_deposit_when_enforcement_is_disabled(self):
        scheme = _scheme()
        requirements = PaymentRequirements(
            scheme=SCHEME_BATCH_SETTLEMENT,
            network=NETWORK,
            asset=USDC,
            amount="1000",
            pay_to=RECEIVER,
            max_timeout_seconds=60,
            extra={"receiverAuthorizer": AUTHORIZER, "minDeposit": "10000"},
        )
        result = handle_before_verify(
            scheme,
            VerifyContext(
                payment_payload=_deposit_payload("5000", "1000"),
                requirements=requirements,
            ),
        )
        assert result is None

    def test_rejects_deposits_below_min_deposit_when_enforcement_is_enabled(self):
        enforcing_server = BatchSettlementEvmScheme(
            RECEIVER, BatchSettlementEvmSchemeServerConfig(enforce_min_deposit=True)
        )
        requirements = PaymentRequirements(
            scheme=SCHEME_BATCH_SETTLEMENT,
            network=NETWORK,
            asset=USDC,
            amount="1000",
            pay_to=RECEIVER,
            max_timeout_seconds=60,
            extra={"receiverAuthorizer": AUTHORIZER, "minDeposit": "10000"},
        )

        below_min = handle_before_verify(
            enforcing_server,
            VerifyContext(
                payment_payload=_deposit_payload("5000", "1000"),
                requirements=requirements,
            ),
        )
        assert isinstance(below_min, AbortResult)
        assert below_min.reason == ERR_DEPOSIT_BELOW_MIN_DEPOSIT

        at_min = handle_before_verify(
            enforcing_server,
            VerifyContext(
                payment_payload=_deposit_payload("10000", "1000"),
                requirements=requirements,
            ),
        )
        assert at_min is None

    def test_enforces_the_default_10x_min_deposit_hint_when_extra_min_deposit_is_omitted(self):
        enforcing_server = BatchSettlementEvmScheme(
            RECEIVER, BatchSettlementEvmSchemeServerConfig(enforce_min_deposit=True)
        )
        requirements = _requirements(amount="1000")
        below_default = handle_before_verify(
            enforcing_server,
            VerifyContext(
                payment_payload=_deposit_payload("5000", "1000"),
                requirements=requirements,
            ),
        )
        assert isinstance(below_default, AbortResult)
        assert below_default.reason == ERR_DEPOSIT_BELOW_MIN_DEPOSIT


class TestHandleAfterVerify:
    def test_stashes_snapshot_without_writing_storage(self):
        scheme = _scheme()
        payload = _voucher_payload(max_claimable="100")
        ctx_before = VerifyContext(
            payment_payload=payload,
            requirements=_requirements(amount="100"),
        )
        handle_before_verify(scheme, ctx_before)
        assert scheme.get_storage().get(_channel_id()) is None

        ctx_after = VerifyResultContext(
            payment_payload=payload,
            requirements=_requirements(amount="100"),
            result=_valid_verify_result(),
        )
        out = handle_after_verify(scheme, ctx_after)
        assert out is None
        assert scheme.get_storage().get(_channel_id()) is None
        request_ctx = scheme.read_request_context(payload)
        assert request_ctx.reservation_committed is True
        assert _is_held(scheme, request_ctx.pending_id)
        snapshot = request_ctx.channel_snapshot
        assert snapshot is not None
        assert snapshot.charged_cumulative_amount == "0"
        assert snapshot.network == NETWORK

    def test_snapshot_binds_legacy_row_to_request_network(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="0", signed_max_claimable="100")
        payload = _voucher_payload(max_claimable="100")
        _reserve(scheme, payload)

        assert scheme.read_request_context(payload).channel_snapshot.network == NETWORK
        assert scheme.get_storage().get(_channel_id()).network is None

    def _after_verify_no_record(self, max_claimable: str, extra: dict, *, deposit: bool = False):
        scheme = _scheme()
        payload = (
            _deposit_payload("500", max_claimable)
            if deposit
            else _voucher_payload(max_claimable=max_claimable)
        )
        requirements = _requirements(amount="100")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )
        out = handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=requirements,
                result=VerifyResponse(is_valid=True, payer="0xpayer", extra=extra),
            ),
        )
        return scheme, payload, out

    def test_no_record_baseline_is_onchain_total_claimed(self):
        scheme, payload, out = self._after_verify_no_record(
            "1100", {"balance": "5000", "totalClaimed": "1000"}
        )
        assert out is None
        assert scheme.get_storage().get(_channel_id()) is None
        ch = scheme.read_request_context(payload).channel_snapshot
        assert ch is not None
        assert ch.charged_cumulative_amount == "1000"
        assert ch.total_claimed == "1000"
        assert ch.network == NETWORK

    def test_no_record_shortfall_voucher_aborts_with_onchain_baseline_snapshot(self):
        scheme, payload, out = self._after_verify_no_record(
            "1001", {"balance": "5000", "totalClaimed": "1000", "refundNonce": 2}
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CUMULATIVE_AMOUNT_MISMATCH
        assert scheme.get_storage().get(_channel_id()) is None
        assert not _is_held(scheme)
        snapshot = scheme.read_request_context(payload).channel_snapshot
        assert snapshot is not None
        assert snapshot.charged_cumulative_amount == "1000"
        assert snapshot.balance == "5000"
        assert snapshot.total_claimed == "1000"
        assert snapshot.refund_nonce == 2
        assert snapshot.network == NETWORK

    def test_no_record_shortfall_deposit_aborts(self):
        _, _, out = self._after_verify_no_record(
            "1001", {"balance": "5000", "totalClaimed": "1000"}, deposit=True
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CUMULATIVE_AMOUNT_MISMATCH

    @pytest.mark.parametrize(
        "extra",
        [
            {"balance": "5000"},
            {"balance": "5000", "totalClaimed": None},
            {"balance": "5000", "totalClaimed": "abc"},
            {"balance": "5000", "totalClaimed": "-1"},
            {"balance": "5000", "totalClaimed": True},
        ],
    )
    def test_no_record_missing_or_invalid_total_claimed_fails_closed(self, extra):
        scheme, _, out = self._after_verify_no_record("1100", extra)
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VERIFICATION_STATE_UNAVAILABLE
        assert scheme.get_storage().get(_channel_id()) is None

    def test_invalid_result_does_not_create_channel(self):
        scheme = _scheme()
        payload = _voucher_payload(max_claimable="100")
        handle_before_verify(
            scheme,
            VerifyContext(payment_payload=payload, requirements=_requirements()),
        )
        handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=_requirements(),
                result=VerifyResponse(is_valid=False, invalid_reason="bad"),
            ),
        )
        assert scheme.get_storage().get(_channel_id()) is None

    def test_refund_returns_skip_handler(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="100", signed_max_claimable="100")
        payload = _voucher_payload(max_claimable="100")
        payload.payload["type"] = "refund"
        requirements = _requirements(amount="100")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )
        out = handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=requirements,
                result=_valid_verify_result(),
            ),
        )
        assert isinstance(out, SkipHandlerResult)

    def test_missing_request_context_aborts(self):
        scheme = _scheme()
        payload = _voucher_payload()
        out = handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=_requirements(),
                result=_valid_verify_result(),
            ),
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_VERIFICATION_STATE_UNAVAILABLE


_PENDING_WITHDRAW_AT = 1_700_000_000


def _pending_withdrawal_extra() -> dict:
    return {
        "balance": "900",
        "totalClaimed": "100",
        "withdrawRequestedAt": _PENDING_WITHDRAW_AT,
        "refundNonce": "0",
    }


class TestHandleAfterVerifyPendingWithdrawal:
    @pytest.mark.parametrize(
        ("payload", "result", "want_abort"),
        [
            pytest.param(
                lambda: _voucher_payload(max_claimable="200"),
                VerifyResponse(
                    is_valid=False,
                    invalid_reason=ERR_WITHDRAWAL_PENDING,
                    extra=_pending_withdrawal_extra(),
                ),
                False,
                id="voucher rejected by facilitator",
            ),
            pytest.param(
                lambda: _voucher_payload(max_claimable="200"),
                VerifyResponse(is_valid=True, payer="0xpayer", extra=_pending_withdrawal_extra()),
                True,
                id="voucher admitted by facilitator",
            ),
            pytest.param(
                lambda: _deposit_payload("500", "200"),
                VerifyResponse(is_valid=True, payer="0xpayer", extra=_pending_withdrawal_extra()),
                True,
                id="deposit admitted by facilitator",
            ),
        ],
    )
    def test_mirrors_withdraw_requested_at_without_reserving(self, payload, result, want_abort):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="100", signed_max_claimable="100")
        payload = payload()
        requirements = _requirements(amount="100")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )

        out = handle_after_verify(
            scheme,
            VerifyResultContext(payment_payload=payload, requirements=requirements, result=result),
        )

        if want_abort:
            assert isinstance(out, AbortResult)
            assert out.reason == ERR_WITHDRAWAL_PENDING
        else:
            assert out is None
        assert scheme.take_request_context(payload) is None
        ch = scheme.get_storage().get(_channel_id())
        assert ch.withdraw_requested_at == _PENDING_WITHDRAW_AT
        assert ch.charged_cumulative_amount == "100"
        assert not _is_held(scheme)

    def test_failed_deposit_settle_mirrors_withdraw_requested_at(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="100", signed_max_claimable="100")
        payload = _deposit_payload("500", "200")
        requirements = _requirements(amount="100")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )

        handle_settle_failure(
            scheme,
            SettleFailureContext(
                payment_payload=payload,
                requirements=requirements,
                error=Exception(ERR_WITHDRAWAL_PENDING),
                result=SettleResponse(
                    success=False,
                    error_reason=ERR_WITHDRAWAL_PENDING,
                    transaction="",
                    network=NETWORK,
                    extra={"channelState": _pending_withdrawal_extra()},
                ),
            ),
        )

        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.withdraw_requested_at == _PENDING_WITHDRAW_AT
        assert ch.charged_cumulative_amount == "100"
        assert scheme.read_request_context(payload) is None

    def test_failed_deposit_settle_mirrors_withdraw_requested_at_from_settle_error(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="100", signed_max_claimable="100")
        payload = _deposit_payload("500", "200")
        requirements = _requirements(amount="100")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )

        handle_settle_failure(
            scheme,
            SettleFailureContext(
                payment_payload=payload,
                requirements=requirements,
                error=SettleError(
                    ERR_WITHDRAWAL_PENDING,
                    extra={"channelState": _pending_withdrawal_extra()},
                ),
            ),
        )

        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.withdraw_requested_at == _PENDING_WITHDRAW_AT
        assert ch.onchain_synced_at is not None and ch.onchain_synced_at > 0
        assert scheme.read_request_context(payload) is None

    def test_fresh_verify_clears_finalized_withdrawal_and_stale_verify_does_not(self):
        scheme = _scheme()
        _seed_channel(
            scheme,
            balance="5000",
            charged_cumulative_amount="100",
            signed_max_claimable="100",
            withdraw_requested_at=_PENDING_WITHDRAW_AT,
            onchain_synced_at=int(time.time() * 1000) - 10_000,
        )
        requirements = _requirements(amount="100")
        payload = _voucher_payload(max_claimable="200")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )
        assert (
            handle_after_verify(
                scheme,
                VerifyResultContext(
                    payment_payload=payload,
                    requirements=requirements,
                    result=VerifyResponse(
                        is_valid=True,
                        payer="0xpayer",
                        extra={
                            "channelId": _channel_id(),
                            "balance": "5000",
                            "totalClaimed": "100",
                            "withdrawRequestedAt": 0,
                            "refundNonce": "0",
                        },
                    ),
                ),
            )
            is None
        )
        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        # /verify only stashes its snapshot; the charge commit mirrors it onto the row.
        assert ch.withdraw_requested_at == _PENDING_WITHDRAW_AT
        assert isinstance(
            handle_before_settle(
                scheme, SettleContext(payment_payload=payload, requirements=requirements)
            ),
            SkipSettleResult,
        )
        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.withdraw_requested_at == 0
        assert ch.charged_cumulative_amount == "200"
        assert is_onchain_state_fresh(
            ch.onchain_synced_at, ch.withdraw_requested_at, 60_000, int(time.time() * 1000)
        )

        # Expire cache so the second verify goes remote, mirror a new pending withdrawal
        # while it is in flight, and confirm the stale verify does not clear it.
        scheme.get_storage().update_channel(
            _channel_id(),
            lambda c: (setattr(c := c.copy(), "onchain_synced_at", 1) or c) if c else None,
        )
        payload2 = _voucher_payload(max_claimable="300")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload2, requirements=requirements)
            )
            is None
        )
        time.sleep(0.005)
        raise_withdraw_requested_at(scheme.get_storage(), _channel_id(), _PENDING_WITHDRAW_AT + 10)
        assert (
            handle_after_verify(
                scheme,
                VerifyResultContext(
                    payment_payload=payload2,
                    requirements=requirements,
                    result=VerifyResponse(
                        is_valid=True,
                        payer="0xpayer",
                        extra={
                            "channelId": _channel_id(),
                            "balance": "5000",
                            "totalClaimed": "100",
                            "withdrawRequestedAt": 0,
                            "refundNonce": "0",
                        },
                    ),
                ),
            )
            is None
        )
        assert isinstance(
            handle_before_settle(
                scheme, SettleContext(payment_payload=payload2, requirements=requirements)
            ),
            SkipSettleResult,
        )
        ch2 = scheme.get_storage().get(_channel_id())
        assert ch2 is not None
        assert ch2.withdraw_requested_at == _PENDING_WITHDRAW_AT + 10
        assert ch2.charged_cumulative_amount == "300"

    def test_deposit_after_settle_clears_finalized_withdrawal_and_guards_stale_snapshots(self):
        # Fresh post-deposit read clears withdraw_requested_at to 0.
        scheme = _scheme()
        _seed_channel(
            scheme,
            balance="1000",
            total_claimed="400",
            charged_cumulative_amount="400",
            signed_max_claimable="400",
            withdraw_requested_at=_PENDING_WITHDRAW_AT,
            refund_nonce=5,
            onchain_synced_at=1000,
        )
        payload = _deposit_payload("5000", "500")
        requirements = _requirements(amount="100")
        scheme.merge_request_context(
            payload, channel_id=_channel_id(), pending_id="p-fresh", verify_started_at=2000
        )
        _hold(scheme, "p-fresh")
        handle_after_settle(
            scheme,
            SettleResultContext(
                payment_payload=payload,
                requirements=requirements,
                result=SettleResponse(
                    success=True,
                    transaction="0xtx",
                    network=NETWORK,
                    extra={
                        "channelState": {
                            "channelId": _channel_id(),
                            "balance": "6000",
                            "totalClaimed": "400",
                            "withdrawRequestedAt": 0,
                            "refundNonce": "5",
                        }
                    },
                ),
            ),
        )
        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.withdraw_requested_at == 0
        assert ch.refund_nonce == 5

        # Stale refundNonce keeps stored withdraw_requested_at, total_claimed, refund_nonce, and onchain_synced_at.
        scheme2 = _scheme()
        _seed_channel(
            scheme2,
            balance="1000",
            total_claimed="400",
            charged_cumulative_amount="400",
            signed_max_claimable="400",
            withdraw_requested_at=_PENDING_WITHDRAW_AT,
            refund_nonce=5,
            onchain_synced_at=1000,
        )
        payload2 = _deposit_payload("5000", "500")
        scheme2.merge_request_context(
            payload2, channel_id=_channel_id(), pending_id="p-stale", verify_started_at=2000
        )
        _hold(scheme2, "p-stale")
        handle_after_settle(
            scheme2,
            SettleResultContext(
                payment_payload=payload2,
                requirements=requirements,
                result=SettleResponse(
                    success=True,
                    transaction="0xtx",
                    network=NETWORK,
                    extra={
                        "channelState": {
                            "channelId": _channel_id(),
                            "balance": "6000",
                            "totalClaimed": "100",
                            "withdrawRequestedAt": 0,
                            "refundNonce": "1",
                        }
                    },
                ),
            ),
        )
        ch2 = scheme2.get_storage().get(_channel_id())
        assert ch2 is not None
        assert ch2.withdraw_requested_at == _PENDING_WITHDRAW_AT
        assert ch2.total_claimed == "400"
        assert ch2.refund_nonce == 5
        assert ch2.onchain_synced_at == 1000

    def test_stale_verify_snapshot_does_not_overwrite_balance_and_settle_guards_balance(self):
        scheme = _scheme()
        _seed_channel(
            scheme,
            balance="5000",
            charged_cumulative_amount="1000",
            signed_max_claimable="1000",
            refund_nonce=0,
        )
        payload = _voucher_payload(max_claimable="2000")
        requirements = _requirements(amount="1000")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )

        # Simulate a concurrent refund landing while /verify was in flight.
        def apply_refund(current: Channel | None) -> Channel | None:
            assert current is not None
            next_ch = current.copy()
            next_ch.balance = "1500"
            next_ch.refund_nonce = 1
            next_ch.onchain_synced_at = int(time.time() * 1000) + 10_000
            return next_ch

        scheme.get_storage().update_channel(_channel_id(), apply_refund)

        # /verify returns the pre-refund snapshot (balance=5000, refundNonce=0).
        out = handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=requirements,
                result=VerifyResponse(
                    is_valid=True,
                    payer="0xpayer",
                    extra={
                        "channelId": _channel_id(),
                        "balance": "5000",
                        "totalClaimed": "0",
                        "withdrawRequestedAt": 0,
                        "refundNonce": "0",
                    },
                ),
            ),
        )
        assert out is None

        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.balance == "1500"
        assert ch.refund_nonce == 1

        # Voucher commit must reject charging 2000 above the 1500 balance.
        settle_out = handle_before_settle(
            scheme,
            SettleContext(payment_payload=payload, requirements=requirements),
        )
        assert isinstance(settle_out, AbortResult)
        assert settle_out.reason == ERR_CUMULATIVE_EXCEEDS_BALANCE
        ch_after = scheme.get_storage().get(_channel_id())
        assert ch_after is not None
        assert ch_after.charged_cumulative_amount == "1000"
        assert ch_after.balance == "1500"
        assert not _is_held(scheme)

    def test_after_verify_stamps_onchain_synced_at_with_verify_started_at(self):
        scheme = _scheme()
        payload = _voucher_payload("1000")
        requirements = _requirements(amount="1000")
        handle_before_verify(
            scheme, VerifyContext(payment_payload=payload, requirements=requirements)
        )
        rc = scheme.read_request_context(payload)
        assert rc is not None and rc.verify_started_at is not None
        verify_started_at = rc.verify_started_at - 5_000
        rc.verify_started_at = verify_started_at

        out = handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=requirements,
                result=VerifyResponse(
                    is_valid=True,
                    payer="0xpayer",
                    extra={
                        "channelId": _channel_id(),
                        "balance": "5000",
                        "totalClaimed": "0",
                        "withdrawRequestedAt": 0,
                        "refundNonce": "0",
                    },
                ),
            ),
        )
        assert out is None
        rc = scheme.read_request_context(payload)
        assert rc is not None and rc.channel_snapshot is not None
        assert rc.channel_snapshot.onchain_synced_at == verify_started_at

    def test_refund_is_still_admitted(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="100", signed_max_claimable="100")
        payload = _voucher_payload("100", payload_type="refund")
        requirements = _requirements(amount="0")
        handle_before_verify(
            scheme, VerifyContext(payment_payload=payload, requirements=requirements)
        )

        out = handle_after_verify(
            scheme,
            VerifyResultContext(
                payment_payload=payload,
                requirements=requirements,
                result=VerifyResponse(
                    is_valid=True, payer="0xpayer", extra=_pending_withdrawal_extra()
                ),
            ),
        )

        assert isinstance(out, SkipHandlerResult)
        rc = scheme.read_request_context(payload)
        assert rc is not None and rc.channel_snapshot is not None
        assert rc.channel_snapshot.withdraw_requested_at == _PENDING_WITHDRAW_AT
        assert _is_held(scheme)

    def test_cached_state_with_pending_withdrawal_is_never_fresh(self):
        now = int(time.time() * 1000)
        ch = Channel(
            channel_id=_channel_id(),
            channel_config=_channel_config(),
            onchain_synced_at=now,
        )
        assert is_onchain_state_fresh(ch.onchain_synced_at, ch.withdraw_requested_at, 60_000, now)
        assert not is_onchain_state_fresh(ch.onchain_synced_at, ch.withdraw_requested_at, 0, now)
        ch.withdraw_requested_at = _PENDING_WITHDRAW_AT
        assert not is_onchain_state_fresh(
            ch.onchain_synced_at, ch.withdraw_requested_at, 60_000, now
        )


class TestHandleVerifyFailure:
    def test_does_not_clear_before_reservation_committed(self):
        scheme = _scheme()
        payload = _voucher_payload()
        handle_before_verify(
            scheme,
            VerifyContext(payment_payload=payload, requirements=_requirements()),
        )

        class _FailureCtx:
            payment_payload = payload

        handle_verify_failure(scheme, _FailureCtx())  # type: ignore[arg-type]
        assert scheme.get_storage().get(_channel_id()) is None
        assert not _is_held(scheme)
        assert scheme.read_request_context(payload) is None


class TestHandleVerifiedPaymentCanceled:
    def test_handler_threw_clears_committed_reservation(self):
        scheme = _scheme()
        payload = _voucher_payload()
        _reserve(scheme, payload)
        assert _is_held(scheme)

        class _Ctx:
            reason = "handler_threw"
            payment_payload = payload

        handle_verified_payment_canceled(scheme, _Ctx())  # type: ignore[arg-type]
        assert not _is_held(scheme)

    def test_after_verify_aborted_clears_committed_reservation(self):
        scheme = _scheme()
        payload = _voucher_payload()
        _reserve(scheme, payload)

        class _Ctx:
            reason = "after_verify_aborted"
            payment_payload = payload

        handle_verified_payment_canceled(scheme, _Ctx())  # type: ignore[arg-type]
        assert not _is_held(scheme)

    def test_settlement_preflight_failed_clears_committed_reservation(self):
        scheme = _scheme()
        payload = _voucher_payload()
        _reserve(scheme, payload)

        class _Ctx:
            reason = "settlement_preflight_failed"
            payment_payload = payload

        handle_verified_payment_canceled(scheme, _Ctx())  # type: ignore[arg-type]
        assert not _is_held(scheme)

    def test_other_reason_does_not_clear(self):
        scheme = _scheme()
        payload = _voucher_payload()
        _reserve(scheme, payload)

        class _Ctx:
            reason = "some_other_reason"
            payment_payload = payload

        handle_verified_payment_canceled(scheme, _Ctx())  # type: ignore[arg-type]
        assert _is_held(scheme)


class TestEnrichPaymentRequiredResponse:
    def test_non_cumulative_mismatch_passthrough(self):
        scheme = _scheme()

        class _Ctx:
            error = "some_other_error"
            payment_payload = _voucher_payload()
            requirements = [_requirements()]

        assert handle_enrich_payment_required_response(scheme, _Ctx()) is None  # type: ignore[arg-type]

    def test_mismatch_embeds_channel_state(self):
        scheme = _scheme()
        _seed_channel(
            scheme,
            charged_cumulative_amount="500",
            balance="2000",
            total_claimed="100",
            signed_max_claimable="500",
            signature="0xabcd",
        )

        class _Ctx:
            error = ERR_CUMULATIVE_AMOUNT_MISMATCH
            payment_payload = _voucher_payload()
            requirements = [_requirements()]

        out = handle_enrich_payment_required_response(scheme, _Ctx())  # type: ignore[arg-type]
        assert out is not None and len(out) == 1
        extra = out[0].extra or {}
        assert "channelState" in extra
        assert extra["channelState"]["balance"] == "2000"
        assert extra["channelState"]["chargedCumulativeAmount"] == "500"
        assert "voucherState" in extra
        assert extra["voucherState"]["signedMaxClaimable"] == "500"

    def test_mismatch_enriches_every_matching_accept_on_paid_network(self):
        scheme = _scheme()
        _seed_channel(
            scheme,
            charged_cumulative_amount="500",
            balance="2000",
            total_claimed="100",
            signed_max_claimable="500",
            signature="0xabcd",
        )
        paid = _requirements()
        same_network_other_asset = paid.model_copy(deep=True)
        same_network_other_asset.asset = "0x2222222222222222222222222222222222222222"
        other_network = paid.model_copy(deep=True)
        other_network.network = "eip155:84532"
        exact = PaymentRequirements(
            scheme="exact",
            network=NETWORK,
            asset="0x1",
            amount="1",
            pay_to=RECEIVER,
            max_timeout_seconds=60,
            extra={},
        )
        original_other_network_extra = dict(other_network.extra)

        class _Ctx:
            error = ERR_CUMULATIVE_AMOUNT_MISMATCH
            payment_payload = _voucher_payload()
            requirements = [other_network, exact, same_network_other_asset, paid]

        out = handle_enrich_payment_required_response(scheme, _Ctx())  # type: ignore[arg-type]
        assert out is not None and len(out) == 4
        for requirement in (same_network_other_asset, paid):
            extra = requirement.extra or {}
            assert extra["channelState"]["chargedCumulativeAmount"] == "500"
            assert extra["voucherState"]["signedMaxClaimable"] == "500"
        assert other_network.extra == original_other_network_extra
        assert exact.extra == {}


class TestHandleBeforeSettle:
    def test_resolved_percent_override_increments_charged_total(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="0", signed_max_claimable="10000")
        payload = _voucher_payload(max_claimable="10000")
        base_requirements = _requirements(amount="10000")
        resolved_amount = x402HTTPServerBase.resolve_settlement_override_amount(
            "7%", base_requirements
        )
        assert resolved_amount == "700"

        ctx_before = VerifyContext(payment_payload=payload, requirements=base_requirements)
        assert handle_before_verify(scheme, ctx_before) is None
        assert (
            handle_after_verify(
                scheme,
                VerifyResultContext(
                    payment_payload=payload,
                    requirements=base_requirements,
                    result=_valid_verify_result(),
                ),
            )
            is None
        )

        ctx = SettleContext(
            payment_payload=payload,
            requirements=base_requirements.model_copy(update={"amount": resolved_amount}),
        )
        out = handle_before_settle(scheme, ctx)
        assert isinstance(out, SkipSettleResult)
        extra = out.result.extra or {}
        assert list(extra) == ["channelState", "chargedAmount", "commitmentId"]
        assert extra["channelState"]["channelId"] == _channel_id()
        assert extra["commitmentId"] == f"{_channel_id()}:10000"
        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.charged_cumulative_amount == "700"
        assert ch.network == NETWORK

        # A repeated settle of the same payload must not charge a second time.
        repeat = handle_before_settle(scheme, ctx)
        assert isinstance(repeat, AbortResult)
        assert repeat.reason == ERR_CHANNEL_BUSY
        ch_after = scheme.get_storage().get(_channel_id())
        assert ch_after is not None
        assert ch_after.charged_cumulative_amount == "700"

    def test_aborts_without_verify_context(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="0", signed_max_claimable="0")
        payload = _voucher_payload(max_claimable="100")
        ctx = SettleContext(payment_payload=payload, requirements=_requirements(amount="100"))

        out = handle_before_settle(scheme, ctx)
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CHANNEL_BUSY
        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.charged_cumulative_amount == "0"

    def test_aborts_when_charged_watermark_changed_since_verify(self):
        scheme = _scheme()
        _seed_channel(scheme, charged_cumulative_amount="0", signed_max_claimable="0")
        payload = _voucher_payload(max_claimable="1000")
        requirements = _requirements(amount="1000")
        assert (
            handle_before_verify(
                scheme, VerifyContext(payment_payload=payload, requirements=requirements)
            )
            is None
        )
        assert (
            handle_after_verify(
                scheme,
                VerifyResultContext(
                    payment_payload=payload,
                    requirements=requirements,
                    result=_valid_verify_result(),
                ),
            )
            is None
        )

        # Simulate a concurrent charge advancing the stored watermark before settle commits.
        scheme.get_storage().update_channel(
            _channel_id(),
            lambda cur: (
                None
                if cur is None
                else Channel(**{**cur.__dict__, "charged_cumulative_amount": "500"})
            ),
        )

        out = handle_before_settle(
            scheme,
            SettleContext(
                payment_payload=payload,
                requirements=requirements.model_copy(update={"amount": "100"}),
            ),
        )
        assert isinstance(out, AbortResult)
        assert out.reason == ERR_CUMULATIVE_AMOUNT_MISMATCH
        ch = scheme.get_storage().get(_channel_id())
        assert ch is not None
        assert ch.charged_cumulative_amount == "500"


class _FaultyStorage(InMemoryChannelStorage):
    """In-memory storage whose update_channel fails or returns a forced result."""

    def __init__(
        self,
        update_error: Exception | None = None,
        force_result: ChannelUpdateResult | None = None,
    ) -> None:
        super().__init__()
        self.update_error = update_error
        self.force_result = force_result

    def update_channel(self, channel_id, update):
        if self.update_error is not None:
            raise self.update_error
        if self.force_result is not None:
            return self.force_result
        return super().update_channel(channel_id, update)


def _deposit_after_settle_ctx(payload: PaymentPayload) -> SettleResultContext:
    return SettleResultContext(
        payment_payload=payload,
        requirements=_requirements(amount="1000"),
        result=SettleResponse(
            success=True,
            transaction="0xdeposit",
            network=NETWORK,
            payer="0xpayer",
            extra={
                "channelState": {
                    "channelId": _channel_id(),
                    "balance": "10000",
                    "totalClaimed": "0",
                    "withdrawRequestedAt": 0,
                    "refundNonce": "0",
                }
            },
        ),
    )


def _reserved_deposit_scheme(storage: InMemoryChannelStorage):
    scheme = BatchSettlementEvmScheme(
        RECEIVER, BatchSettlementEvmSchemeServerConfig(storage=storage)
    )
    _seed_channel(scheme, charged_cumulative_amount="0")
    _hold(scheme, "p-deposit")
    payload = _deposit_payload("5000", "1000")
    scheme.merge_request_context(
        payload,
        channel_id=_channel_id(),
        pending_id="p-deposit",
        reservation_committed=True,
    )
    return scheme, payload


class TestHandleAfterSettleDeposit:
    def test_persist_error_aborts_voucher_store_unavailable(self):
        storage = _FaultyStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        storage.update_error = RuntimeError("storage write failed")

        with pytest.raises(AfterSettleAbortError) as exc:
            handle_after_settle(scheme, _deposit_after_settle_ctx(payload))

        assert exc.value.reason == ERR_VOUCHER_STORE_UNAVAILABLE
        assert exc.value.message == "storage write failed"

    @pytest.mark.parametrize(
        "forced",
        [
            ChannelUpdateResult(channel=None, status="deleted"),
            ChannelUpdateResult(channel=None, status="unchanged"),
            ChannelUpdateResult(channel=None, status="updated"),
        ],
        ids=["deleted", "unchanged", "updated_without_row"],
    )
    def test_persist_status_without_updated_channel_aborts_busy(self, forced):
        storage = _FaultyStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        storage.force_result = forced

        with pytest.raises(AfterSettleAbortError) as exc:
            handle_after_settle(scheme, _deposit_after_settle_ctx(payload))

        assert exc.value.reason == ERR_CHANNEL_BUSY

    def test_missing_channel_row_aborts_missing_channel(self):
        storage = InMemoryChannelStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        storage.update_channel(_channel_id(), lambda _current: None)

        with pytest.raises(AfterSettleAbortError) as exc:
            handle_after_settle(scheme, _deposit_after_settle_ctx(payload))

        assert exc.value.reason == ERR_MISSING_CHANNEL

    def test_persist_updates_channel_without_abort(self):
        storage = InMemoryChannelStorage()
        scheme, payload = _reserved_deposit_scheme(storage)

        handle_after_settle(scheme, _deposit_after_settle_ctx(payload))

        channel = storage.get(_channel_id())
        assert channel is not None
        assert channel.charged_cumulative_amount == "1000"
        assert channel.network == NETWORK
        assert channel.balance == "10000"
        assert not _is_held(scheme)

    def test_held_by_another_request_aborts_busy(self):
        storage = InMemoryChannelStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        scheme.get_lock_storage().release(_channel_id(), "p-deposit")
        _hold(scheme, "p-other")

        with pytest.raises(AfterSettleAbortError) as exc:
            handle_after_settle(scheme, _deposit_after_settle_ctx(payload))

        assert exc.value.reason == ERR_CHANNEL_BUSY
        assert _is_held(scheme, "p-other")

    def test_malformed_channel_state_aborts_refund_payload(self):
        storage = InMemoryChannelStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        ctx = _deposit_after_settle_ctx(payload)
        ctx.result.extra["channelState"]["totalClaimed"] = "-1"

        with pytest.raises(AfterSettleAbortError) as exc:
            handle_after_settle(scheme, ctx)

        assert exc.value.reason == ERR_REFUND_PAYLOAD
        assert not _is_held(scheme)

    def test_total_claimed_is_never_lowered(self):
        storage = InMemoryChannelStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        storage.update_channel(
            _channel_id(), lambda c: Channel(**{**c.__dict__, "total_claimed": "500"})
        )
        ctx = _deposit_after_settle_ctx(payload)
        ctx.result.extra["channelState"]["totalClaimed"] = "100"

        handle_after_settle(scheme, ctx)

        assert storage.get(_channel_id()).total_claimed == "500"

    def test_omitted_counters_keep_onchain_synced_at(self):
        storage = InMemoryChannelStorage()
        scheme, payload = _reserved_deposit_scheme(storage)
        storage.update_channel(
            _channel_id(), lambda c: Channel(**{**c.__dict__, "onchain_synced_at": 42})
        )
        ctx = _deposit_after_settle_ctx(payload)
        ctx.result.extra["channelState"] = {"channelId": _channel_id(), "balance": "10000"}

        handle_after_settle(scheme, ctx)

        channel = storage.get(_channel_id())
        assert channel.balance == "10000"
        assert channel.onchain_synced_at == 42


def _reserved_refund(charged: str = "100"):
    scheme = BatchSettlementEvmScheme(RECEIVER)
    _seed_channel(scheme, charged_cumulative_amount=charged, total_claimed="50")
    _hold(scheme, "p-refund")
    payload = PaymentPayload(
        x402_version=2,
        payload={
            "type": "refund",
            "channelConfig": _channel_config().to_dict(),
            "voucher": {"channelId": _channel_id()},
        },
        accepted=_requirements(amount="0"),
    )
    scheme.merge_request_context(
        payload,
        channel_id=_channel_id(),
        pending_id="p-refund",
        reservation_committed=True,
    )
    return scheme, payload


def _refund_settled(scheme, payload, channel_state: dict | None) -> None:
    handle_after_settle(
        scheme,
        SettleResultContext(
            payment_payload=payload,
            requirements=_requirements(amount="0"),
            result=SettleResponse(
                success=True,
                transaction="0xrefund",
                network=NETWORK,
                payer="0xpayer",
                extra=None if channel_state is None else {"channelState": channel_state},
            ),
        ),
    )


class TestHandleEnrichSettlementResponse:
    def test_deposit_carries_commitment_id(self):
        scheme, payload = _reserved_deposit_scheme(InMemoryChannelStorage())
        ctx = _deposit_after_settle_ctx(payload)
        handle_after_settle(scheme, ctx)

        assert handle_enrich_settlement_response(scheme, ctx) == {
            "channelState": {"chargedCumulativeAmount": "1000"},
            "chargedAmount": "1000",
            "commitmentId": f"{_channel_id()}:1000",
        }

    def test_refund_omits_commitment_id(self):
        scheme, payload = _reserved_refund()
        scheme.remember_channel_snapshot(payload, scheme.get_storage().get(_channel_id()))
        ctx = SettleResultContext(
            payment_payload=payload,
            requirements=_requirements(amount="0"),
            result=SettleResponse(success=True, transaction="0xrefund", network=NETWORK),
        )

        assert handle_enrich_settlement_response(scheme, ctx) == {
            "channelState": {"chargedCumulativeAmount": "100"}
        }


class TestHandleAfterSettleRefund:
    def test_partial_refund_binds_legacy_row_to_settle_network(self):
        scheme, payload = _reserved_refund()

        _refund_settled(
            scheme,
            payload,
            {"balance": "600", "totalClaimed": "100", "withdrawRequestedAt": 0, "refundNonce": "1"},
        )

        channel = scheme.get_storage().get(_channel_id())
        assert channel is not None
        assert channel.network == NETWORK
        assert channel.balance == "600"
        assert channel.refund_nonce == 1
        assert channel.onchain_synced_at > 0
        assert not _is_held(scheme)

    def test_refund_down_to_charged_deletes_channel(self):
        scheme, payload = _reserved_refund(charged="100")

        _refund_settled(scheme, payload, {"balance": "100", "refundNonce": "1"})

        assert scheme.get_storage().get(_channel_id()) is None
        assert not _is_held(scheme)

    def test_omitted_balance_keeps_balance_and_forces_reread(self):
        scheme, payload = _reserved_refund()

        _refund_settled(scheme, payload, {"totalClaimed": "10", "refundNonce": "1"})

        channel = scheme.get_storage().get(_channel_id())
        assert channel.balance == "1000"
        assert channel.total_claimed == "50"
        assert channel.onchain_synced_at == 0

    def test_omitted_channel_state_keeps_stored_channel(self):
        scheme, payload = _reserved_refund()

        _refund_settled(scheme, payload, None)

        channel = scheme.get_storage().get(_channel_id())
        assert channel.balance == "1000"
        assert channel.refund_nonce == 0
        assert not _is_held(scheme)

    def test_malformed_channel_state_raises(self):
        scheme, payload = _reserved_refund()

        with pytest.raises(ValueError, match=ERR_REFUND_PAYLOAD):
            _refund_settled(scheme, payload, {"balance": "007"})

        assert not _is_held(scheme)
