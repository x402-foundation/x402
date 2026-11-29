"""Claim charge counts carried in ERC-8021 settlement metadata (``m``).

``m = {"x402ChargeCounts": [c0, c1, ...]}`` has one unsigned integer per claim row,
across all ``claim`` / ``claimWithSignature`` legs in call order. ``ci`` is the
unattested delta for that row, not a lifetime total.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

CHARGE_COUNTS_METADATA_KEY = "x402ChargeCounts"

# Settlement metadata carrying one charge-count delta per claim row.
ChargeCountsMetadata = Mapping[str, Any]

_MAX_SAFE_INTEGER = 2**53 - 1


def charge_counts_metadata(counts: Sequence[int]) -> dict[str, list[int]] | None:
    """Build the ``m`` metadata for a claim transaction, or None when there are no rows."""
    if len(counts) == 0:
        return None
    return {CHARGE_COUNTS_METADATA_KEY: [int(count) for count in counts]}


def parse_charge_counts_metadata(metadata: ChargeCountsMetadata | None) -> list[int] | None:
    """Read the charge counts from a parsed ERC-8021 ``m`` field.

    Accepts non-negative integers (CBOR unsigned integers decode to arbitrary-size
    ints) and non-negative integral floats up to ``2**53 - 1``.

    Returns:
        Counts in claim-row order, or None when absent or malformed.
    """
    if metadata is None:
        return None
    value = metadata.get(CHARGE_COUNTS_METADATA_KEY)
    if not isinstance(value, list):
        return None

    counts: list[int] = []
    for entry in value:
        if isinstance(entry, bool):
            return None
        if isinstance(entry, int) and entry >= 0:
            counts.append(entry)
        elif isinstance(entry, float) and entry.is_integer() and 0 <= entry <= _MAX_SAFE_INTEGER:
            counts.append(int(entry))
        else:
            return None
    return counts


__all__ = [
    "CHARGE_COUNTS_METADATA_KEY",
    "ChargeCountsMetadata",
    "charge_counts_metadata",
    "parse_charge_counts_metadata",
]
