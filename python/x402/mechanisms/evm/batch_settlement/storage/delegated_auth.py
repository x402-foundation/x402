"""Delegated caller-identity bindings and the in-memory backend."""

from __future__ import annotations

import threading
from dataclasses import dataclass, replace
from typing import Protocol, runtime_checkable


@dataclass
class DelegatedAuthBinding:
    """Deposit-time caller identity bound to a channel.

    Later delegated verify and settle steps are correlated to the same service through it.
    """

    channel_id: str
    network: str
    caller_identity: str
    receiver: str
    open_token: str = ""
    """Identifies the deposit that created the binding. ``get`` does not return it."""


class DelegatedAuthIdentityConflictError(Exception):
    """Raised by ``bind`` when a different identity already owns the ``(channel_id, network)`` key."""

    def __init__(self) -> None:
        super().__init__("delegated auth binding already exists for a different identity")


class DelegatedAuthStore(Protocol):
    """Persists delegated caller-identity bindings for batch-settlement channels.

    The SDK removes a binding only through ``revert_bind``, after the deposit that created it
    definitively failed. ``bind`` must be durable and atomic across replicas: once it returns,
    a later ``get`` sees the row, and two concurrent binds for one key resolve to a single
    first writer. The facilitator does not broadcast a deposit before ``bind`` returns.
    """

    def bind(self, binding: DelegatedAuthBinding) -> bool:
        """First-writer-wins insert. Returns ``True`` only when this call inserted the row.

        The same identity on an existing row returns ``False`` and clears its open token. A
        different identity raises :class:`DelegatedAuthIdentityConflictError` and leaves the
        row untouched.
        """
        ...

    def get(self, channel_id: str, network: str) -> DelegatedAuthBinding | None:
        """Return a copy of the stored binding without ``open_token``, or ``None`` when absent."""
        ...

    def revert_bind(self, channel_id: str, network: str, open_token: str) -> None:
        """Delete the binding only when ``open_token`` is non-empty and matches the stored token."""
        ...


@runtime_checkable
class DelegatedAuthBatchGetter(Protocol):
    """Optional batch lookup a :class:`DelegatedAuthStore` may implement.

    It fetches many bindings in one round-trip. The result must contain every requested
    channel that has a stored binding: an omitted entry is treated as unbound, exactly like
    ``get`` returning ``None``. Channels without a binding may be omitted. Callers match the
    returned keys case-insensitively.
    """

    def get_many(self, channel_ids: list[str], network: str) -> dict[str, DelegatedAuthBinding]:
        """Return copies of the stored bindings without ``open_token``."""
        ...


def _binding_key(channel_id: str, network: str) -> str:
    return f"{network}:{channel_id.lower()}"


class InMemoryDelegatedAuthStore:
    """Volatile :class:`DelegatedAuthStore`.

    A multi-replica facilitator must inject a shared durable implementation; a lost binding
    fails closed.
    """

    def __init__(self) -> None:
        self._bindings: dict[str, DelegatedAuthBinding] = {}
        self._lock = threading.Lock()

    def bind(self, binding: DelegatedAuthBinding) -> bool:
        key = _binding_key(binding.channel_id, binding.network)
        with self._lock:
            existing = self._bindings.get(key)
            if existing is None:
                self._bindings[key] = replace(binding)
                return True
            if existing.caller_identity != binding.caller_identity:
                raise DelegatedAuthIdentityConflictError()
            self._bindings[key] = replace(existing, open_token="")
            return False

    def get(self, channel_id: str, network: str) -> DelegatedAuthBinding | None:
        with self._lock:
            existing = self._bindings.get(_binding_key(channel_id, network))
            return replace(existing, open_token="") if existing is not None else None

    def get_many(self, channel_ids: list[str], network: str) -> dict[str, DelegatedAuthBinding]:
        result: dict[str, DelegatedAuthBinding] = {}
        with self._lock:
            for channel_id in channel_ids:
                existing = self._bindings.get(_binding_key(channel_id, network))
                if existing is not None:
                    result[channel_id.lower()] = replace(existing, open_token="")
        return result

    def revert_bind(self, channel_id: str, network: str, open_token: str) -> None:
        if not open_token:
            return
        key = _binding_key(channel_id, network)
        with self._lock:
            existing = self._bindings.get(key)
            if existing is not None and existing.open_token == open_token:
                del self._bindings[key]


__all__ = [
    "DelegatedAuthBatchGetter",
    "DelegatedAuthBinding",
    "DelegatedAuthIdentityConflictError",
    "DelegatedAuthStore",
    "InMemoryDelegatedAuthStore",
]
