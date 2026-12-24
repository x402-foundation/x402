"""Voucher-store mode resolution, TTL helpers, and the CAS charge commit."""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from .storage.channel import Channel, ChannelStorage
from .types import BatchSettlementVoucherManager, ChannelStateExtra

MIN_PENDING_TTL_MS = 5_000
MAX_PENDING_TTL_MS = 10 * 60 * 1000
REQUEST_CONTEXT_GRACE_MS = 10_000
MAX_REQUEST_CONTEXT_BASE_MS = 24 * 60 * 60 * 1000

# Who owns the authoritative offchain voucher store for a request or server instance.
VoucherStoreMode = Literal["self", "facilitator"]


def is_facilitator_managed(extra: Mapping[str, Any] | None) -> bool:
    """True when ``extra.voucherManager == "facilitator"`` (omitted means ``"server"``)."""
    return extra is not None and extra.get("voucherManager") == "facilitator"


def advertised_voucher_managers(
    extra: Mapping[str, Any] | None,
) -> list[BatchSettlementVoucherManager]:
    """Read the voucher-management modes a facilitator advertises on ``/supported``.

    ``extra.voucherManager`` is a list; omitting it means ``["server"]``. A malformed
    (non-list) value advertises nothing.
    """
    advertised = (extra or {}).get("voucherManager")
    if advertised is None:
        return ["server"]
    if not isinstance(advertised, list):
        return []
    return [value for value in advertised if value in ("server", "facilitator")]


def voucher_store_mode(extra: Mapping[str, Any] | None) -> VoucherStoreMode:
    """Resolve the voucher-store mode from payment-requirements ``extra``."""
    return "facilitator" if is_facilitator_managed(extra) else "self"


def pending_ttl_ms(max_timeout_seconds: int | None) -> int:
    """Admission-lock TTL in milliseconds, clamped to 5s-600s."""
    requested_ms = max(0, max_timeout_seconds or 0) * 1000
    return min(MAX_PENDING_TTL_MS, max(MIN_PENDING_TTL_MS, requested_ms))


def request_context_ttl_ms(max_timeout_seconds: int | None) -> int:
    """Request-context TTL in milliseconds.

    Keeps per-request state (including the ``pendingId``) for the payment's
    ``maxTimeoutSeconds`` window (minimum 5s, capped at 24h) plus a 10s grace, so a
    late cancel can still release it.
    """
    requested_ms = min(MAX_REQUEST_CONTEXT_BASE_MS, max(0, max_timeout_seconds or 0) * 1000)
    return max(MIN_PENDING_TTL_MS, requested_ms) + REQUEST_CONTEXT_GRACE_MS


def default_onchain_state_ttl_ms(withdraw_delay_seconds: int) -> int:
    """Onchain state freshness window derived from the withdraw delay (30s-5min)."""
    withdraw_delay_ms = max(0, withdraw_delay_seconds) * 1000
    return min(5 * 60 * 1000, max(30 * 1000, withdraw_delay_ms // 3))


def channel_state_extra(
    channel: Channel, charged_cumulative_amount: str | None = None
) -> dict[str, Any]:
    """Convert a stored channel into the public response snapshot shape."""
    return ChannelStateExtra(
        channel_id=channel.channel_id,
        balance=channel.balance,
        total_claimed=channel.total_claimed,
        withdraw_requested_at=channel.withdraw_requested_at,
        refund_nonce=str(channel.refund_nonce),
        charged_cumulative_amount=charged_cumulative_amount,
    ).to_dict()


def payment_response_extra(
    channel_state: dict[str, Any],
    charged_amount: str | None = None,
    charge_count: int | None = None,
    commitment_id: str | None = None,
) -> dict[str, Any]:
    """Build payment-response ``extra`` with a stable key order.

    Self-managed paid responses are ``channelState`` then ``chargedAmount``.
    Facilitator-managed adds ``chargeCount``. Refunds omit ``chargedAmount``.
    Responses that commit a voucher end with ``commitmentId``.
    """
    out: dict[str, Any] = {"channelState": channel_state}
    if charged_amount is not None:
        out["chargedAmount"] = charged_amount
    if charge_count is not None:
        out["chargeCount"] = charge_count
    if commitment_id is not None:
        out["commitmentId"] = commitment_id
    return out


@dataclass
class CommitVoucherChargeResult:
    status: Literal[
        "missing",
        "cap_exceeded",
        "balance_exceeded",
        "watermark_mismatch",
        "committed",
        "conflict",
    ]
    charged: str | None = None
    previous: Channel | None = None
    current: Channel | None = None


def _snapshot_stale(snapshot: Channel | None, stored: Channel) -> bool:
    """A snapshot is stale once a refund or onchain resync landed after it was read."""
    if snapshot is None:
        return False
    snap_synced = snapshot.onchain_synced_at or 0
    return snapshot.refund_nonce < stored.refund_nonce or (
        snap_synced != 0 and (stored.onchain_synced_at or 0) > snap_synced
    )


def commit_voucher_charge(
    storage: ChannelStorage,
    channel_id: str,
    *,
    increment: int,
    signed_cap: int,
    voucher: Mapping[str, Any],
    snapshot: Channel | Callable[[Channel | None], Channel | None] | None = None,
    recover_from_snapshot: bool = True,
    expected_charged: int | None = None,
    now: int | None = None,
    local_verify: bool = False,
    guard_balance: bool = False,
    map_channel: Callable[[Channel], Channel] | None = None,
) -> CommitVoucherChargeResult:
    """Atomically increment ``charged_cumulative_amount`` under the storage CAS.

    ``expected_charged`` pins the commit to the watermark ``/verify`` admitted. Any
    storage outcome other than a committed ``updated`` maps to ``conflict``.

    ``guard_balance`` rejects a charge above the channel balance with ``balance_exceeded``.
    A snapshot older than the stored ``refund_nonce`` or a later onchain resync is then
    ignored, so only set it when snapshots always come from a full onchain read.
    """
    now_ms = now if now is not None else int(time.time() * 1000)
    outcome: dict[str, CommitVoucherChargeResult] = {}

    def update(current: Channel | None) -> Channel | None:
        resolved = snapshot(current) if callable(snapshot) else snapshot
        base = current if current is not None else (resolved if recover_from_snapshot else None)
        if base is None:
            outcome["r"] = CommitVoucherChargeResult(status="missing")
            return current

        charged = int(base.charged_cumulative_amount)
        if expected_charged is not None and charged != expected_charged:
            outcome["r"] = CommitVoucherChargeResult(
                status="watermark_mismatch", charged=str(charged)
            )
            return current

        new_charged = charged + increment
        if new_charged > signed_cap:
            outcome["r"] = CommitVoucherChargeResult(
                status="cap_exceeded", charged=str(new_charged)
            )
            return current

        mirror = not local_verify and resolved is not None
        if guard_balance:
            mirror = mirror and not _snapshot_stale(resolved, base)
            balance = (
                int(resolved.balance) if mirror and resolved is not None else int(base.balance)
            )
            if new_charged > balance:
                outcome["r"] = CommitVoucherChargeResult(
                    status="balance_exceeded", charged=str(new_charged)
                )
                return current

        updated = base.copy()
        if mirror and resolved is not None:
            updated.balance = resolved.balance
            # Claimed and refund nonce only move forward. A non-stale onchain read can
            # clear withdraw_requested_at back to 0 (e.g. after finalizeWithdraw).
            if int(resolved.total_claimed) > int(updated.total_claimed):
                updated.total_claimed = resolved.total_claimed
            if not _snapshot_stale(resolved, base):
                updated.withdraw_requested_at = resolved.withdraw_requested_at
            elif resolved.withdraw_requested_at > updated.withdraw_requested_at:
                updated.withdraw_requested_at = resolved.withdraw_requested_at
            if resolved.refund_nonce > updated.refund_nonce:
                updated.refund_nonce = resolved.refund_nonce
            # The stamp is the read time of the escrow fields; zero is no observation.
            if (resolved.onchain_synced_at or 0) > (updated.onchain_synced_at or 0):
                updated.onchain_synced_at = resolved.onchain_synced_at
        updated.charged_cumulative_amount = str(new_charged)
        updated.signed_max_claimable = str(voucher["maxClaimableAmount"])
        updated.signature = str(voucher.get("signature", base.signature))
        updated.last_request_timestamp = now_ms
        if map_channel is not None:
            updated = map_channel(updated)
        outcome["r"] = CommitVoucherChargeResult(status="committed", previous=base, current=updated)
        return updated

    update_result = storage.update_channel(channel_id, update)
    result = outcome.get("r")
    if result is not None and result.status in (
        "missing",
        "cap_exceeded",
        "balance_exceeded",
        "watermark_mismatch",
    ):
        return result
    if update_result.status != "updated" or result is None or result.status != "committed":
        return CommitVoucherChargeResult(status="conflict")
    return result


__all__ = [
    "CommitVoucherChargeResult",
    "MAX_PENDING_TTL_MS",
    "MIN_PENDING_TTL_MS",
    "VoucherStoreMode",
    "advertised_voucher_managers",
    "channel_state_extra",
    "commit_voucher_charge",
    "default_onchain_state_ttl_ms",
    "is_facilitator_managed",
    "payment_response_extra",
    "pending_ttl_ms",
    "request_context_ttl_ms",
    "voucher_store_mode",
]
