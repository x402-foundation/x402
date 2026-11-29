"""Server-side verify lifecycle hooks for the batch-settlement EVM scheme."""

from __future__ import annotations

import logging
import re
import time
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from .....schemas import VerifyResponse
from .....schemas.hooks import (
    AbortResult,
    SkipHandlerDirective,
    SkipHandlerResult,
    SkipVerifyResult,
)
from ...utils import create_nonce, get_evm_chain_id
from ..constants import SCHEME_BATCH_SETTLEMENT
from ..errors import (
    ERR_CHANNEL_BUSY,
    ERR_CHANNEL_ID_MISMATCH,
    ERR_CUMULATIVE_AMOUNT_BELOW_CLAIMED,
    ERR_CUMULATIVE_AMOUNT_MISMATCH,
    ERR_CUMULATIVE_EXCEEDS_BALANCE,
    ERR_DEPOSIT_BELOW_MIN_DEPOSIT,
    ERR_INVALID_VOUCHER_SIGNATURE,
    ERR_UNEXPECTED_CANCEL,
    ERR_UNEXPECTED_PENDING_ID,
    ERR_VERIFICATION_STATE_UNAVAILABLE,
    ERR_WITHDRAWAL_PENDING,
)
from ..facilitator.utils import validate_channel_config, verify_batch_settlement_voucher_typed_data
from ..storage import Channel, raise_withdraw_requested_at, rethrow_lock_implementation_error
from ..types import (
    ChannelConfig,
    is_batch_settlement_payload,
    is_deposit_payload,
    is_refund_payload,
    is_voucher_payload,
)
from ..utils import channel_id_binding_error, is_onchain_state_fresh, normalize_channel_id
from ..voucher_store import pending_ttl_ms, request_context_ttl_ms
from .utils import read_extra_number, read_extra_string, read_extra_uint_string

if TYPE_CHECKING:
    from .....interfaces import SchemePaymentRequiredContext
    from .....schemas import PaymentPayload, PaymentRequirements
    from .....schemas.hooks import (
        VerifiedPaymentCanceledContext,
        VerifyContext,
        VerifyFailureContext,
        VerifyResultContext,
    )
    from .scheme import BatchSettlementEvmScheme

logger = logging.getLogger(__name__)

_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
_UINT_RE = re.compile(r"[0-9]+")

_CANCEL_REASONS = (
    "handler_threw",
    "handler_failed",
    "after_verify_aborted",
    "settlement_preflight_failed",
)


def _now_ms() -> int:
    return int(time.time() * 1000)


def verification_state_unavailable() -> AbortResult:
    """Fail-closed abort when local verification state cannot be established."""
    return AbortResult(
        reason=ERR_VERIFICATION_STATE_UNAVAILABLE,
        message="Unable to establish channel verification state",
    )


def abort_if_unexpected_server_authored_settle_fields(raw: dict[str, Any]) -> AbortResult | None:
    """Reject client-supplied server-authored settle fields (``pendingId`` / ``cancel``)."""
    if raw.get("pendingId") is not None:
        return AbortResult(
            reason=ERR_UNEXPECTED_PENDING_ID,
            message="pendingId is server-authored and must not be supplied by the client",
        )
    if raw.get("cancel") is not None:
        return AbortResult(
            reason=ERR_UNEXPECTED_CANCEL,
            message="cancel is server-authored and must not be supplied by the client",
        )
    return None


def abort_if_channel_unbound(raw: dict[str, Any], network: str) -> AbortResult | None:
    """Reject payloads whose channel id does not match their config."""
    try:
        config = ChannelConfig.from_dict(raw["channelConfig"])
        bind_err = channel_id_binding_error(config, str(raw["voucher"]["channelId"]), network)
    except (KeyError, TypeError, ValueError):
        return verification_state_unavailable()
    if not bind_err:
        return None
    return AbortResult(reason=bind_err, message="Channel id does not match channel config")


def abort_if_below_min_deposit(
    scheme: BatchSettlementEvmScheme,
    raw: dict[str, Any],
    requirements: PaymentRequirements,
) -> AbortResult | None:
    """Reject deposits below the configured minimum."""
    if not scheme.get_enforce_min_deposit() or not is_deposit_payload(raw):
        return None
    min_deposit = int(scheme.resolve_min_deposit_hint(requirements))
    if int(raw["deposit"]["amount"]) < min_deposit:
        return AbortResult(
            reason=ERR_DEPOSIT_BELOW_MIN_DEPOSIT,
            message="Deposit amount is below the server minimum",
        )
    return None


def skip_handler_for_refund(channel_id: str) -> SkipHandlerResult:
    """Resource-server response for an accepted refund."""
    return SkipHandlerResult(
        response=SkipHandlerDirective(
            content_type="application/json",
            body={"message": "Refund acknowledged", "channelId": channel_id},
        )
    )


def write_corrective_accept_extra(
    accept: PaymentRequirements,
    channel_state: dict[str, Any],
    voucher_state: dict[str, Any],
) -> None:
    """Write corrective channel and voucher state to a payment requirement."""
    accept.extra = {
        **(accept.extra or {}),
        "channelState": channel_state,
        "voucherState": voucher_state,
    }


def _verify_local_voucher_signature(raw: dict[str, Any], network: str) -> bool:
    cfg = raw["channelConfig"]
    voucher = raw["voucher"]
    try:
        chain_id = get_evm_chain_id(network)
    except Exception:
        return False
    # ECDSA path only (non-zero payer_authorizer), so no signer is needed.
    return verify_batch_settlement_voucher_typed_data(
        signer=None,  # type: ignore[arg-type]
        channel_id=str(voucher["channelId"]),
        max_claimable_amount=str(voucher["maxClaimableAmount"]),
        payer_authorizer=str(cfg["payerAuthorizer"]),
        payer=str(cfg["payer"]),
        signature=str(voucher.get("signature", "0x")),
        chain_id=chain_id,
    )


def _is_zero_address(value: object) -> bool:
    return not isinstance(value, str) or int(value, 16) == 0


def evaluate_voucher_against_cached_state(
    raw: dict[str, Any],
    requirements: PaymentRequirements,
    channel: Channel | None,
    now_ms: int,
    ttl_ms: int,
) -> VerifyResponse | None:
    """Verify a voucher against fresh cached onchain state, or ``None`` to defer."""
    if channel is None or not is_onchain_state_fresh(
        channel.onchain_synced_at, channel.withdraw_requested_at, ttl_ms, now_ms
    ):
        return None

    cfg = raw["channelConfig"]
    if _is_zero_address(cfg.get("payerAuthorizer")):
        return None

    payer = str(cfg.get("payer", ""))
    voucher = raw["voucher"]
    channel_id = str(voucher["channelId"])
    err = validate_channel_config(ChannelConfig.from_dict(cfg), channel_id, requirements)
    if err:
        return VerifyResponse(is_valid=False, payer=payer, invalid_reason=err)

    if channel_id.lower() != channel.channel_id.lower():
        return VerifyResponse(is_valid=False, payer=payer, invalid_reason=ERR_CHANNEL_ID_MISMATCH)

    max_claimable = int(voucher["maxClaimableAmount"])
    if max_claimable > int(channel.balance):
        return VerifyResponse(
            is_valid=False, payer=payer, invalid_reason=ERR_CUMULATIVE_EXCEEDS_BALANCE
        )
    if max_claimable <= int(channel.total_claimed):
        return VerifyResponse(
            is_valid=False, payer=payer, invalid_reason=ERR_CUMULATIVE_AMOUNT_BELOW_CLAIMED
        )

    return VerifyResponse(
        is_valid=True,
        payer=payer,
        extra={
            "channelId": channel_id,
            "balance": channel.balance,
            "totalClaimed": channel.total_claimed,
            "withdrawRequestedAt": channel.withdraw_requested_at,
            "refundNonce": str(channel.refund_nonce),
        },
    )


def handle_before_verify(
    scheme: BatchSettlementEvmScheme, ctx: VerifyContext
) -> AbortResult | SkipVerifyResult | None:
    """Cheap rejects, then admission lock + one ``storage.get`` + local verify.

    Cheap rejects (binding, config, amounts, EOA ECDSA) run with no lock. Then this hook
    acquires an admission lock and re-checks the cumulative base under that reservation.
    Local voucher verify may skip the facilitator; otherwise the lock is held across
    facilitator ``/verify``. Without a local record, ``handle_after_verify`` checks the
    voucher against the onchain ``totalClaimed`` baseline.
    """
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    raw = payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return None

    server_field_abort = abort_if_unexpected_server_authored_settle_fields(raw)
    if server_field_abort is not None:
        return server_field_abort

    bind_abort = abort_if_channel_unbound(raw, str(requirements.network))
    if bind_abort is not None:
        return bind_abort

    voucher = raw["voucher"]
    if (
        not _UINT_RE.fullmatch(str(voucher.get("maxClaimableAmount", "")))
        or not _UINT_RE.fullmatch(str(requirements.amount))
        or (
            is_deposit_payload(raw)
            and not _UINT_RE.fullmatch(str(raw["deposit"].get("amount", "")))
        )
    ):
        return verification_state_unavailable()

    min_deposit_abort = abort_if_below_min_deposit(scheme, raw, requirements)
    if min_deposit_abort is not None:
        return min_deposit_abort

    config_err = validate_channel_config(
        ChannelConfig.from_dict(raw["channelConfig"]), str(voucher["channelId"]), requirements
    )
    if config_err:
        return AbortResult(
            reason=config_err,
            message="Channel config does not match payment requirements",
        )

    if is_voucher_payload(raw) and not _is_zero_address(
        raw["channelConfig"].get("payerAuthorizer")
    ):
        if not _verify_local_voucher_signature(raw, str(requirements.network)):
            return AbortResult(
                reason=ERR_INVALID_VOUCHER_SIGNATURE,
                message="Voucher signature is invalid",
            )

    channel_id = normalize_channel_id(str(voucher["channelId"]))
    now = _now_ms()
    pending_id = create_nonce()
    scheme.merge_request_context(
        payment_payload,
        ttl_ms=request_context_ttl_ms(requirements.max_timeout_seconds),
        channel_id=channel_id,
        pending_id=pending_id,
    )

    # Any exception after the pendingId exists must abort here rather than reach
    # facilitator verification.
    try:
        return _reserve_and_verify_locally(scheme, ctx, raw, channel_id, pending_id, now)
    except Exception as err:
        logger.warning("[batched] before_verify: admission failed: %s", err)
        return _fail_verification_closed(scheme, payment_payload)


def _reserve_and_verify_locally(
    scheme: BatchSettlementEvmScheme,
    ctx: VerifyContext,
    raw: dict[str, Any],
    channel_id: str,
    pending_id: str,
    now: int,
) -> AbortResult | SkipVerifyResult | None:
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    is_refund = is_refund_payload(raw)

    try:
        locks = scheme.get_lock_storage()
        if locks is not None:
            if not locks.acquire(
                channel_id, pending_id, pending_ttl_ms(requirements.max_timeout_seconds)
            ):
                scheme.take_request_context(payment_payload)
                return AbortResult(
                    reason=ERR_CHANNEL_BUSY,
                    message="Channel is already processing a request",
                )
            scheme.merge_request_context(payment_payload, reservation_committed=True)
    except Exception as err:
        rethrow_lock_implementation_error(err)
        # Lock-store I/O: continue without a reservation; settle CAS serializes.

    try:
        channel_snapshot = scheme.get_storage().get(channel_id)
    except Exception:
        scheme.clear_pending_request(payment_payload)
        return verification_state_unavailable()

    if channel_snapshot is not None:
        if requirements.network:
            channel_snapshot = replace(channel_snapshot, network=requirements.network)
        charged = int(channel_snapshot.charged_cumulative_amount)
        expected = charged if is_refund else charged + int(requirements.amount)
        if int(raw["voucher"]["maxClaimableAmount"]) != expected:
            scheme.remember_channel_snapshot(payment_payload, channel_snapshot)
            scheme.release_pending_request(payment_payload)
            return AbortResult(
                reason=ERR_CUMULATIVE_AMOUNT_MISMATCH,
                message="Client voucher base does not match server state",
            )

    scheme.merge_request_context(
        payment_payload, channel_snapshot=channel_snapshot, verify_started_at=now
    )

    if is_voucher_payload(raw):
        try:
            local_result = evaluate_voucher_against_cached_state(
                raw, requirements, channel_snapshot, now, scheme.get_onchain_state_ttl_ms()
            )
        except Exception:
            scheme.clear_pending_request(payment_payload)
            return verification_state_unavailable()
        if local_result is not None:
            if not local_result.is_valid:
                scheme.clear_pending_request(payment_payload)
                return SkipVerifyResult(result=local_result)
            scheme.merge_request_context(payment_payload, local_verify=True)
            return SkipVerifyResult(result=local_result)

    return None


def _fail_verification_closed(
    scheme: BatchSettlementEvmScheme, payment_payload: PaymentPayload
) -> AbortResult:
    """Drop the request context, then release the lock best-effort (the TTL bounds a failure)."""
    context = scheme.take_request_context(payment_payload)
    locks = scheme.get_lock_storage()
    if (
        locks is not None
        and context is not None
        and context.reservation_committed
        and context.channel_id
        and context.pending_id
    ):
        try:
            locks.release(context.channel_id, context.pending_id)
        except Exception:
            pass
    return verification_state_unavailable()


def handle_after_verify(
    scheme: BatchSettlementEvmScheme, ctx: VerifyResultContext
) -> AbortResult | SkipHandlerResult | None:
    """Stash facilitator extras on the request snapshot.

    Admission is reserved in ``handle_before_verify``; this hook does not acquire or read
    storage. Refund payloads return a skip-handler directive so the resource server settles
    inline.
    """
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    result = ctx.result
    if not result.is_valid:
        if result.invalid_reason == ERR_WITHDRAWAL_PENDING:
            mirror_withdraw_requested_at(
                scheme,
                payment_payload,
                read_extra_number(result.extra, "withdrawRequestedAt", 0),
            )
        # A structured facilitator rejection does not run on_verify_failure, so release the
        # before_verify admission lock here.
        scheme.clear_pending_request(payment_payload)
        return None
    if not result.payer:
        return None

    raw = payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return None

    voucher = raw["voucher"]
    channel_id = normalize_channel_id(str(voucher["channelId"]))
    signed_max_claimable = str(voucher["maxClaimableAmount"])
    signature = voucher.get("signature", "0x")
    channel_config = ChannelConfig.from_dict(raw["channelConfig"])
    is_refund_voucher = is_refund_payload(raw)

    request_context = scheme.read_request_context(payment_payload)
    if request_context is None or not request_context.pending_id:
        return verification_state_unavailable()
    local_verify = request_context.local_verify
    now = _now_ms()

    extra = result.extra or {}
    balance = read_extra_string(extra, "balance", "0")
    total_claimed = read_extra_uint_string(extra, "totalClaimed")
    withdraw_requested_at = read_extra_number(extra, "withdrawRequestedAt", 0)
    refund_nonce = read_extra_number(extra, "refundNonce", 0)
    if total_claimed is None:
        return verification_state_unavailable()
    if not is_refund_voucher and withdraw_requested_at != 0:
        mirror_withdraw_requested_at(scheme, payment_payload, withdraw_requested_at)
        scheme.clear_pending_request(payment_payload)
        return AbortResult(
            reason=ERR_WITHDRAWAL_PENDING,
            message="Channel has a pending withdrawal",
        )

    prior = request_context.channel_snapshot
    base = prior.charged_cumulative_amount if prior is not None else total_claimed
    expected = int(base) if is_refund_voucher else int(base) + int(requirements.amount)
    if int(signed_max_claimable) != expected:
        scheme.remember_channel_snapshot(
            payment_payload,
            prior
            or Channel(
                channel_id=channel_id,
                channel_config=channel_config,
                network=requirements.network or None,
                charged_cumulative_amount=base,
                signed_max_claimable=signed_max_claimable,
                signature=signature,
                balance=balance,
                total_claimed=total_claimed,
                withdraw_requested_at=withdraw_requested_at,
                refund_nonce=refund_nonce,
                last_request_timestamp=now,
            ),
        )
        scheme.release_pending_request(payment_payload)
        return AbortResult(
            reason=ERR_CUMULATIVE_AMOUNT_MISMATCH,
            message="Client voucher base does not match server state",
        )

    if local_verify:
        onchain_synced_at = prior.onchain_synced_at if prior else None
    else:
        # Stamp the snapshot with when /verify started reading, so a refund or resync that
        # landed after that read is recognised as newer at commit time.
        started_at = request_context.verify_started_at
        onchain_synced_at = started_at if started_at is not None else now

    channel_snapshot = Channel(
        channel_id=channel_id,
        channel_config=channel_config,
        network=requirements.network or (prior.network if prior else None),
        charged_cumulative_amount=base,
        signed_max_claimable=signed_max_claimable,
        signature=signature,
        balance=balance,
        total_claimed=total_claimed,
        withdraw_requested_at=withdraw_requested_at,
        refund_nonce=refund_nonce,
        onchain_synced_at=onchain_synced_at,
        last_request_timestamp=now,
    )
    scheme.merge_request_context(payment_payload, channel_snapshot=channel_snapshot)

    if is_refund_voucher:
        return skip_handler_for_refund(channel_id)
    return None


def mirror_withdraw_requested_at(
    scheme: BatchSettlementEvmScheme,
    payment_payload: PaymentPayload,
    at: int,
    hook: str = "AfterVerify",
) -> None:
    """Record a rejected pending withdrawal on the stored row, so cached fast paths stop trusting it."""
    request_context = scheme.read_request_context(payment_payload)
    channel_id = request_context.channel_id if request_context else None
    if not channel_id:
        return
    try:
        raise_withdraw_requested_at(scheme.get_storage(), channel_id, at)
    except Exception as err:
        logger.warning(
            "[batched] %s: mirror pending withdrawal for channel %s failed: %s",
            hook,
            channel_id,
            err,
        )


def handle_verify_failure(scheme: BatchSettlementEvmScheme, ctx: VerifyFailureContext) -> None:
    """Release this request's reservation after verification fails."""
    scheme.clear_pending_request(ctx.payment_payload)


def handle_verified_payment_canceled(
    scheme: BatchSettlementEvmScheme,
    ctx: VerifiedPaymentCanceledContext,
) -> None:
    """Release this request's reservation when handler work is canceled."""
    if ctx.reason not in _CANCEL_REASONS:
        return
    scheme.clear_pending_request(ctx.payment_payload)


def handle_enrich_payment_required_response(
    scheme: BatchSettlementEvmScheme,
    ctx: SchemePaymentRequiredContext,
) -> list[PaymentRequirements] | None:
    """Embed channel snapshot in corrective 402 responses for cumulative mismatches."""
    if ctx.error != ERR_CUMULATIVE_AMOUNT_MISMATCH:
        return None

    payment_payload = ctx.payment_payload
    if payment_payload is None:
        return None

    raw = payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return None

    claimed_channel_id = str(raw["voucher"]["channelId"])
    try:
        channel_config = ChannelConfig.from_dict(raw["channelConfig"])
    except Exception:
        return None
    if channel_id_binding_error(
        channel_config, claimed_channel_id, payment_payload.accepted.network
    ):
        return None

    channel = scheme.take_channel_snapshot(payment_payload)
    if channel is None:
        try:
            channel = scheme.get_storage().get(claimed_channel_id)
        except ValueError:
            return None
    if channel is None:
        return None

    accept_network = payment_payload.accepted.network
    req = next(
        (
            r
            for r in ctx.requirements
            if r.scheme == SCHEME_BATCH_SETTLEMENT and r.network == accept_network
        ),
        None,
    )
    if req is None:
        return None

    write_corrective_accept_extra(
        req,
        {
            "channelId": channel.channel_id,
            "balance": channel.balance,
            "totalClaimed": channel.total_claimed,
            "withdrawRequestedAt": channel.withdraw_requested_at,
            "refundNonce": str(channel.refund_nonce),
            "chargedCumulativeAmount": channel.charged_cumulative_amount,
        },
        {
            "signedMaxClaimable": channel.signed_max_claimable,
            "signature": channel.signature,
        },
    )
    return ctx.requirements


__all__ = [
    "abort_if_below_min_deposit",
    "abort_if_channel_unbound",
    "abort_if_unexpected_server_authored_settle_fields",
    "evaluate_voucher_against_cached_state",
    "handle_after_verify",
    "handle_before_verify",
    "handle_enrich_payment_required_response",
    "handle_verified_payment_canceled",
    "handle_verify_failure",
    "mirror_withdraw_requested_at",
    "skip_handler_for_refund",
    "verification_state_unavailable",
    "write_corrective_accept_extra",
]
