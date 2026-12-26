"""Receipt event decoding must accept the log shape web3.py receipts carry."""

from __future__ import annotations

import pytest

try:
    from eth_abi import encode
    from eth_utils import event_abi_to_log_topic, to_checksum_address
    from hexbytes import HexBytes

    from x402.mechanisms.evm.batch_settlement.abi import BATCH_SETTLEMENT_ABI
    from x402.mechanisms.evm.batch_settlement.constants import BATCH_SETTLEMENT_ADDRESS
    from x402.mechanisms.evm.batch_settlement.receipt_events import (
        ChannelClosedEvent,
        ClaimedEvent,
        DepositedEvent,
        RefundedEvent,
        decode_batch_settlement_events,
        find_channel_events,
    )

    from ..receipt_logs import (
        channel_closed_log,
        claimed_log,
        deposited_log,
        refunded_log,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)


SENDER = "0x" + "aa" * 20
CHANNEL_ID = "0x" + "11" * 32


def _addr_topic(addr: str) -> HexBytes:
    return HexBytes("0x" + addr[2:].lower().rjust(64, "0"))


def _web3_refunded_log(amount: int) -> dict:
    refunded_abi = next(item for item in BATCH_SETTLEMENT_ABI if item.get("name") == "Refunded")
    return {
        "address": to_checksum_address(BATCH_SETTLEMENT_ADDRESS),
        "topics": [
            HexBytes(event_abi_to_log_topic(refunded_abi)),
            HexBytes(CHANNEL_ID),
            _addr_topic(SENDER),
        ],
        "data": "0x" + encode(["uint128"], [amount]).hex(),
        "logIndex": 0,
        "transactionIndex": 0,
        "transactionHash": HexBytes("0x" + "ab" * 32),
        "blockHash": HexBytes("0x" + "cd" * 32),
        "blockNumber": 1,
    }


def test_decodes_web3_shaped_refunded_log():
    events = find_channel_events([_web3_refunded_log(9000)], CHANNEL_ID)
    assert events == [RefundedEvent(CHANNEL_ID, SENDER, 9000)]


def test_decodes_every_channel_event_in_log_order():
    logs = [
        claimed_log(CHANNEL_ID, 5, 15),
        deposited_log(CHANNEL_ID, 100, 300),
        refunded_log(CHANNEL_ID, 40),
        channel_closed_log(CHANNEL_ID),
    ]
    events = decode_batch_settlement_events(logs)
    assert [type(e) for e in events] == [
        ClaimedEvent,
        DepositedEvent,
        RefundedEvent,
        ChannelClosedEvent,
    ]
    assert events[0].new_total_claimed == 15
    assert events[1].new_balance == 300


def test_skips_logs_from_other_contracts_and_channels():
    logs = [
        refunded_log(CHANNEL_ID, 1, address="0x" + "99" * 20),
        refunded_log("0x" + "22" * 32, 2),
        refunded_log(CHANNEL_ID.upper().replace("0X", "0x"), 3),
    ]
    events = find_channel_events(logs, CHANNEL_ID)
    assert [e.amount for e in events if isinstance(e, RefundedEvent)] == [3]


def test_undecodable_and_missing_logs_are_ignored():
    malformed = {"address": BATCH_SETTLEMENT_ADDRESS, "topics": [], "data": b""}
    bad_data = deposited_log(CHANNEL_ID, 1, 1)
    bad_data["data"] = b"\x01"
    assert decode_batch_settlement_events([malformed, bad_data]) == []
    assert decode_batch_settlement_events(None) == []
