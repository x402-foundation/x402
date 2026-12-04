"""Helpers for reading batch-settlement-specific extra fields from responses."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

from ..errors import ERR_REFUND_PAYLOAD

_CANONICAL_UINT_RE = re.compile(r"0|[1-9][0-9]*")

# Largest integer a JSON number can carry losslessly (2^53 - 1); bounds the numeric fallback when
# reading facilitator-reported uint values so every SDK applies the same rule.
_MAX_SAFE_INTEGER = 2**53 - 1


def read_channel_state_extra(extra: Mapping[str, Any] | None) -> dict[str, Any] | None:
    """Return the nested `channelState` dict from settle/verify response extras."""
    if not extra:
        return None
    value = extra.get("channelState")
    if isinstance(value, dict):
        return value
    return None


def read_extra_string(extra: Mapping[str, Any] | None, key: str, fallback: str) -> str:
    if not extra:
        return fallback
    value = extra.get(key)
    if isinstance(value, str):
        return value
    if isinstance(value, int):
        return str(value)
    return fallback


def read_extra_number(extra: Mapping[str, Any] | None, key: str, fallback: int) -> int:
    if not extra:
        return fallback
    value = extra.get(key)
    if isinstance(value, int) and not isinstance(value, bool):
        return value
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            return fallback
    return fallback


def read_extra_uint_string(extra: Mapping[str, Any] | None, key: str) -> str | None:
    """Strictly read a non-negative integer (as a decimal string) from ``extra``.

    Canonical rule shared across SDKs: a plain decimal string with no leading zeros (``"0"`` is
    the only string starting with ``0``), or a JSON number that is a non-negative safe integer.
    """
    if not extra:
        return None
    value = extra.get(key)
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return str(value) if 0 <= value <= _MAX_SAFE_INTEGER else None
    if isinstance(value, str) and value.isascii() and _CANONICAL_UINT_RE.fullmatch(value):
        return value
    return None


@dataclass
class RefundSettlementSnapshot:
    """Validated settle ``channelState``; ``None`` fields were omitted by the facilitator."""

    balance: str | None = None
    total_claimed: str | None = None
    withdraw_requested_at: int | None = None
    refund_nonce: int | None = None


def parse_refund_settlement_snapshot(
    extra: Mapping[str, Any] | None,
) -> RefundSettlementSnapshot | None:
    """Parse a settle ``channelState`` object.

    An omitted object returns ``None`` so the caller keeps the stored channel. A present field
    that is not a canonical non-negative integer raises ``ERR_REFUND_PAYLOAD``.
    """
    if extra is None or "channelState" not in extra:
        return None
    channel_state = read_channel_state_extra(extra)
    if channel_state is None:
        raise ValueError(ERR_REFUND_PAYLOAD)
    return RefundSettlementSnapshot(
        balance=_require_canonical_uint(channel_state, "balance"),
        total_claimed=_require_canonical_uint(channel_state, "totalClaimed"),
        withdraw_requested_at=_require_canonical_count(channel_state, "withdrawRequestedAt"),
        refund_nonce=_require_canonical_count(channel_state, "refundNonce"),
    )


def _require_canonical_uint(extra: Mapping[str, Any], key: str) -> str | None:
    if key not in extra:
        return None
    parsed = read_extra_uint_string(extra, key)
    if parsed is None:
        raise ValueError(ERR_REFUND_PAYLOAD)
    return parsed


def _require_canonical_count(extra: Mapping[str, Any], key: str) -> int | None:
    parsed = _require_canonical_uint(extra, key)
    if parsed is None:
        return None
    value = int(parsed)
    if value > _MAX_SAFE_INTEGER:
        raise ValueError(ERR_REFUND_PAYLOAD)
    return value


__all__ = [
    "RefundSettlementSnapshot",
    "parse_refund_settlement_snapshot",
    "read_channel_state_extra",
    "read_extra_number",
    "read_extra_string",
    "read_extra_uint_string",
]
