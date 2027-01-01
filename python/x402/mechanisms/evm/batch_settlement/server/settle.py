"""Server-side settle lifecycle hooks for the batch-settlement EVM scheme."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal

from .....schemas import AfterSettleAbortError, SettleError, SettleResponse
from .....schemas.hooks import AbortResult, SkipSettleResult
from ..authorizer_signer import sign_claim_batch, sign_refund
from ..errors import (
    ERR_CHANNEL_BUSY,
    ERR_CHARGE_EXCEEDS_SIGNED_CUMULATIVE,
    ERR_CUMULATIVE_AMOUNT_MISMATCH,
    ERR_CUMULATIVE_EXCEEDS_BALANCE,
    ERR_INVALID_VOUCHER_SIGNATURE,
    ERR_MISSING_CHANNEL,
    ERR_REFUND_AMOUNT_INVALID,
    ERR_REFUND_NO_BALANCE,
    ERR_REFUND_PAYLOAD,
    ERR_VOUCHER_STORE_UNAVAILABLE,
    ERR_WITHDRAWAL_PENDING,
)
from ..storage import Channel, rethrow_lock_implementation_error
from ..types import (
    AuthorizerSigner,
    ChannelConfig,
    VoucherClaim,
    is_deposit_payload,
    is_refund_payload,
    is_voucher_payload,
)
from ..utils import compute_channel_id
from ..voucher_store import channel_state_extra, commit_voucher_charge, payment_response_extra
from .channel_manager_common import now_ms
from .utils import parse_refund_settlement_snapshot, read_channel_state_extra, read_extra_number
from .verify import _UINT_RE, mirror_withdraw_requested_at

if TYPE_CHECKING:
    from .....schemas.hooks import (
        SettleContext,
        SettleFailureContext,
        SettleResultContext,
    )
    from .scheme import BatchSettlementEvmScheme


AdmissionHold = Literal["self", "other", "none"]


def _max_total_claimed(stored: str, settled: str | None) -> str:
    """Keep the larger of the stored and settled ``totalClaimed``."""
    return settled if settled is not None and int(settled) > int(stored) else stored


def _max_safe_count(stored: int, settled: int | None) -> int:
    """Keep the larger counter: a deposit does not clear a pending withdrawal, and a settle
    response can carry the verify-time nonce."""
    return settled if settled is not None and settled > stored else stored


def inspect_admission(
    scheme: BatchSettlementEvmScheme, channel_id: str, pending_id: str | None
) -> AdmissionHold:
    """Inspect the admission lock for this request.

    ``self`` when ``pending_id`` holds; ``other`` when a different holder is live; ``none``
    otherwise (lost or expired). Lock-store I/O failures are optimistic (``none``);
    implementation and parse errors propagate.
    """
    try:
        locks = scheme.get_lock_storage()
        if locks is None:
            return "none"
        if pending_id and locks.is_held(channel_id, pending_id):
            return "self"
        return "other" if locks.is_held(channel_id) else "none"
    except Exception as err:
        rethrow_lock_implementation_error(err)
        return "none"


def handle_before_settle(
    scheme: BatchSettlementEvmScheme, ctx: SettleContext
) -> AbortResult | SkipSettleResult | None:
    """Voucher payloads increment ``charged_cumulative_amount`` locally and skip settle.

    Refund and deposit payloads fall through to facilitator settlement; their durable rows
    update in ``handle_after_settle``.
    """
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    raw = payment_payload.payload
    if not is_voucher_payload(raw):
        return None

    voucher = raw["voucher"]
    channel_id = str(voucher["channelId"])
    request_context = scheme.read_request_context(payment_payload)
    if (
        request_context is None
        or not request_context.pending_id
        or request_context.channel_snapshot is None
    ):
        scheme.clear_pending_request(payment_payload)
        return AbortResult(reason=ERR_CHANNEL_BUSY, message="No verified request context")

    snapshot = request_context.channel_snapshot
    pending_id = request_context.pending_id
    local_verify = request_context.local_verify
    expected_charged = int(snapshot.charged_cumulative_amount)
    now = now_ms()
    storage = scheme.get_storage()

    increment = int(requirements.amount)
    signed_cap = int(voucher["maxClaimableAmount"])

    def with_network(channel: Channel) -> Channel:
        channel.network = requirements.network or channel.network
        return channel

    outcome = commit_voucher_charge(
        storage,
        channel_id,
        increment=increment,
        signed_cap=signed_cap,
        voucher=voucher,
        snapshot=snapshot,
        recover_from_snapshot=False,
        expected_charged=expected_charged,
        now=now,
        local_verify=local_verify,
        guard_balance=True,
        map_channel=with_network,
    )
    if outcome.status == "missing" and inspect_admission(scheme, channel_id, pending_id) == "self":
        outcome = commit_voucher_charge(
            storage,
            channel_id,
            increment=increment,
            signed_cap=signed_cap,
            voucher=voucher,
            snapshot=snapshot,
            expected_charged=expected_charged,
            now=now,
            local_verify=local_verify,
            guard_balance=True,
            map_channel=with_network,
        )

    scheme.clear_pending_request(payment_payload)

    if outcome.status == "missing":
        return AbortResult(reason=ERR_MISSING_CHANNEL, message="No channel record")
    if outcome.status == "cap_exceeded":
        return AbortResult(
            reason=ERR_CHARGE_EXCEEDS_SIGNED_CUMULATIVE,
            message=f"Charged {outcome.charged} exceeds signed max {signed_cap}",
        )
    if outcome.status == "balance_exceeded":
        return AbortResult(
            reason=ERR_CUMULATIVE_EXCEEDS_BALANCE,
            message=f"Charged {outcome.charged} exceeds channel balance",
        )
    if outcome.status == "watermark_mismatch":
        return AbortResult(
            reason=ERR_CUMULATIVE_AMOUNT_MISMATCH,
            message="Charged amount does not match the verified watermark",
        )
    if outcome.status != "committed" or outcome.current is None or outcome.previous is None:
        return AbortResult(
            reason=ERR_CHANNEL_BUSY, message="Concurrent request modified channel state"
        )

    current = outcome.current
    return SkipSettleResult(
        result=SettleResponse(
            success=True,
            payer=outcome.previous.channel_config.payer.lower(),
            transaction="",
            network=requirements.network,
            amount="",
            extra=payment_response_extra(
                channel_state_extra(current, current.charged_cumulative_amount),
                charged_amount=requirements.amount,
                commitment_id=f"{current.channel_id}:{current.signed_max_claimable}",
            ),
        )
    )


def handle_enrich_settlement_payload(
    scheme: BatchSettlementEvmScheme, ctx: SettleContext
) -> dict[str, Any] | None:
    """Enrich cooperative refund vouchers with facilitator settlement fields."""
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    raw = payment_payload.payload
    if not is_refund_payload(raw):
        return None

    network = str(requirements.network)
    channel_id = compute_channel_id(ChannelConfig.from_dict(raw["channelConfig"]), network)
    if raw["voucher"]["channelId"] != channel_id:
        raise ValueError("refund channelId does not match channelConfig")

    request_context = scheme.read_request_context(payment_payload)
    snapshot = request_context.channel_snapshot if request_context else None
    pending_id = request_context.pending_id if request_context else None
    stored = scheme.get_storage().get(channel_id)
    hold = inspect_admission(scheme, channel_id, pending_id)
    if stored is None and snapshot is not None and hold != "self":
        raise ValueError(ERR_MISSING_CHANNEL)

    channel: Channel | None
    if snapshot is not None:
        channel = snapshot.copy()
        if stored is not None:
            channel.charged_cumulative_amount = stored.charged_cumulative_amount
    else:
        channel = stored
    if channel is None:
        raise ValueError(ERR_MISSING_CHANNEL)
    if hold == "other":
        raise ValueError(ERR_CHANNEL_BUSY)
    if int(raw["voucher"]["maxClaimableAmount"]) != int(channel.charged_cumulative_amount):
        raise ValueError(ERR_CUMULATIVE_AMOUNT_MISMATCH)
    if raw["voucher"].get("signature") != channel.signature:
        raise ValueError(ERR_INVALID_VOUCHER_SIGNATURE)

    fields = build_refund_settlement_fields(
        channel=channel,
        raw=raw,
        channel_id=channel_id,
        network=network,
        refund_signer=scheme.get_receiver_authorizer_signer(),
        include_claim_authorizer_signature=True,
    )
    scheme.remember_channel_snapshot(payment_payload, channel)
    return fields


def build_refund_settlement_fields(
    *,
    channel: Channel,
    raw: dict[str, Any],
    channel_id: str,
    network: str,
    refund_signer: AuthorizerSigner | None,
    include_claim_authorizer_signature: bool,
) -> dict[str, Any]:
    """Build facilitator settlement fields for a cooperative refund."""
    claim_entry = VoucherClaim(
        channel=ChannelConfig.from_dict(raw["channelConfig"]),
        max_claimable_amount=str(raw["voucher"]["maxClaimableAmount"]),
        signature=raw["voucher"]["signature"],
        total_claimed=channel.charged_cumulative_amount,
    )

    remainder = int(channel.balance) - int(channel.charged_cumulative_amount)
    if remainder <= 0:
        raise ValueError(ERR_REFUND_NO_BALANCE)

    refund_amount_int = remainder
    raw_amount = raw.get("amount")
    if raw_amount is not None:
        if not _UINT_RE.fullmatch(str(raw_amount)):
            raise ValueError(ERR_REFUND_AMOUNT_INVALID)
        requested = int(raw_amount)
        if requested <= 0:
            raise ValueError(ERR_REFUND_AMOUNT_INVALID)
        if requested > remainder:
            raise ValueError(ERR_REFUND_NO_BALANCE)
        refund_amount_int = requested

    refund_amount = str(refund_amount_int)
    nonce = str(channel.refund_nonce or 0)

    out: dict[str, Any] = {}
    if raw_amount is None:
        out["amount"] = refund_amount
    out["refundNonce"] = nonce
    out["claims"] = [claim_entry.to_dict()]
    if refund_signer is not None:
        out["refundAuthorizerSignature"] = sign_refund(
            refund_signer, channel_id, refund_amount, nonce, network
        )
        if include_claim_authorizer_signature:
            out["claimAuthorizerSignature"] = sign_claim_batch(
                refund_signer, [claim_entry], network
            )
    return out


def handle_after_settle(scheme: BatchSettlementEvmScheme, ctx: SettleResultContext) -> None:
    """Update channel state after facilitator settle for refund / deposit payloads.

    A deposit persist failure raises :class:`AfterSettleAbortError` so core flips the onchain
    success to ``success: False`` without releasing the resource. Refund persist failures raise
    a plain error (logged and ignored by core).
    """
    if not ctx.result.success:
        return
    raw = ctx.payment_payload.payload
    if is_refund_payload(raw):
        _after_refund_settle(scheme, ctx, raw)
    elif is_deposit_payload(raw):
        _after_deposit_settle(scheme, ctx, raw)


def _after_refund_settle(
    scheme: BatchSettlementEvmScheme, ctx: SettleResultContext, raw: dict[str, Any]
) -> None:
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    channel_id = compute_channel_id(
        ChannelConfig.from_dict(raw["channelConfig"]), str(requirements.network)
    )
    request_context = scheme.read_request_context(payment_payload)
    pending_id = request_context.pending_id if request_context else None
    recovered = request_context.channel_snapshot if request_context else None
    now = now_ms()

    hold = inspect_admission(scheme, channel_id, pending_id)
    if hold == "other":
        raise ValueError(ERR_CHANNEL_BUSY)
    try:
        snapshot = parse_refund_settlement_snapshot(ctx.result.extra)
        if snapshot is None:
            return

        def update_refund(current: Channel | None) -> Channel | None:
            existing = current if current is not None else (recovered if hold == "self" else None)
            if existing is None:
                return current
            if snapshot.balance is not None and int(snapshot.balance) <= int(
                existing.charged_cumulative_amount
            ):
                return None
            next_ch = existing.copy()
            if snapshot.balance is not None:
                next_ch.balance = snapshot.balance
            next_ch.total_claimed = _max_total_claimed(
                existing.total_claimed, snapshot.total_claimed
            )
            if snapshot.withdraw_requested_at is not None:
                next_ch.withdraw_requested_at = snapshot.withdraw_requested_at
            next_ch.refund_nonce = _max_safe_count(existing.refund_nonce, snapshot.refund_nonce)
            next_ch.network = requirements.network or existing.network
            # Omitted balance is still the pre-refund figure, so the next voucher must re-read.
            next_ch.onchain_synced_at = 0 if snapshot.balance is None else now
            next_ch.last_request_timestamp = now
            return next_ch

        update_result = scheme.get_storage().update_channel(channel_id, update_refund)
        if update_result.status in ("unchanged", "conflict"):
            raise ValueError(ERR_CHANNEL_BUSY)
    finally:
        if hold == "self":
            scheme.release_pending_request(payment_payload)


def _after_deposit_settle(
    scheme: BatchSettlementEvmScheme, ctx: SettleResultContext, raw: dict[str, Any]
) -> None:
    payment_payload = ctx.payment_payload
    requirements = ctx.requirements
    voucher = raw["voucher"]
    channel_id = str(voucher["channelId"])
    config = ChannelConfig.from_dict(raw["channelConfig"])
    signed_max_claimable = str(voucher["maxClaimableAmount"])
    signature = voucher.get("signature", "0x")
    request_context = scheme.read_request_context(payment_payload)
    pending_id = request_context.pending_id if request_context else None
    recovered = request_context.channel_snapshot if request_context else None
    verify_started_at = request_context.verify_started_at if request_context else None
    now = now_ms()

    # Only AfterSettleAbortError fails the settle closed; any other exception would leave a
    # successful settle without a recorded charge.
    try:
        hold = inspect_admission(scheme, channel_id, pending_id)
    except Exception as err:
        raise AfterSettleAbortError(ERR_VOUCHER_STORE_UNAVAILABLE, str(err)) from err
    if hold == "other":
        raise AfterSettleAbortError(ERR_CHANNEL_BUSY)

    missing_row = False
    abort_reason: str | None = None
    abort_message: str | None = None
    try:
        snapshot = parse_refund_settlement_snapshot(ctx.result.extra)

        def update_deposit(current: Channel | None) -> Channel | None:
            nonlocal missing_row
            existing = current if current is not None else (recovered if hold == "self" else None)
            if existing is None:
                missing_row = missing_row or current is None
                return current
            charged_actual = str(int(existing.charged_cumulative_amount) + int(requirements.amount))
            reported_counters = (
                snapshot is not None
                and snapshot.total_claimed is not None
                and snapshot.withdraw_requested_at is not None
            )
            # A refund or onchain resync that landed after verify started reading makes this
            # deposit's snapshot older than the stored row.
            stale = snapshot is not None and (
                (
                    snapshot.refund_nonce is not None
                    and snapshot.refund_nonce < existing.refund_nonce
                )
                or (
                    verify_started_at is not None
                    and (existing.onchain_synced_at or 0) > verify_started_at
                )
            )
            # A fresh onchain read can clear a withdrawal (e.g. after finalizeWithdraw); a stale
            # one only moves it forward.
            withdraw_requested_at = existing.withdraw_requested_at
            if snapshot is not None and snapshot.withdraw_requested_at is not None:
                if not stale or snapshot.withdraw_requested_at > withdraw_requested_at:
                    withdraw_requested_at = snapshot.withdraw_requested_at
            return Channel(
                channel_id=channel_id,
                channel_config=config,
                network=requirements.network or existing.network,
                charged_cumulative_amount=charged_actual,
                signed_max_claimable=signed_max_claimable,
                signature=signature,
                balance=(
                    snapshot.balance
                    if snapshot is not None and snapshot.balance is not None
                    else existing.balance
                ),
                total_claimed=_max_total_claimed(
                    existing.total_claimed, snapshot.total_claimed if snapshot else None
                ),
                withdraw_requested_at=withdraw_requested_at,
                refund_nonce=_max_safe_count(
                    existing.refund_nonce, snapshot.refund_nonce if snapshot else None
                ),
                # An omitted counter was not refreshed by this deposit.
                onchain_synced_at=(
                    now if reported_counters and not stale else existing.onchain_synced_at
                ),
                last_request_timestamp=now,
            )

        update_result = scheme.get_storage().update_channel(channel_id, update_deposit)
        if update_result.status == "updated":
            if update_result.channel is not None:
                scheme.remember_channel_snapshot(payment_payload, update_result.channel)
            else:
                abort_reason = ERR_CHANNEL_BUSY
        else:
            abort_reason = ERR_MISSING_CHANNEL if missing_row else ERR_CHANNEL_BUSY
    except Exception as err:
        if str(err) == ERR_REFUND_PAYLOAD:
            abort_reason = ERR_REFUND_PAYLOAD
        else:
            abort_reason = ERR_VOUCHER_STORE_UNAVAILABLE
            abort_message = str(err)
    finally:
        if hold == "self":
            try:
                scheme.release_pending_request(payment_payload)
            except Exception:
                # Best-effort release; the lock TTL bounds a failure, and it must not mask
                # the abort.
                pass
    if abort_reason:
        raise AfterSettleAbortError(abort_reason, abort_message)


def handle_settle_failure(scheme: BatchSettlementEvmScheme, ctx: SettleFailureContext) -> None:
    """Mirror a pending-withdrawal settle rejection and clear this request's reservation."""
    error_reason: str | None = None
    extra: dict[str, Any] | None = None
    if ctx.result is not None and not ctx.result.success:
        error_reason = ctx.result.error_reason
        extra = ctx.result.extra
    elif isinstance(ctx.error, SettleError):
        error_reason = ctx.error.error_reason
        extra = ctx.error.extra
    if error_reason == ERR_WITHDRAWAL_PENDING:
        channel_state = read_channel_state_extra(extra)
        if channel_state is not None:
            mirror_withdraw_requested_at(
                scheme,
                ctx.payment_payload,
                read_extra_number(channel_state, "withdrawRequestedAt", 0),
                hook="OnSettleFailure",
            )
    scheme.clear_pending_request(ctx.payment_payload)


def handle_enrich_settlement_response(
    scheme: BatchSettlementEvmScheme, ctx: SettleResultContext
) -> dict[str, Any] | None:
    """Supply server-owned settlement response fields from the channel snapshot."""
    raw = ctx.payment_payload.payload
    if is_voucher_payload(raw):
        return None

    channel = scheme.take_channel_snapshot(ctx.payment_payload)
    if channel is None:
        return None

    out: dict[str, Any] = {
        "channelState": {"chargedCumulativeAmount": channel.charged_cumulative_amount}
    }
    if is_deposit_payload(raw):
        out["chargedAmount"] = ctx.requirements.amount
        out["commitmentId"] = f"{channel.channel_id}:{channel.signed_max_claimable}"
    return out


__all__ = [
    "build_refund_settlement_fields",
    "handle_after_settle",
    "handle_before_settle",
    "handle_enrich_settlement_payload",
    "handle_enrich_settlement_response",
    "handle_settle_failure",
    "inspect_admission",
]
