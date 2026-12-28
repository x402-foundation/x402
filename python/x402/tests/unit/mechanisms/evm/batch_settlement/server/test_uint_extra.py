"""Canonical parsing of facilitator-reported uint values (``totalClaimed``) on the server."""

from __future__ import annotations

import pytest

try:
    from x402.mechanisms.evm.batch_settlement.errors import ERR_REFUND_PAYLOAD
    from x402.mechanisms.evm.batch_settlement.server.utils import (
        RefundSettlementSnapshot,
        parse_refund_settlement_snapshot,
        read_extra_uint_string,
    )
except ImportError:
    pytest.skip("batch_settlement requires evm extras", allow_module_level=True)

MAX_SAFE_INTEGER = 2**53 - 1


def _read(value):
    return read_extra_uint_string({"totalClaimed": value}, "totalClaimed")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("0", "0"),
        ("500", "500"),
        ("340282366920938463463374607431768211455", "340282366920938463463374607431768211455"),
        (0, "0"),
        (500, "500"),
        (MAX_SAFE_INTEGER, str(MAX_SAFE_INTEGER)),
    ],
)
def test_accepts_canonical_values(value, expected):
    assert _read(value) == expected


@pytest.mark.parametrize(
    "value",
    [
        "007",
        "00",
        "+5",
        "-1",
        "-0",
        "",
        " 5",
        "5\n",
        "1.5",
        "٣",
        MAX_SAFE_INTEGER + 1,
        10**30,
        -1,
        1.5,
        True,
        False,
        None,
    ],
)
def test_rejects_non_canonical_values(value):
    assert _read(value) is None


def test_rejects_missing_key():
    assert read_extra_uint_string({}, "totalClaimed") is None


class TestRefundSettlementSnapshot:
    def test_omitted_channel_state_keeps_stored_channel(self):
        assert parse_refund_settlement_snapshot(None) is None
        assert parse_refund_settlement_snapshot({}) is None

    def test_omitted_fields_stay_none(self):
        snapshot = parse_refund_settlement_snapshot(
            {"channelState": {"channelId": "0x" + "11" * 32, "totalClaimed": "5"}}
        )
        assert snapshot == RefundSettlementSnapshot(total_claimed="5")

    def test_all_fields_parse(self):
        snapshot = parse_refund_settlement_snapshot(
            {
                "channelState": {
                    "balance": "10",
                    "totalClaimed": "5",
                    "withdrawRequestedAt": 7,
                    "refundNonce": "3",
                }
            }
        )
        assert snapshot == RefundSettlementSnapshot(
            balance="10", total_claimed="5", withdraw_requested_at=7, refund_nonce=3
        )

    @pytest.mark.parametrize(
        "channel_state",
        [
            "not-an-object",
            {"balance": "007"},
            {"totalClaimed": -1},
            {"withdrawRequestedAt": MAX_SAFE_INTEGER + 1},
            {"refundNonce": "1.5"},
        ],
    )
    def test_malformed_field_raises_refund_payload(self, channel_state):
        with pytest.raises(ValueError, match=ERR_REFUND_PAYLOAD):
            parse_refund_settlement_snapshot({"channelState": channel_state})
