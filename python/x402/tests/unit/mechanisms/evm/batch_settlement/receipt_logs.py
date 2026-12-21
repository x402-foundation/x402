"""Encoded x402BatchSettlement receipt logs for facilitator tests."""

from __future__ import annotations

from eth_abi import encode as abi_encode
from eth_utils import event_abi_to_log_topic

from x402.mechanisms.evm.batch_settlement.abi import BATCH_SETTLEMENT_ABI
from x402.mechanisms.evm.batch_settlement.constants import BATCH_SETTLEMENT_ADDRESS

SENDER = "0x" + "22" * 20


def _topic(name: str) -> bytes:
    abi = next(i for i in BATCH_SETTLEMENT_ABI if i.get("type") == "event" and i["name"] == name)
    return bytes(event_abi_to_log_topic(abi))


def _address_topic(address: str) -> bytes:
    return bytes(12) + bytes.fromhex(address.removeprefix("0x"))


def _log(topics: list[bytes], data: bytes, address: str = BATCH_SETTLEMENT_ADDRESS) -> dict:
    return {"address": address, "topics": topics, "data": data}


def deposited_log(channel_id: str, amount: int, new_balance: int, **kwargs) -> dict:
    return _log(
        [_topic("Deposited"), bytes.fromhex(channel_id[2:]), _address_topic(SENDER)],
        abi_encode(["uint128", "uint128"], [amount, new_balance]),
        **kwargs,
    )


def refunded_log(channel_id: str, amount: int, **kwargs) -> dict:
    return _log(
        [_topic("Refunded"), bytes.fromhex(channel_id[2:]), _address_topic(SENDER)],
        abi_encode(["uint128"], [amount]),
        **kwargs,
    )


def claimed_log(channel_id: str, claim_amount: int, new_total_claimed: int) -> dict:
    return _log(
        [_topic("Claimed"), bytes.fromhex(channel_id[2:]), _address_topic(SENDER)],
        abi_encode(["uint128", "uint128"], [claim_amount, new_total_claimed]),
    )


def channel_closed_log(channel_id: str) -> dict:
    return _log([_topic("ChannelClosed"), bytes.fromhex(channel_id[2:])], b"")
