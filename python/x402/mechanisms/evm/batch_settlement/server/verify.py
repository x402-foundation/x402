"""Server-side verify lifecycle hooks for the batch-settlement EVM scheme."""

from __future__ import annotations

import logging
import time
from dataclasses import replace
from typing import TYPE_CHECKING

from .....schemas import VerifyResponse
from ...utils import create_nonce, get_evm_chain_id
from ..constants import SCHEME_BATCH_SETTLEMENT
from ..errors import (
    ERR_CHANNEL_BUSY,
    ERR_CUMULATIVE_AMOUNT_BELOW_CLAIMED,
    ERR_CUMULATIVE_AMOUNT_MISMATCH,
    ERR_CUMULATIVE_EXCEEDS_BALANCE,
    ERR_DEPOSIT_BELOW_MIN_DEPOSIT,
    ERR_INVALID_VOUCHER_SIGNATURE,
    ERR_VERIFICATION_STATE_UNAVAILABLE,
    ERR_WITHDRAWAL_PENDING,
)
from ..facilitator.utils import validate_channel_config, verify_batch_settlement_voucher_typed_data
from ..types import (
    is_deposit_payload,
    is_refund_payload,
    is_voucher_payload,
)
from ..utils import channel_id_binding_error, normalize_channel_id
from .storage import Channel, PendingRequest, raise_withdraw_requested_at
from .utils import read_extra_number, read_extra_string

if TYPE_CHECKING:
    from .....interfaces import SchemePaymentRequiredContext
    from .....schemas import PaymentPayload, PaymentRequirements
    from .....schemas.hooks import (
        AbortResult,
        SkipHandlerResult,
        VerifiedPaymentCanceledContext,
        VerifyContext,
        VerifyFailureContext,
        VerifyResultContext,
    )
    from .scheme import BatchSettlementEvmScheme

_logger = logging.getLogger(__name__)

# Framework cleanup hooks clear pending reservations for normal failures.
# This bounded TTL releases channels when cleanup cannot run or complete.
_MIN_PENDING_TTL_MS = 5_000
_MAX_PENDING_TTL_MS = 10 * 60 * 1000

# Largest integer a JSON number can carry losslessly (2^53 - 1); bounds the numeric fallback when
# reading facilitator-reported uint values so every SDK applies the same rule.
_MAX_SAFE_INTEGER = 2**53 - 1


def _now_ms() -> int:
    return int(time.time() * 1000)


def _pending_expires_at(max_timeout_seconds: int | None, now_ms: int) -> int:
    requested_ms = max(0, max_timeout_seconds or 0) * 1000
    ttl_ms = min(_MAX_PENDING_TTL_MS, max(_MIN_PENDING_TTL_MS, requested_ms))
    return now_ms + ttl_ms


def _is_pending_live(pending: PendingRequest | None, now_ms: int) -> bool:
    return pending is not None and pending.expires_at > now_ms


def _verification_state_unavailable() -> AbortResult:
    from .....schemas.hooks import AbortResult

    return AbortResult(
        reason=ERR_VERIFICATION_STATE_UNAVAILABLE,
        message="Unable to establish channel verification state",
    )


def _read_required_uint_extra(extra: dict, key: str) -> str | None:
    """Strictly read a non-negative integer (as a decimal string) from facilitator ``extra``.

    Canonical rule shared across SDKs: a plain decimal string with no leading zeros (``"0"`` is
    the only string starting with ``0``), or a JSON number that is a non-negative safe integer.
    """
    value = extra.get(key)
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return str(value) if 0 <= value <= _MAX_SAFE_INTEGER else None
    if (
        isinstance(value, str)
        and value.isascii()
        and value.isdigit()
        and (value == "0" or not value.startswith("0"))
    ):
        return value
    return None


def _build_provisional_channel(
    raw: dict,
    charged_cumulative_amount: str,
    network: str,
    balance: str = "0",
    total_claimed: str = "0",
    withdraw_requested_at: int = 0,
    refund_nonce: int = 0,
) -> Channel:
    from ..types import ChannelConfig

    voucher = raw["voucher"]
    return Channel(
        channel_id=voucher["channelId"],
        channel_config=ChannelConfig.from_dict(raw["channelConfig"]),
        network=network or None,
        charged_cumulative_amount=charged_cumulative_amount,
        signed_max_claimable=str(voucher["maxClaimableAmount"]),
        signature=voucher.get("signature", "0x"),
        balance=balance,
        total_claimed=total_claimed,
        withdraw_requested_at=withdraw_requested_at,
        refund_nonce=refund_nonce,
        last_request_timestamp=_now_ms(),
    )


def _is_onchain_state_fresh(channel: Channel, ttl_ms: int, now_ms: int) -> bool:
    # A pending withdrawal is never fresh: finalizeWithdraw can lower the balance once
    # withdrawDelay elapses, which may be before the ttl does.
    if ttl_ms <= 0 or channel.withdraw_requested_at != 0:
        return False
    return channel.onchain_synced_at is not None and now_ms - channel.onchain_synced_at <= ttl_ms


def _verify_local_voucher_signature(raw: dict, network: str) -> bool:
    cfg = raw["channelConfig"]
    voucher = raw["voucher"]
    try:
        chain_id = get_evm_chain_id(network)
    except Exception:
        return False
    return verify_batch_settlement_voucher_typed_data(
        signer=None,  # type: ignore[arg-type] — ECDSA path only (non-zero payer_authorizer)
        channel_id=str(voucher["channelId"]),
        max_claimable_amount=str(voucher["maxClaimableAmount"]),
        payer_authorizer=str(cfg["payerAuthorizer"]),
        payer=str(cfg["payer"]),
        signature=str(voucher.get("signature", "0x")),
        chain_id=chain_id,
    )


def _verify_voucher_locally(
    scheme: BatchSettlementEvmScheme,
    raw: dict,
    requirements: PaymentRequirements,
    channel: Channel | None,
    now_ms: int,
) -> VerifyResponse | None:
    if channel is None or not _is_onchain_state_fresh(
        channel, scheme.get_onchain_state_ttl_ms(), now_ms
    ):
        return None

    cfg = raw["channelConfig"]
    payer = str(cfg.get("payer", ""))
    payer_authorizer = str(cfg.get("payerAuthorizer", ""))
    if not payer_authorizer or int(payer_authorizer, 16) == 0:
        return None

    from ..types import ChannelConfig

    config = ChannelConfig.from_dict(cfg)
    voucher = raw["voucher"]
    channel_id = str(voucher["channelId"])

    err = validate_channel_config(config, channel_id, requirements)
    if err:
        return VerifyResponse(is_valid=False, payer=payer, invalid_reason=err)

    if not _verify_local_voucher_signature(raw, str(requirements.network)):
        return VerifyResponse(
            is_valid=False, payer=payer, invalid_reason=ERR_INVALID_VOUCHER_SIGNATURE
        )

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
            "refundNonce": channel.refund_nonce,
        },
    )


def handle_before_verify(scheme: BatchSettlementEvmScheme, ctx: VerifyContext):
    """Bind channelId and read a snapshot. Performs no storage mutation."""
    from .....schemas.hooks import AbortResult, SkipVerifyResult
    from ..types import ChannelConfig
    from .scheme import BatchSettlementRequestContext

    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    raw = payment_payload.payload

    is_paid_payload = is_voucher_payload(raw) or is_deposit_payload(raw)
    is_zero_charge_payload = is_refund_payload(raw)
    if not is_paid_payload and not is_zero_charge_payload:
        return None

    if scheme.get_enforce_min_deposit() and is_deposit_payload(raw):
        min_deposit = int(scheme.resolve_min_deposit_hint(requirements))
        if int(raw["deposit"]["amount"]) < min_deposit:
            return AbortResult(
                reason=ERR_DEPOSIT_BELOW_MIN_DEPOSIT,
                message="Deposit amount is below the server minimum",
            )

    try:
        voucher = raw["voucher"]
        claimed_channel_id = str(voucher["channelId"])
        channel_config = ChannelConfig.from_dict(raw["channelConfig"])

        bind_err = channel_id_binding_error(
            channel_config, claimed_channel_id, requirements.network
        )
        if bind_err:
            return AbortResult(
                reason=bind_err,
                message="Channel id does not match channel config",
            )

        channel_id = normalize_channel_id(claimed_channel_id)
        now = _now_ms()
        pending_id = create_nonce()

        channel_snapshot = scheme.get_storage().get(channel_id)
        if channel_snapshot is not None and requirements.network:
            channel_snapshot = replace(channel_snapshot, network=requirements.network)

        # Without a local record the baseline is the facilitator-verified onchain totalClaimed,
        # which is only known after verify; the cumulative check then runs in handle_after_verify.
        if channel_snapshot is not None:
            charged_cumulative_amount = channel_snapshot.charged_cumulative_amount
            if is_zero_charge_payload:
                expected = int(charged_cumulative_amount)
            else:
                expected = int(charged_cumulative_amount) + int(requirements.amount)

            if int(voucher["maxClaimableAmount"]) != expected:
                scheme.remember_channel_snapshot(payment_payload, channel_snapshot)
                return AbortResult(
                    reason=ERR_CUMULATIVE_AMOUNT_MISMATCH,
                    message="Client voucher base does not match server state",
                )

        local_result = (
            _verify_voucher_locally(scheme, raw, requirements, channel_snapshot, now)
            if is_voucher_payload(raw)
            else None
        )
        scheme.merge_request_context(
            payment_payload,
            BatchSettlementRequestContext(
                channel_id=channel_id,
                pending_id=pending_id,
                channel_snapshot=channel_snapshot,
                local_verify=local_result is not None,
                verify_started_at=now,
            ),
        )
        if local_result is not None:
            return SkipVerifyResult(result=local_result)
    except Exception:
        return _verification_state_unavailable()

    return None


def handle_after_verify(
    scheme: BatchSettlementEvmScheme, ctx: VerifyResultContext
) -> AbortResult | SkipHandlerResult | None:
    """Atomically reserve + persist after successful verify; abort on busy/stale."""
    from .....schemas.hooks import AbortResult, SkipHandlerDirective, SkipHandlerResult
    from ..types import ChannelConfig
    from .scheme import BatchSettlementRequestContext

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
        scheme.clear_pending_request(payment_payload)
        return None
    if not result.payer:
        return None

    raw = payment_payload.payload
    if not (is_deposit_payload(raw) or is_voucher_payload(raw) or is_refund_payload(raw)):
        return None

    is_refund_voucher = is_refund_payload(raw)
    channel_config_dict = raw["channelConfig"]

    voucher = raw["voucher"]
    try:
        channel_id = normalize_channel_id(str(voucher["channelId"]))
    except ValueError:
        return _verification_state_unavailable()

    signed_max_claimable = str(voucher["maxClaimableAmount"])
    signature = voucher.get("signature", "0x")
    channel_config = ChannelConfig.from_dict(channel_config_dict)

    extra = result.extra or {}
    balance = read_extra_string(extra, "balance", "0")
    onchain_total_claimed = _read_required_uint_extra(extra, "totalClaimed")
    if onchain_total_claimed is None:
        return _verification_state_unavailable()
    total_claimed = onchain_total_claimed
    withdraw_requested_at = read_extra_number(extra, "withdrawRequestedAt", 0)
    refund_nonce = read_extra_number(extra, "refundNonce", 0)
    now = _now_ms()

    request_context = scheme.read_request_context(payment_payload)
    if request_context is None or not request_context.pending_id:
        return _verification_state_unavailable()
    if not is_refund_voucher and withdraw_requested_at != 0:
        mirror_withdraw_requested_at(scheme, payment_payload, withdraw_requested_at)
        scheme.clear_pending_request(payment_payload)
        return AbortResult(
            reason=ERR_WITHDRAWAL_PENDING,
            message="Channel has a pending withdrawal",
        )
    pending_id = request_context.pending_id
    local_verify = request_context.local_verify
    verify_started_at = request_context.verify_started_at

    outcome: dict = {}

    def update(current: Channel | None) -> Channel | None:
        if _is_pending_live(current.pending_request if current else None, now):
            outcome["status"] = "busy"
            return current

        base = current.charged_cumulative_amount if current else onchain_total_claimed
        expected = int(base) if is_refund_voucher else int(base) + int(requirements.amount)
        if int(signed_max_claimable) != expected:
            outcome["status"] = "stale"
            outcome["channel"] = (
                current
                if current
                else _build_provisional_channel(
                    raw,
                    base,
                    requirements.network,
                    balance,
                    total_claimed,
                    withdraw_requested_at,
                    refund_nonce,
                )
            )
            return current

        stale_snapshot = current is not None and (
            refund_nonce < current.refund_nonce
            or (
                verify_started_at is not None
                and current.onchain_synced_at is not None
                and current.onchain_synced_at > verify_started_at
            )
        )
        keep_current_onchain = current is not None and (local_verify or stale_snapshot)
        next_balance = current.balance if keep_current_onchain else balance
        next_total_claimed = (
            current.total_claimed
            if keep_current_onchain
            else (
                str(max(int(current.total_claimed), int(total_claimed)))
                if current is not None
                else total_claimed
            )
        )
        next_withdraw_requested_at = (
            current.withdraw_requested_at
            if keep_current_onchain
            else (
                max(current.withdraw_requested_at, withdraw_requested_at)
                if current is not None
                else withdraw_requested_at
            )
        )
        next_refund_nonce = (
            current.refund_nonce
            if keep_current_onchain
            else (max(current.refund_nonce, refund_nonce) if current is not None else refund_nonce)
        )
        next_onchain_synced_at = (
            current.onchain_synced_at
            if keep_current_onchain
            else (verify_started_at if verify_started_at is not None else now)
        )

        outcome["status"] = "reserved"
        channel = Channel(
            channel_id=channel_id,
            channel_config=channel_config,
            network=requirements.network or (current.network if current else None),
            charged_cumulative_amount=base,
            signed_max_claimable=signed_max_claimable,
            signature=signature,
            balance=next_balance,
            total_claimed=next_total_claimed,
            withdraw_requested_at=next_withdraw_requested_at,
            refund_nonce=next_refund_nonce,
            onchain_synced_at=next_onchain_synced_at,
            last_request_timestamp=now,
            pending_request=PendingRequest(
                pending_id=pending_id,
                signed_max_claimable=signed_max_claimable,
                expires_at=_pending_expires_at(requirements.max_timeout_seconds, now),
            ),
        )
        return channel

    try:
        update_result = scheme.get_storage().update_channel(channel_id, update)
    except Exception:
        return _verification_state_unavailable()

    status = outcome.get("status")
    if status == "busy":
        return AbortResult(
            reason=ERR_CHANNEL_BUSY,
            message="Channel is already processing a request",
        )

    if status == "stale":
        scheme.remember_channel_snapshot(payment_payload, outcome["channel"])
        return AbortResult(
            reason=ERR_CUMULATIVE_AMOUNT_MISMATCH,
            message="Client voucher base does not match server state",
        )

    if update_result.status == "updated" and update_result.channel is not None:
        scheme.merge_request_context(
            payment_payload,
            BatchSettlementRequestContext(reservation_committed=True),
        )
        scheme.remember_channel_snapshot(payment_payload, update_result.channel)

    if is_refund_voucher and update_result.status == "updated":
        body = {"message": "Refund acknowledged", "channelId": channel_id}
        return SkipHandlerResult(
            response=SkipHandlerDirective(content_type="application/json", body=body)
        )

    return None


def mirror_withdraw_requested_at(
    scheme: BatchSettlementEvmScheme,
    payment_payload: PaymentPayload,
    at: int,
    hook: str = "AfterVerify",
) -> None:
    request_context = scheme.read_request_context(payment_payload)
    channel_id = request_context.channel_id if request_context else None
    if not channel_id:
        return
    try:
        raise_withdraw_requested_at(scheme.get_storage(), channel_id, at)
    except Exception as e:
        _logger.warning(
            "batch-settlement %s: mirror pending withdrawal for channel %s failed: %s",
            hook,
            channel_id,
            e,
        )


def handle_verify_failure(scheme: BatchSettlementEvmScheme, ctx: VerifyFailureContext) -> None:
    """Clear this request's pending reservation after verify throws."""
    scheme.clear_pending_request(ctx.payment_payload)


def handle_verified_payment_canceled(
    scheme: BatchSettlementEvmScheme,
    ctx: VerifiedPaymentCanceledContext,
) -> None:
    """Clear this request's reservation when handler work is canceled."""
    if ctx.reason not in (
        "handler_threw",
        "handler_failed",
        "after_verify_aborted",
        "settlement_preflight_failed",
    ):
        return
    scheme.clear_pending_request(ctx.payment_payload)


def handle_enrich_payment_required_response(
    scheme: BatchSettlementEvmScheme,
    ctx: SchemePaymentRequiredContext,
) -> list[PaymentRequirements] | None:
    """Embed channel snapshot in corrective 402 responses for cumulative mismatches."""
    from ..types import ChannelConfig

    if ctx.error != ERR_CUMULATIVE_AMOUNT_MISMATCH:
        return None

    payment_payload = ctx.payment_payload
    if payment_payload is None:
        return None

    raw = payment_payload.payload
    if not (is_voucher_payload(raw) or is_deposit_payload(raw) or is_refund_payload(raw)):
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

    extra = dict(req.extra or {})
    extra["channelState"] = {
        "channelId": channel.channel_id,
        "balance": channel.balance,
        "totalClaimed": channel.total_claimed,
        "withdrawRequestedAt": channel.withdraw_requested_at,
        "refundNonce": str(channel.refund_nonce),
        "chargedCumulativeAmount": channel.charged_cumulative_amount,
    }
    extra["voucherState"] = {
        "signedMaxClaimable": channel.signed_max_claimable,
        "signature": channel.signature,
    }
    req.extra = extra
    return ctx.requirements


__all__ = [
    "handle_before_verify",
    "handle_after_verify",
    "handle_verify_failure",
    "handle_verified_payment_canceled",
    "handle_enrich_payment_required_response",
    "mirror_withdraw_requested_at",
]
