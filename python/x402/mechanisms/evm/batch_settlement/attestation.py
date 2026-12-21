"""Decoded claim attestation for batch-settlement transactions.

Given full transaction input, the parsed ERC-8021 ``m`` metadata, receipt logs, and
the settlement network, joins the attested ``x402ChargeCounts`` to channels.

The join is a row join: claim rows are ABI-decoded from the calldata (unwrapping
``multicall``), each row's ``channelId`` is recomputed, and the row is matched to the
``Claimed`` event of the same ``channelId``. Counts are never paired with logs by
position, so a no-op row cannot shift attribution onto other channels.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any

try:
    from eth_abi import decode as abi_decode
    from eth_utils import function_abi_to_4byte_selector, to_checksum_address
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from .abi import BATCH_SETTLEMENT_ABI
from .charge_counts import ChargeCountsMetadata, parse_charge_counts_metadata
from .receipt_events import ClaimedEvent, decode_batch_settlement_events
from .types import ChannelConfig
from .utils import compute_channel_id


def _abi_type(entry: dict[str, Any]) -> str:
    typ = entry["type"]
    if typ.startswith("tuple"):
        inner = ",".join(_abi_type(c) for c in entry["components"])
        return f"({inner}){typ[len('tuple') :]}"
    return typ


_FUNCTIONS: dict[bytes, tuple[str, list[str]]] = {
    bytes(function_abi_to_4byte_selector(item)): (
        item["name"],
        [_abi_type(i) for i in item["inputs"]],
    )
    for item in BATCH_SETTLEMENT_ABI
    if item.get("type") == "function"
}


def claim_key(channel_id: str, total_claimed: int | str) -> str:
    """Key an applied row shares with its ``Claimed`` event (``totalClaimed`` == ``newTotalClaimed``)."""
    return f"{channel_id.lower()}:{int(total_claimed)}"


@dataclass(frozen=True)
class ClaimAttestationRow:
    """One claim row joined to its onchain ``Claimed`` event.

    A row without the event was a no-op and carries only ``channel_id``.
    ``charge_count`` is absent when ``m`` has no valid counts for this calldata or
    the event sender is untrusted.
    """

    channel_id: str
    claimed: bool
    claim_amount: str | None = None
    new_total_claimed: str | None = None
    charge_count: str | None = None


@dataclass(frozen=True)
class ClaimAttestation:
    """Decoded attestation for a settlement transaction."""

    function_name: str
    channels: list[ClaimAttestationRow] | None
    charge_counts: list[int] | None = None


def _decode_call(calldata: bytes) -> tuple[str, tuple[Any, ...]] | None:
    if len(calldata) < 4:
        return None
    fn = _FUNCTIONS.get(calldata[:4])
    if fn is None:
        return None
    name, types = fn
    try:
        return name, tuple(abi_decode(types, calldata[4:]))
    except Exception:
        return None


def _collect_claim_rows(calldata: bytes) -> list[tuple[Any, ...]] | None:
    decoded = _decode_call(calldata)
    if decoded is None:
        return None
    name, args = decoded
    if name in ("claim", "claimWithSignature"):
        return list(args[0])
    if name == "multicall":
        rows: list[tuple[Any, ...]] = []
        for inner in args[0]:
            inner_rows = _collect_claim_rows(bytes(inner))
            if inner_rows is None:
                return None
            rows.extend(inner_rows)
        return rows
    return []


def _row_channel_id(row: tuple[Any, ...], network: str) -> str:
    voucher, _signature, _total = row
    channel, _max_claimable = voucher
    payer, payer_authorizer, receiver, receiver_authorizer, token, withdraw_delay, salt = channel
    config = ChannelConfig(
        payer=to_checksum_address(payer),
        payer_authorizer=to_checksum_address(payer_authorizer),
        receiver=to_checksum_address(receiver),
        receiver_authorizer=to_checksum_address(receiver_authorizer),
        token=to_checksum_address(token),
        withdraw_delay=int(withdraw_delay),
        salt="0x" + bytes(salt).hex(),
    )
    return compute_channel_id(config, network)


def _claimed_events(receipt_logs: Iterable[Any] | None) -> list[ClaimedEvent]:
    return [e for e in decode_batch_settlement_events(receipt_logs) if isinstance(e, ClaimedEvent)]


def claimed_row_keys_from_logs(receipt_logs: Iterable[Any] | None) -> set[str]:
    """Return the :func:`claim_key` of every ``Claimed`` event emitted by the contract."""
    return {claim_key(e.channel_id, e.new_total_claimed) for e in _claimed_events(receipt_logs)}


def decode_claim_attestation(
    calldata: str | bytes,
    receipt_logs: Iterable[Any] | None,
    network: str,
    metadata: ChargeCountsMetadata | None = None,
    trusted_senders: Sequence[str] | None = None,
) -> ClaimAttestation:
    """Decode claim attestation from transaction input, parsed ``m``, and receipt logs.

    Rows are joined to ``Claimed`` events by ``(channelId, totalClaimed)``; each event
    matches at most one row. Counts whose length differs from the number of claim
    rows are ignored. With ``trusted_senders``, ``charge_count`` is attributed only
    for rows whose ``Claimed.sender`` is in that list.

    Never raises: undecodable input yields ``ClaimAttestation("unknown", None)``.
    """
    try:
        raw = bytes.fromhex(calldata.removeprefix("0x")) if isinstance(calldata, str) else calldata
    except ValueError:
        return ClaimAttestation(function_name="unknown", channels=None)
    decoded = _decode_call(raw)
    if decoded is None:
        return ClaimAttestation(function_name="unknown", channels=None)
    function_name = decoded[0]

    rows = _collect_claim_rows(raw)
    if not rows:
        return ClaimAttestation(function_name=function_name, channels=None)

    parsed_counts = parse_charge_counts_metadata(metadata)
    charge_counts = (
        parsed_counts if parsed_counts is not None and len(parsed_counts) == len(rows) else None
    )
    claimed = {
        claim_key(e.channel_id, e.new_total_claimed): e for e in _claimed_events(receipt_logs)
    }
    trusted = [s.lower() for s in trusted_senders] if trusted_senders is not None else None

    channels: list[ClaimAttestationRow] = []
    for index, row in enumerate(rows):
        channel_id = _row_channel_id(row, network)
        key = claim_key(channel_id, int(row[2]))
        event = claimed.pop(key, None)
        if event is None:
            channels.append(ClaimAttestationRow(channel_id=channel_id, claimed=False))
            continue
        sender_trusted = trusted is None or event.sender.lower() in trusted
        channels.append(
            ClaimAttestationRow(
                channel_id=channel_id,
                claimed=True,
                claim_amount=str(event.claim_amount),
                new_total_claimed=str(event.new_total_claimed),
                charge_count=(
                    str(charge_counts[index]) if sender_trusted and charge_counts else None
                ),
            )
        )

    return ClaimAttestation(
        function_name=function_name, channels=channels, charge_counts=charge_counts
    )


__all__ = [
    "ClaimAttestation",
    "ClaimAttestationRow",
    "claim_key",
    "claimed_row_keys_from_logs",
    "decode_claim_attestation",
]
