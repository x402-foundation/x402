"""Facilitator-managed voucher-store lifecycle hooks for the batch-settlement EVM scheme.

The facilitator owns the authoritative voucher store and the admission lock. The server
passes requests through, echoes the facilitator-minted ``pendingId`` on ``/settle``, and keeps
``storage`` as a replica that is never read on the hot path.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from .....schemas.hooks import AbortResult, SkipHandlerResult
from ..constants import SCHEME_BATCH_SETTLEMENT
from ..errors import (
    ERR_CUMULATIVE_AMOUNT_BELOW_CLAIMED,
    ERR_CUMULATIVE_AMOUNT_MISMATCH,
    ERR_MISSING_CHANNEL,
    ERR_WITHDRAWAL_PENDING,
)
from ..storage import Channel
from ..types import ChannelConfig, is_batch_settlement_payload, is_refund_payload
from ..voucher_store import request_context_ttl_ms
from .settle import build_refund_settlement_fields
from .utils import read_channel_state_extra, read_extra_uint_string
from .verify import (
    abort_if_below_min_deposit,
    abort_if_channel_unbound,
    abort_if_unexpected_server_authored_settle_fields,
    skip_handler_for_refund,
    verification_state_unavailable,
    write_corrective_accept_extra,
)

if TYPE_CHECKING:
    from .....interfaces import SchemePaymentRequiredContext
    from .....schemas import PaymentRequirements
    from .....schemas.hooks import (
        SettleContext,
        SettleFailureContext,
        SettleResultContext,
        VerifiedPaymentCanceledContext,
        VerifyContext,
        VerifyFailureContext,
        VerifyResultContext,
    )
    from .scheme import BatchSettlementEvmScheme

_MAX_SAFE_INTEGER = 2**53 - 1

_CANCEL_REASONS = (
    "handler_failed",
    "handler_threw",
    "after_verify_aborted",
    "settlement_preflight_failed",
)


@dataclass
class _ManagedChannelState:
    charged_cumulative_amount: str
    balance: str
    total_claimed: str
    withdraw_requested_at: int
    refund_nonce: int
    network: str | None = None


def handle_managed_before_verify(
    scheme: BatchSettlementEvmScheme, ctx: VerifyContext
) -> AbortResult | None:
    """Pass-through verify: server-field, min-deposit, and channel-id binding checks only."""
    raw = ctx.payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return None

    server_field_abort = abort_if_unexpected_server_authored_settle_fields(raw)
    if server_field_abort is not None:
        return server_field_abort

    min_deposit_abort = abort_if_below_min_deposit(scheme, raw, ctx.requirements)
    if min_deposit_abort is not None:
        return min_deposit_abort

    return abort_if_channel_unbound(raw, str(ctx.requirements.network))


def _is_corrective_mismatch(reason: str | None) -> bool:
    """True when a verify rejection carries a resyncable cumulative baseline.

    The facilitator emits ``ERR_CUMULATIVE_AMOUNT_MISMATCH`` for managed voucher-store drift,
    while the shared client handshake also accepts ``ERR_CUMULATIVE_AMOUNT_BELOW_CLAIMED``.
    """
    return reason in (ERR_CUMULATIVE_AMOUNT_MISMATCH, ERR_CUMULATIVE_AMOUNT_BELOW_CLAIMED)


def handle_managed_after_verify(
    scheme: BatchSettlementEvmScheme, ctx: VerifyResultContext
) -> AbortResult | SkipHandlerResult | None:
    """Stash a channel view for refund enrichment / replica, or stash corrective extras."""
    payment_payload = ctx.payment_payload
    result = ctx.result
    raw = payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return None

    ttl_ms = request_context_ttl_ms(ctx.requirements.max_timeout_seconds)
    extra = result.extra or {}

    if not result.is_valid:
        if _is_corrective_mismatch(result.invalid_reason):
            channel_state = read_channel_state_extra(extra)
            voucher_value = extra.get("voucherState")
            voucher_state = voucher_value if isinstance(voucher_value, dict) else None
            if channel_state is not None or voucher_state is not None:
                scheme.merge_request_context(
                    payment_payload,
                    ttl_ms=ttl_ms,
                    corrective_channel_state=channel_state,
                    corrective_voucher_state=voucher_state,
                )
        return None

    pending_id = _read_pending_id(extra)
    if pending_id is None:
        return verification_state_unavailable()

    scheme.merge_request_context(
        payment_payload,
        ttl_ms=ttl_ms,
        channel_id=raw["voucher"]["channelId"],
        pending_id=pending_id,
        reservation_committed=True,
    )

    state = _parse_managed_channel_state(extra)
    if state is None:
        return verification_state_unavailable()
    if not is_refund_payload(raw) and state.withdraw_requested_at != 0:
        return AbortResult(
            reason=ERR_WITHDRAWAL_PENDING,
            message="Channel has a pending withdrawal",
        )

    scheme.merge_request_context(
        payment_payload,
        channel_snapshot=_to_channel_view(raw, state, str(ctx.requirements.network)),
    )

    if is_refund_payload(raw):
        return skip_handler_for_refund(raw["voucher"]["channelId"])
    return None


def handle_managed_enrich_payment_required_response(
    scheme: BatchSettlementEvmScheme, ctx: SchemePaymentRequiredContext
) -> list[PaymentRequirements] | None:
    """Copy facilitator-supplied corrective extras onto the matching 402 accept."""
    if not _is_corrective_mismatch(ctx.error) or ctx.payment_payload is None:
        return None

    request_context = scheme.take_request_context(ctx.payment_payload)
    channel_state = request_context.corrective_channel_state if request_context else None
    voucher_state = request_context.corrective_voucher_state if request_context else None
    if channel_state is None or voucher_state is None:
        return None

    accept_network = ctx.payment_payload.accepted.network
    for accept in ctx.requirements:
        if accept.scheme == SCHEME_BATCH_SETTLEMENT and accept.network == accept_network:
            write_corrective_accept_extra(accept, channel_state, voucher_state)
    return ctx.requirements


def handle_managed_before_settle(scheme: BatchSettlementEvmScheme, ctx: SettleContext) -> None:
    """Managed mode has no local settle short-circuit."""
    return None


def handle_managed_enrich_settlement_response(
    scheme: BatchSettlementEvmScheme, ctx: SettleResultContext
) -> None:
    """The facilitator authors managed settlement response fields."""
    return None


def handle_managed_verify_failure(
    scheme: BatchSettlementEvmScheme, ctx: VerifyFailureContext
) -> None:
    """Managed mode has no local admission lock to release."""
    return None


def handle_managed_verified_payment_canceled(
    scheme: BatchSettlementEvmScheme, ctx: VerifiedPaymentCanceledContext
) -> None:
    """Managed cancel cleanup runs through ``settle_on_cancel``."""
    return None


def handle_managed_settle_failure(
    scheme: BatchSettlementEvmScheme, ctx: SettleFailureContext
) -> None:
    """Drop the stashed request context; the facilitator owns the admission lock."""
    scheme.take_request_context(ctx.payment_payload)


def handle_managed_settle_on_cancel(
    scheme: BatchSettlementEvmScheme, ctx: VerifiedPaymentCanceledContext
) -> PaymentRequirements | None:
    """Settle a cancel so the facilitator can drop the admission lock.

    Enrichment stamps ``cancel: True``; the facilitator must not charge, deposit, or refund.
    """
    if ctx.reason not in _CANCEL_REASONS:
        return None
    if not is_batch_settlement_payload(ctx.payment_payload.payload):
        return None

    request_context = scheme.read_request_context(ctx.payment_payload)
    if request_context is None or not request_context.pending_id:
        verified_pending_id = _read_pending_id(
            ctx.verify_result.extra if ctx.verify_result is not None else None
        )
        if verified_pending_id is None:
            scheme.take_request_context(ctx.payment_payload)
            return None
        scheme.merge_request_context(
            ctx.payment_payload,
            ttl_ms=request_context_ttl_ms(ctx.requirements.max_timeout_seconds),
            pending_id=verified_pending_id,
        )

    return ctx.requirements.model_copy(update={"amount": "0"})


def handle_managed_enrich_settlement_payload(
    scheme: BatchSettlementEvmScheme, ctx: SettleContext
) -> dict[str, Any] | None:
    """Echo verify ``pendingId`` onto ``/settle`` and complete a managed refund.

    Cancel stamps ``cancel: True`` so the facilitator only releases the lock. Never sets
    ``claimAuthorizerSignature``.
    """
    payment_payload = ctx.payment_payload
    raw = payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return None

    request_context = scheme.read_request_context(payment_payload)
    pending_id = request_context.pending_id if request_context else None
    pending_fields: dict[str, Any] = {"pendingId": pending_id} if pending_id else {}

    if ctx.phase == "cancel":
        return {**pending_fields, "cancel": True}

    if is_refund_payload(raw):
        snapshot = request_context.channel_snapshot if request_context else None
        if snapshot is None:
            raise ValueError(ERR_MISSING_CHANNEL)
        return {
            **build_refund_settlement_fields(
                channel=snapshot,
                raw=raw,
                channel_id=raw["voucher"]["channelId"],
                network=str(ctx.requirements.network),
                refund_signer=scheme.get_refund_authorizer_signer(),
                include_claim_authorizer_signature=False,
            ),
            **pending_fields,
        }

    return pending_fields or None


def handle_managed_after_settle(scheme: BatchSettlementEvmScheme, ctx: SettleResultContext) -> None:
    """Replica upsert after a successful managed settle, then drop the request context.

    Every managed settle is terminal, so the context is released on all paths.
    """
    try:
        _upsert_replica_after_settle(scheme, ctx)
    finally:
        scheme.take_request_context(ctx.payment_payload)


def _upsert_replica_after_settle(
    scheme: BatchSettlementEvmScheme, ctx: SettleResultContext
) -> None:
    """Cancel settles leave the replica watermark unchanged, so they are a no-op."""
    if not ctx.result.success or ctx.phase == "cancel":
        return
    raw = ctx.payment_payload.payload
    if not is_batch_settlement_payload(raw):
        return

    storage = scheme.get_storage()
    channel_id = raw["voucher"]["channelId"]
    is_refund = is_refund_payload(raw)
    replica_state = _managed_replica_state(scheme, ctx, is_refund)
    if replica_state is None:
        return

    state = _to_channel_view(raw, replica_state, str(ctx.requirements.network))
    if is_refund and int(state.balance) <= int(state.charged_cumulative_amount):
        storage.update_channel(channel_id, lambda current: None if current else current)
        return

    def upsert(current: Channel | None) -> Channel | None:
        if current is not None and not is_refund:
            try:
                if int(state.charged_cumulative_amount) < int(current.charged_cumulative_amount):
                    return current
            except ValueError:
                # Non-numeric watermarks fall through to the normal upsert below.
                pass
        updated = state.copy()
        updated.network = state.network or (current.network if current else None)
        return updated

    storage.update_channel(channel_id, upsert)


def _managed_replica_state(
    scheme: BatchSettlementEvmScheme, ctx: SettleResultContext, is_refund: bool
) -> _ManagedChannelState | Channel | None:
    settled = _parse_managed_channel_state(read_channel_state_extra(ctx.result.extra))
    if settled is not None or is_refund:
        return settled
    request_context = scheme.read_request_context(ctx.payment_payload)
    return request_context.channel_snapshot if request_context else None


def _to_channel_view(
    raw: dict[str, Any],
    state: _ManagedChannelState | Channel,
    network: str,
) -> Channel:
    voucher = raw["voucher"]
    return Channel(
        channel_id=voucher["channelId"],
        channel_config=ChannelConfig.from_dict(raw["channelConfig"]),
        network=network or state.network,
        charged_cumulative_amount=state.charged_cumulative_amount,
        signed_max_claimable=str(voucher["maxClaimableAmount"]),
        signature=voucher.get("signature", "0x"),
        balance=state.balance,
        total_claimed=state.total_claimed,
        withdraw_requested_at=state.withdraw_requested_at,
        refund_nonce=state.refund_nonce,
        last_request_timestamp=int(time.time() * 1000),
    )


def _parse_managed_channel_state(
    extra: dict[str, Any] | None,
) -> _ManagedChannelState | None:
    """Strictly parse facilitator channel state; ``None`` when a field is missing or malformed."""
    charged = read_extra_uint_string(extra, "chargedCumulativeAmount")
    balance = read_extra_uint_string(extra, "balance")
    total_claimed = read_extra_uint_string(extra, "totalClaimed")
    withdraw_requested_at = read_extra_uint_string(extra, "withdrawRequestedAt")
    refund_nonce = read_extra_uint_string(extra, "refundNonce")
    if (
        charged is None
        or balance is None
        or total_claimed is None
        or withdraw_requested_at is None
        or refund_nonce is None
    ):
        return None
    withdraw_requested_at_int = int(withdraw_requested_at)
    refund_nonce_int = int(refund_nonce)
    if withdraw_requested_at_int > _MAX_SAFE_INTEGER or refund_nonce_int > _MAX_SAFE_INTEGER:
        return None
    return _ManagedChannelState(
        charged_cumulative_amount=charged,
        balance=balance,
        total_claimed=total_claimed,
        withdraw_requested_at=withdraw_requested_at_int,
        refund_nonce=refund_nonce_int,
    )


def _read_pending_id(extra: dict[str, Any] | None) -> str | None:
    value = (extra or {}).get("pendingId")
    return value if isinstance(value, str) and value else None


__all__ = [
    "handle_managed_after_settle",
    "handle_managed_after_verify",
    "handle_managed_before_settle",
    "handle_managed_before_verify",
    "handle_managed_enrich_payment_required_response",
    "handle_managed_enrich_settlement_payload",
    "handle_managed_enrich_settlement_response",
    "handle_managed_settle_failure",
    "handle_managed_settle_on_cancel",
    "handle_managed_verified_payment_canceled",
    "handle_managed_verify_failure",
]
