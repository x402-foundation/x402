"""Shared types and helpers for batch-settlement channel managers."""

from __future__ import annotations

import threading
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Literal, TypeGuard

from .....schemas import (
    PaymentPayload,
    PaymentRequirements,
    SettleError,
    SettleResponse,
)
from .....server_base import FacilitatorClient, FacilitatorClientSync
from ..claims import select_claimable_vouchers
from ..constants import SCHEME_BATCH_SETTLEMENT
from ..errors import ERR_CLAIM_SIMULATION_FAILED
from ..storage import Channel, ChannelLockStorage, ChannelStorage, rethrow_lock_implementation_error
from ..types import VoucherClaim
from ..utils import channel_id_binding_error, compute_channel_id
from .utils import read_channel_state_extra

if TYPE_CHECKING:
    from .scheme import BatchSettlementEvmScheme

AutoJob = Literal["claim", "settle", "refund"]
AUTO_JOB_PRIORITY: tuple[AutoJob, ...] = ("claim", "settle", "refund")


@dataclass
class ChannelManagerConfigSync:
    scheme: BatchSettlementEvmScheme
    facilitator: FacilitatorClientSync
    receiver: str
    token: str
    network: str


@dataclass
class ChannelManagerConfig:
    scheme: BatchSettlementEvmScheme
    facilitator: FacilitatorClient
    receiver: str
    token: str
    network: str


@dataclass
class AutoSettlementContext:
    now: int
    last_claim_time: int
    last_settle_time: int
    pending_settle: bool


ClaimChannelSelectorSync = Callable[[list[Channel], AutoSettlementContext], list[Channel]]
RefundChannelSelectorSync = Callable[[list[Channel], AutoSettlementContext], list[Channel]]

ClaimChannelSelector = Callable[
    [list[Channel], AutoSettlementContext],
    list[Channel] | Awaitable[list[Channel]],
]
RefundChannelSelector = Callable[
    [list[Channel], AutoSettlementContext],
    list[Channel] | Awaitable[list[Channel]],
]
ShouldSettleSelector = Callable[
    [AutoSettlementContext],
    bool | Awaitable[bool],
]


@dataclass
class ClaimOptions:
    max_claims_per_batch: int | None = None
    idle_secs: int | None = None
    select_claim_channels: ClaimChannelSelectorSync | ClaimChannelSelector | None = None


@dataclass
class ClaimResult:
    vouchers: int
    transaction: str


@dataclass
class SettleResult:
    transaction: str


@dataclass
class RefundResult:
    channel: str
    transaction: str


class BatchClaimError(RuntimeError):
    """Failed claim batches together with the results of batches that succeeded."""

    def __init__(
        self,
        errors: list[BaseException],
        results: list[ClaimResult],
        settle: SettleResult | None = None,
    ) -> None:
        super().__init__("; ".join(str(error) for error in errors))
        self.errors = errors
        self.results = results
        self.settle = settle


@dataclass
class AutoSettlementConfig:
    claim_interval_secs: int | None = None
    settle_interval_secs: int | None = None
    refund_interval_secs: int | None = None
    max_claims_per_batch: int | None = None
    select_claim_channels: ClaimChannelSelectorSync | ClaimChannelSelector | None = None
    should_settle: ShouldSettleSelector | Callable[[AutoSettlementContext], bool] | None = None
    select_refund_channels: RefundChannelSelectorSync | RefundChannelSelector | None = None
    on_claim: Callable[[ClaimResult], None] | None = None
    on_settle: Callable[[SettleResult], None] | None = None
    on_refund: Callable[[RefundResult], None] | None = None
    on_error: Callable[[BaseException], None] | None = None


def now_ms() -> int:
    return int(time.time() * 1000)


def format_facilitator_failure(operation: str, response: SettleResponse) -> str:
    reason = response.error_reason or "unknown"
    message = response.error_message or ""
    return f"{operation} failed: {reason} — {message}"


def channel_is_held(lock: ChannelLockStorage | None, channel_id: str) -> bool:
    """Whether a live admission lock is held.

    A missing lock store is treated as not held. Lock-store I/O failures are optimistic (not
    held); implementation and parse errors fail closed and propagate.
    """
    if lock is None:
        return False
    try:
        return lock.is_held(channel_id)
    except Exception as err:
        rethrow_lock_implementation_error(err)
        return False


def assert_refund_allowed(scheme: BatchSettlementEvmScheme, network: str) -> None:
    """Raise when the manager is attached to a facilitator-managed server."""
    if scheme.is_facilitator_managed_voucher_store(network):
        raise RuntimeError("cooperative refunds are client-initiated in facilitator-managed mode")


def has_refundable_balance(channel: Channel) -> bool:
    return int(channel.balance) > int(channel.charged_cumulative_amount)


def filter_in_network(channels: list[Channel], network: str) -> list[Channel]:
    """Keep channels bound to `network`, falling back to the channel-id binding for legacy rows."""
    return [
        c
        for c in channels
        if (
            c.network.lower() == network.lower()
            if c.network
            else channel_id_binding_error(c.channel_config, c.channel_id, network) is None
        )
    ]


def get_claimable_vouchers_from_channels(
    channels: list[Channel], idle_secs: int | None
) -> list[VoucherClaim]:
    """Collect claimable vouchers, capped at the stored balance the contract will accept."""
    return select_claimable_vouchers(
        channels, now=now_ms(), idle_secs=idle_secs, cap_at_balance=True
    )


def balance_capped_channel_ids(channels: list[Channel]) -> list[str]:
    """Ids of rows whose claim is capped at the stored balance because it is below the charge."""
    return [
        c.channel_id
        for c in channels
        if int(c.total_claimed) < int(c.balance) < int(c.charged_cumulative_amount)
    ]


def build_probe_claims(
    storage: ChannelStorage, channel_ids: list[str], run_started_at: int
) -> list[VoucherClaim]:
    """Uncapped claims for rows that were capped at a cached balance earlier in this run.

    A capped claim that succeeds leaves balance == total_claimed, which claim selection skips,
    even if the onchain balance rose since the snapshot (for example after a top-up this process
    never saw). Rows resynced from chain during the run are left alone.
    """
    out: list[VoucherClaim] = []
    for channel_id in channel_ids:
        row = storage.get(channel_id)
        if row is None:
            continue
        if row.onchain_synced_at is not None and row.onchain_synced_at > run_started_at:
            continue
        claimed = int(row.total_claimed)
        if int(row.charged_cumulative_amount) <= claimed or int(row.balance) > claimed:
            continue
        out.append(
            VoucherClaim(
                channel=row.channel_config,
                max_claimable_amount=row.signed_max_claimable,
                signature=row.signature,
                total_claimed=row.charged_cumulative_amount,
            )
        )
    return out


class ClaimRejectedError(RuntimeError):
    """A claim batch the facilitator rejected, with the response that rejected it."""

    def __init__(self, response: SettleResponse) -> None:
        super().__init__(format_facilitator_failure("Claim", response))
        self.response = response


def normalize_settle_error(
    error: SettleError,
    default_network: str,
) -> ClaimRejectedError | None:
    """Convert a structured SettleError into ClaimRejectedError for bisection/resync."""
    if not error.error_reason:
        return None
    return ClaimRejectedError(
        SettleResponse(
            success=False,
            error_reason=error.error_reason,
            error_message=error.error_message,
            payer=error.payer,
            transaction=error.transaction or "",
            network=error.network or default_network,
            extra=error.extra,
        )
    )


def is_claim_simulation_failure(error: BaseException) -> TypeGuard[ClaimRejectedError]:
    return (
        isinstance(error, ClaimRejectedError)
        and error.response.error_reason == ERR_CLAIM_SIMULATION_FAILED
    )


def _parse_optional_uint_string(channel_state: dict[str, Any], key: str) -> str | None:
    if key not in channel_state or channel_state[key] is None:
        return None
    value = channel_state[key]
    if isinstance(value, str) and (
        value == "0" or (value.isascii() and value.isdigit() and not value.startswith("0"))
    ):
        return value
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return str(value)
    raise ValueError(f"invalid channelState.{key}")


def _parse_optional_uint_number(channel_state: dict[str, Any], key: str) -> int | None:
    raw = _parse_optional_uint_string(channel_state, key)
    return int(raw) if raw is not None else None


@dataclass
class UnclaimableSync:
    """Outcome of resyncing a row whose single claim failed simulation.

    `unavailable` means the response carried no usable onchain state. Otherwise `channel` is
    the resynced row, or None when the stored row was newer than the snapshot or is missing.
    """

    unavailable: bool = False
    channel: Channel | None = None


def sync_unclaimable_channel(
    storage: ChannelStorage,
    claim: VoucherClaim,
    response: SettleResponse,
    network: str,
    *,
    claim_started_at: int | None = None,
) -> UnclaimableSync:
    """Write the onchain state returned with a failed single-claim simulation onto the row.

    Claim selection then caps or skips the row on later runs.
    """
    if (
        isinstance(response.extra, dict)
        and "channelState" in response.extra
        and response.extra["channelState"] is not None
        and not isinstance(response.extra["channelState"], dict)
    ):
        raise ValueError("invalid channelState")
    channel_state = read_channel_state_extra(response.extra)
    if channel_state is None:
        return UnclaimableSync(unavailable=True)
    balance = _parse_optional_uint_string(channel_state, "balance")
    total_claimed = _parse_optional_uint_string(channel_state, "totalClaimed")
    if balance is None or total_claimed is None:
        return UnclaimableSync(unavailable=True)
    withdraw_requested_at = _parse_optional_uint_number(channel_state, "withdrawRequestedAt")
    refund_nonce = _parse_optional_uint_number(channel_state, "refundNonce")
    synced_at = claim_started_at if claim_started_at is not None else now_ms()
    applied = False

    def update(current: Channel | None) -> Channel | None:
        nonlocal applied
        applied = False
        if current is None:
            return current
        if (refund_nonce is not None and refund_nonce < current.refund_nonce) or (
            current.onchain_synced_at is not None and current.onchain_synced_at > synced_at
        ):
            return current
        next_ch = current.copy()
        next_ch.balance = balance
        next_ch.total_claimed = str(max(int(current.total_claimed), int(total_claimed)))
        if withdraw_requested_at is not None:
            next_ch.withdraw_requested_at = withdraw_requested_at
        if refund_nonce is not None:
            next_ch.refund_nonce = max(current.refund_nonce, refund_nonce)
        next_ch.onchain_synced_at = synced_at
        applied = True
        return next_ch

    result = storage.update_channel(compute_channel_id(claim.channel, network), update)
    return UnclaimableSync(
        channel=result.channel if applied and result.status == "updated" else None
    )


# How long a row is skipped after its claim failed with no onchain state to resync from.
CLAIM_QUARANTINE_MS = 5 * 60 * 1000


class ClaimQuarantine:
    """Skips rows in claim runs for a while after a failed claim with nothing to resync from.

    An entry lapses on expiry or when the row changes. Rows with a pending withdrawal are never
    quarantined. Entries are in memory only, so a restart forgets them.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: dict[str, tuple[int, str, int | None]] = {}

    def add(self, storage: ChannelStorage, claim: VoucherClaim, network: str) -> None:
        channel_id = compute_channel_id(claim.channel, network)
        row = storage.get(channel_id)
        if row is None or row.withdraw_requested_at != 0:
            return
        with self._lock:
            self._entries[channel_id.lower()] = (
                now_ms() + CLAIM_QUARANTINE_MS,
                row.charged_cumulative_amount,
                row.onchain_synced_at,
            )

    def filter(self, channels: list[Channel]) -> list[Channel]:
        now = now_ms()
        out: list[Channel] = []
        with self._lock:
            for c in channels:
                key = c.channel_id.lower()
                entry = self._entries.get(key)
                if entry is None:
                    out.append(c)
                    continue
                until, charged, synced_at = entry
                if (
                    now >= until
                    or c.withdraw_requested_at != 0
                    or c.charged_cumulative_amount != charged
                    or c.onchain_synced_at != synced_at
                ):
                    del self._entries[key]
                    out.append(c)
        return out


def build_refund_claims(channel: Channel) -> list[VoucherClaim]:
    if int(channel.charged_cumulative_amount) <= int(channel.total_claimed):
        return []
    return [
        VoucherClaim(
            channel=channel.channel_config,
            max_claimable_amount=channel.signed_max_claimable,
            signature=channel.signature,
            total_claimed=channel.charged_cumulative_amount,
        )
    ]


def build_payment_requirements(
    receiver: str,
    token: str,
    network: str,
    *,
    receiver_authorizer: str | None = None,
) -> PaymentRequirements:
    extra: dict[str, Any] = {}
    if receiver_authorizer:
        extra["receiverAuthorizer"] = receiver_authorizer
    return PaymentRequirements(
        scheme=SCHEME_BATCH_SETTLEMENT,
        network=network,
        asset=token,
        amount="0",
        pay_to=receiver,
        max_timeout_seconds=0,
        extra=extra,
    )


def build_settle_payment_payload(
    requirements: PaymentRequirements, receiver: str, token: str
) -> PaymentPayload:
    return PaymentPayload(
        x402_version=2,
        payload={"type": "settle", "receiver": receiver, "token": token},
        accepted=requirements,
    )


def build_claim_payment_payload(
    claims: list[VoucherClaim],
    requirements: PaymentRequirements,
    claim_authorizer_signature: str | None,
) -> PaymentPayload:
    inner_payload: dict[str, Any] = {
        "type": "claim",
        "claims": [c.to_dict() for c in claims],
    }
    if claim_authorizer_signature is not None:
        inner_payload["claimAuthorizerSignature"] = claim_authorizer_signature
    return PaymentPayload(x402_version=2, payload=inner_payload, accepted=requirements)


def build_refund_payment_payload(
    target: Channel,
    claims: list[VoucherClaim],
    requirements: PaymentRequirements,
    refund_amount: str,
    nonce: str,
    refund_authorizer_signature: str | None,
    claim_authorizer_signature: str | None,
) -> PaymentPayload:
    inner_payload: dict[str, Any] = {
        "type": "refund",
        "channelConfig": target.channel_config.to_dict(),
        "voucher": {
            "channelId": target.channel_id,
            "maxClaimableAmount": target.signed_max_claimable,
            "signature": target.signature,
        },
        "amount": refund_amount,
        "refundNonce": nonce,
        "claims": [c.to_dict() for c in claims],
    }
    if refund_authorizer_signature is not None:
        inner_payload["refundAuthorizerSignature"] = refund_authorizer_signature
    if claim_authorizer_signature is not None:
        inner_payload["claimAuthorizerSignature"] = claim_authorizer_signature
    return PaymentPayload(x402_version=2, payload=inner_payload, accepted=requirements)


def get_idle_channels_for_refund(
    channels: list[Channel], idle_secs: int, lock: ChannelLockStorage | None
) -> list[Channel]:
    """Idle channels that still have escrow, skipping live admission locks."""
    now = now_ms()
    idle_ms = idle_secs * 1000
    out: list[Channel] = []
    for c in channels:
        if int(c.balance) == 0:
            continue
        if channel_is_held(lock, c.channel_id):
            continue
        if now - c.last_request_timestamp < idle_ms:
            continue
        out.append(c)
    return out


__all__ = [
    "AUTO_JOB_PRIORITY",
    "AutoJob",
    "AutoSettlementConfig",
    "AutoSettlementContext",
    "BatchClaimError",
    "ChannelManagerConfig",
    "ChannelManagerConfigSync",
    "ClaimChannelSelector",
    "ClaimChannelSelectorSync",
    "ClaimOptions",
    "ClaimQuarantine",
    "ClaimRejectedError",
    "ClaimResult",
    "RefundChannelSelector",
    "RefundChannelSelectorSync",
    "RefundResult",
    "SettleResult",
    "ShouldSettleSelector",
    "build_claim_payment_payload",
    "build_payment_requirements",
    "build_refund_claims",
    "build_refund_payment_payload",
    "build_settle_payment_payload",
    "filter_in_network",
    "format_facilitator_failure",
    "get_claimable_vouchers_from_channels",
    "assert_refund_allowed",
    "channel_is_held",
    "get_idle_channels_for_refund",
    "has_refundable_balance",
    "is_claim_simulation_failure",
    "normalize_settle_error",
    "now_ms",
    "sync_unclaimable_channel",
    "UnclaimableSync",
]
