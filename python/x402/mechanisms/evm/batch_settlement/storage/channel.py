"""Channel record, channel storage protocols, and the in-memory backend."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Any, Literal, Protocol, runtime_checkable

from ..types import ChannelConfig
from ..utils import normalize_channel_id


@dataclass
class Channel:
    """Channel record persisted by a voucher store or a managed replica."""

    channel_id: str
    channel_config: ChannelConfig
    network: str | None = None
    charged_cumulative_amount: str = "0"
    signed_max_claimable: str = "0"
    signature: str = "0x"
    balance: str = "0"
    total_claimed: str = "0"
    withdraw_requested_at: int = 0
    refund_nonce: int = 0
    onchain_synced_at: int | None = None
    last_request_timestamp: int = 0

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "channelId": self.channel_id,
            "channelConfig": self.channel_config.to_dict(),
            "chargedCumulativeAmount": self.charged_cumulative_amount,
            "signedMaxClaimable": self.signed_max_claimable,
            "signature": self.signature,
            "balance": self.balance,
            "totalClaimed": self.total_claimed,
            "withdrawRequestedAt": self.withdraw_requested_at,
            "refundNonce": self.refund_nonce,
            "lastRequestTimestamp": self.last_request_timestamp,
        }
        if self.network is not None:
            out["network"] = self.network
        if self.onchain_synced_at is not None:
            out["onchainSyncedAt"] = self.onchain_synced_at
        return out

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Channel:
        return cls(
            channel_id=data["channelId"],
            channel_config=ChannelConfig.from_dict(data["channelConfig"]),
            network=data.get("network"),
            charged_cumulative_amount=str(data.get("chargedCumulativeAmount", "0")),
            signed_max_claimable=str(data.get("signedMaxClaimable", "0")),
            signature=data.get("signature", "0x"),
            balance=str(data.get("balance", "0")),
            total_claimed=str(data.get("totalClaimed", "0")),
            withdraw_requested_at=int(data.get("withdrawRequestedAt", 0)),
            refund_nonce=int(data.get("refundNonce", 0)),
            onchain_synced_at=int(data["onchainSyncedAt"])
            if data.get("onchainSyncedAt") is not None
            else None,
            last_request_timestamp=int(data.get("lastRequestTimestamp", 0)),
        )

    def copy(self) -> Channel:
        return replace(self)


@dataclass
class ChannelUpdateResult:
    channel: Channel | None
    status: Literal["updated", "unchanged", "deleted", "conflict"]


# A mutation callback receives the current channel (or None) and returns the
# next channel. Returning the same object signals "unchanged"; returning None
# signals delete. Callbacks must be synchronous and deterministic so adapters
# can retry a compare-and-write on a fresher `current`.
ChannelUpdate = Callable[[Channel | None], Channel | None]


class ChannelStorage(Protocol):
    def get(self, channel_id: str) -> Channel | None: ...

    def list(self) -> list[Channel]: ...

    def update_channel(self, channel_id: str, update: ChannelUpdate) -> ChannelUpdateResult:
        """Atomically inspect and mutate a channel record.

        Adapters that cannot apply the mutation after internal retries return
        ``status="conflict"`` instead of raising.
        """
        ...


@runtime_checkable
class ChannelLockStorage(Protocol):
    """Best-effort per-channel admission lock.

    Loss or unavailability degrades to optimistic mode: the durable charge CAS
    still serializes commits.
    """

    def acquire(self, channel_id: str, pending_id: str, ttl_ms: int) -> bool:
        """Set-if-absent with TTL. Expired holds are free."""
        ...

    def release(self, channel_id: str, pending_id: str) -> None:
        """Compare-and-delete: releases only when ``pending_id`` still holds."""
        ...

    def is_held(self, channel_id: str, pending_id: str | None = None) -> bool:
        """Any live hold, or this ``pending_id`` when provided."""
        ...


def is_channel_lock_storage(value: object) -> bool:
    """Return whether ``value`` implements :class:`ChannelLockStorage`."""
    return isinstance(value, ChannelLockStorage)


def rethrow_lock_implementation_error(err: BaseException) -> None:
    """Re-raise lock-store implementation or parse failures so callers fail closed.

    ``TypeError``, ``ValueError`` (including ``json.JSONDecodeError``), ``KeyError``
    and ``AttributeError`` indicate a broken backend or an unreadable hold record.
    Lock I/O failures (``OSError``, timeouts) stay optimistic: callers treat the
    lock as absent and the charge CAS still serializes commits.
    """
    if isinstance(err, (TypeError, ValueError, KeyError, AttributeError)):
        raise err


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class _AdmissionHold:
    pending_id: str
    expires_at: int


class InMemoryChannelStorage:
    """Thread-safe in-memory channel storage and admission-lock store."""

    def __init__(self) -> None:
        self._channels: dict[str, Channel] = {}
        self._global_lock = threading.Lock()
        self._channel_locks: dict[str, threading.Lock] = {}
        self._admission_locks: dict[str, _AdmissionHold] = {}

    def get(self, channel_id: str) -> Channel | None:
        key = normalize_channel_id(channel_id)
        with self._global_lock:
            ch = self._channels.get(key)
            return ch.copy() if ch else None

    def list(self) -> list[Channel]:
        with self._global_lock:
            return sorted((c.copy() for c in self._channels.values()), key=lambda c: c.channel_id)

    def update_channel(self, channel_id: str, update: ChannelUpdate) -> ChannelUpdateResult:
        key = normalize_channel_id(channel_id)
        with self._global_lock:
            lock = self._channel_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._channel_locks[key] = lock

        with lock:
            with self._global_lock:
                current = self._channels.get(key)
                current_snapshot = current.copy() if current else None

            next_ch = update(current_snapshot)

            with self._global_lock:
                if next_ch is current_snapshot:
                    return ChannelUpdateResult(channel=current_snapshot, status="unchanged")
                if next_ch is None:
                    had_value = key in self._channels
                    self._channels.pop(key, None)
                    self._admission_locks.pop(key, None)
                    return ChannelUpdateResult(
                        channel=None,
                        status="deleted" if had_value else "unchanged",
                    )
                self._channels[key] = next_ch.copy()
                return ChannelUpdateResult(channel=next_ch.copy(), status="updated")

    def acquire(self, channel_id: str, pending_id: str, ttl_ms: int) -> bool:
        key = normalize_channel_id(channel_id)
        now = _now_ms()
        with self._global_lock:
            current = self._admission_locks.get(key)
            if current is not None and current.expires_at > now:
                return False
            self._admission_locks[key] = _AdmissionHold(pending_id, now + ttl_ms)
            return True

    def release(self, channel_id: str, pending_id: str) -> None:
        key = normalize_channel_id(channel_id)
        with self._global_lock:
            current = self._admission_locks.get(key)
            if current is not None and current.pending_id == pending_id:
                del self._admission_locks[key]

    def is_held(self, channel_id: str, pending_id: str | None = None) -> bool:
        key = normalize_channel_id(channel_id)
        with self._global_lock:
            current = self._admission_locks.get(key)
            if current is None or current.expires_at <= _now_ms():
                self._admission_locks.pop(key, None)
                return False
            return pending_id is None or current.pending_id == pending_id


def raise_withdraw_requested_at(storage: ChannelStorage, channel_id: str, at: int) -> None:
    """Raise an existing row's ``withdraw_requested_at`` to ``at`` and advance ``onchain_synced_at``.

    Advancing ``onchain_synced_at`` prevents earlier in-flight verify snapshots from clobbering
    the mirrored withdrawal. A missing row, a non-positive ``at``, or an equal or later stored
    value is left unchanged.
    """
    if at <= 0:
        return
    now = _now_ms()

    def update(current: Channel | None) -> Channel | None:
        if current is None or current.withdraw_requested_at >= at:
            return current
        next_ch = current.copy()
        next_ch.withdraw_requested_at = at
        next_ch.onchain_synced_at = max(current.onchain_synced_at or 0, now)
        return next_ch

    storage.update_channel(channel_id, update)


__all__ = [
    "Channel",
    "ChannelLockStorage",
    "ChannelStorage",
    "ChannelUpdate",
    "ChannelUpdateResult",
    "InMemoryChannelStorage",
    "is_channel_lock_storage",
    "raise_withdraw_requested_at",
    "rethrow_lock_implementation_error",
]
