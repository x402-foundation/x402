"""Signer-independent decoding of x402BatchSettlement receipt events.

Only logs emitted by the batch-settlement contract are decoded, so an unrelated
contract in the same transaction cannot forge an event for a channel.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

try:
    from eth_abi import decode as abi_decode
    from eth_utils import event_abi_to_log_topic
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from .abi import BATCH_SETTLEMENT_ABI
from .constants import BATCH_SETTLEMENT_ADDRESS


@dataclass(frozen=True)
class DepositedEvent:
    channel_id: str
    sender: str
    amount: int
    new_balance: int


@dataclass(frozen=True)
class RefundedEvent:
    channel_id: str
    sender: str
    amount: int


@dataclass(frozen=True)
class ClaimedEvent:
    channel_id: str
    sender: str
    claim_amount: int
    new_total_claimed: int


@dataclass(frozen=True)
class ChannelClosedEvent:
    channel_id: str


BatchSettlementEvent = DepositedEvent | RefundedEvent | ClaimedEvent | ChannelClosedEvent


def _event_topic(name: str) -> bytes:
    abi = next(
        item
        for item in BATCH_SETTLEMENT_ABI
        if item.get("type") == "event" and item["name"] == name
    )
    return bytes(event_abi_to_log_topic(abi))


_TOPIC_DEPOSITED = _event_topic("Deposited")
_TOPIC_REFUNDED = _event_topic("Refunded")
_TOPIC_CLAIMED = _event_topic("Claimed")
_TOPIC_CHANNEL_CLOSED = _event_topic("ChannelClosed")


def _field(log: Any, name: str) -> Any:
    if isinstance(log, dict):
        return log.get(name)
    return getattr(log, name, None)


def _to_bytes(value: Any) -> bytes:
    if isinstance(value, bytes | bytearray):
        return bytes(value)
    if isinstance(value, str):
        return bytes.fromhex(value.removeprefix("0x"))
    raise TypeError("unsupported log field encoding")


def _topic_hex(topic: bytes) -> str:
    return "0x" + topic.hex()


def _topic_address(topic: bytes) -> str:
    return "0x" + topic[-20:].hex()


def _decode_log(log: Any) -> BatchSettlementEvent | None:
    topics = [_to_bytes(t) for t in (_field(log, "topics") or [])]
    if not topics:
        return None
    data = _to_bytes(_field(log, "data") or b"")
    sig = topics[0]
    if sig == _TOPIC_DEPOSITED and len(topics) == 3:
        amount, new_balance = abi_decode(["uint128", "uint128"], data)
        return DepositedEvent(
            _topic_hex(topics[1]), _topic_address(topics[2]), int(amount), int(new_balance)
        )
    if sig == _TOPIC_REFUNDED and len(topics) == 3:
        (amount,) = abi_decode(["uint128"], data)
        return RefundedEvent(_topic_hex(topics[1]), _topic_address(topics[2]), int(amount))
    if sig == _TOPIC_CLAIMED and len(topics) == 3:
        claim_amount, new_total = abi_decode(["uint128", "uint128"], data)
        return ClaimedEvent(
            _topic_hex(topics[1]), _topic_address(topics[2]), int(claim_amount), int(new_total)
        )
    if sig == _TOPIC_CHANNEL_CLOSED and len(topics) == 2:
        return ChannelClosedEvent(_topic_hex(topics[1]))
    return None


def decode_batch_settlement_events(logs: Iterable[Any] | None) -> list[BatchSettlementEvent]:
    """Decode the contract's channel events in log order; undecodable logs are skipped."""
    contract = BATCH_SETTLEMENT_ADDRESS.lower()
    events: list[BatchSettlementEvent] = []
    for log in logs or []:
        address = _field(log, "address")
        if not isinstance(address, str) or address.lower() != contract:
            continue
        try:
            event = _decode_log(log)
        except Exception:
            continue
        if event is not None:
            events.append(event)
    return events


def find_channel_events(logs: Iterable[Any] | None, channel_id: str) -> list[BatchSettlementEvent]:
    """Return the contract's events for ``channel_id``, in log order."""
    target = channel_id.lower()
    return [e for e in decode_batch_settlement_events(logs) if e.channel_id.lower() == target]


__all__ = [
    "BatchSettlementEvent",
    "ChannelClosedEvent",
    "ClaimedEvent",
    "DepositedEvent",
    "RefundedEvent",
    "decode_batch_settlement_events",
    "find_channel_events",
]
