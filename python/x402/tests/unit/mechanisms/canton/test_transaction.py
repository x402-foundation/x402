"""Decoding of prepared transactions, from hand-encoded messages."""

import pytest

from x402.mechanisms.canton.errors import MalformedPayloadError
from x402.mechanisms.canton.prepared.transaction import (
    MAX_NODES,
    MAX_VALUE_DEPTH,
    PreparedTransaction,
    Value,
    ValueKind,
)
from x402.mechanisms.canton.prepared.wire import Message

from .helpers import CANTON_COIN, SYNCHRONIZER, party


def varint(value: int) -> bytes:
    encoded = b""
    while value > 0x7F:
        encoded += bytes([value & 0x7F | 0x80])
        value >>= 7
    return encoded + bytes([value])


def field(number: int, content: int | str | bytes) -> bytes:
    """Encode a field, an int as a varint and anything else with its length."""
    if isinstance(content, int):
        return varint(number << 3) + varint(content)
    data = content.encode() if isinstance(content, str) else content
    return varint(number << 3 | 2) + varint(len(data)) + data


UNIT = field(ValueKind.UNIT, b"")
IDENTIFIER = field(1, "package") + field(2, "Module") + field(3, "Entity")
METADATA = field(2, field(3, SYNCHRONIZER))


def create(node_id: str, argument: bytes = UNIT) -> bytes:
    content = field(2, "00") + field(4, IDENTIFIER) + field(5, argument)
    return field(1, node_id) + field(1000, field(1, content))


def rollback(node_id: str, *children: str) -> bytes:
    content = b"".join(field(1, child) for child in children)
    return field(1, node_id) + field(1000, field(4, content))


def encode(*nodes: bytes, roots: tuple[str, ...] = ("0",)) -> bytes:
    content = [field(1, "2.1"), *(field(2, root) for root in roots)]
    return field(1, b"".join([*content, *(field(3, node) for node in nodes)])) + METADATA


def decode_value(argument: bytes) -> Value:
    return PreparedTransaction.decode(encode(create("0", argument))).nodes["0"].argument


def nested(depth: int) -> bytes:
    value = UNIT
    for _ in range(depth):
        value = field(ValueKind.OPTIONAL, field(1, value))
    return value


def test_decodes_a_transfer():
    transaction = CANTON_COIN.transaction
    assert transaction.act_as == (CANTON_COIN.payer,)
    assert transaction.synchronizer_id == f"{SYNCHRONIZER}::35-5"
    assert transaction.command_id == "tfpay-4ad7a0df-86a2-4aab-bd3d-2cc67d42ba23"
    assert len(transaction.input_contracts) == 5
    assert [exercise.choice for exercise in transaction.exercises()] == [
        "TransferFactory_Transfer",
        "TransferPreapproval_SendV2",
        "Archive",
    ]


def test_nodes_are_ordered_parents_first():
    data = encode(create("3"), rollback("1", "3", "2"), create("2"), create("0"), roots=("1", "0"))
    assert list(PreparedTransaction.decode(data).nodes) == ["1", "3", "2", "0"]


@pytest.mark.parametrize(
    "data, message",
    [
        (b"", "missing transaction"),
        (field(1, b""), "missing metadata"),
        (encode(create("0")) + METADATA, "given 2 times"),
        (encode(create("0"))[:-1], "past the end"),
        (encode(create("0")) + b"\x0b", "unsupported wire type"),
        (encode(create("0")) + b"\x00\x00", "field number 0"),
        (encode(create("0")) + varint(1 << 32) + b"\x00", "exceeds 32 bits"),
        (encode(create("0")) + b"\x18" + varint(1 << 64), "exceeds 64 bits"),
        (encode(create("0")) + b"\x18" + b"\x80" * 10 + b"\x01", "exceeds 10 bytes"),
        (field(1, field(2, 0)) + METADATA, "unexpected wire type"),
        (field(1, field(1, b"\xff")) + METADATA, "UTF-8"),
        (encode(), "does not exist"),
        (encode(create("0"), roots=("0", "0")), "reached twice"),
        (encode(rollback("0", "1", "1"), create("1")), "reached twice"),
        (encode(rollback("0", "1"), rollback("1", "0")), "reached twice"),
        (encode(create("0"), create("1")), "not reached"),
        (encode(create("0"), create("0")), "used twice"),
        (encode(*[create(str(i)) for i in range(MAX_NODES + 1)]), "more than 256 nodes"),
        (encode(field(1, "0") + field(1001, b"")), "unknown version"),
        (encode(create("0") + field(1001, b"")), "unknown version"),
        (encode(field(1, "0") + field(1000, field(5, b""))), "unknown type"),
        (encode(field(1, "0") + field(1000, field(4, b"") + field(1, b""))), "unknown type"),
        (encode(field(1, "0") + field(1000, field(1, field(5, UNIT)))), "missing template id"),
        (encode(field(1, "0") + field(1000, field(1, field(4, b"")))), "missing create argument"),
    ],
)
def test_refuses_ambiguous_transactions(data, message):
    with pytest.raises(MalformedPayloadError, match=message):
        PreparedTransaction.decode(data)


@pytest.mark.parametrize("node_id", ["", "00", "-1", "a", "٣", "1234567890"])
def test_refuses_node_ids_that_are_not_small_numbers(node_id):
    with pytest.raises(MalformedPayloadError, match="invalid node id"):
        PreparedTransaction.decode(encode(create(node_id), roots=(node_id,)))


@pytest.mark.parametrize(
    "encoded, value",
    [
        (UNIT, Value(ValueKind.UNIT)),
        (field(ValueKind.BOOL, 1), Value(ValueKind.BOOL, number=1)),
        (field(ValueKind.INT64, 3), Value(ValueKind.INT64, number=-2)),
        (field(ValueKind.DATE, (1 << 64) - 1), Value(ValueKind.DATE, number=-1)),
        (b"\x29" + b"\xff" * 8, Value(ValueKind.TIMESTAMP, number=-1)),
        (field(ValueKind.PARTY, "alice"), party("alice")),
        (field(ValueKind.OPTIONAL, b""), Value(ValueKind.OPTIONAL)),
        (
            field(ValueKind.LIST, field(1, UNIT) + field(1, UNIT)),
            Value(ValueKind.LIST, items=(Value(ValueKind.UNIT),) * 2),
        ),
        (
            field(ValueKind.TEXT_MAP, field(1, field(1, "key") + field(2, UNIT))),
            Value(ValueKind.TEXT_MAP, labels=("key",), items=(Value(ValueKind.UNIT),)),
        ),
    ],
)
def test_decodes_values(encoded, value):
    assert decode_value(encoded) == value


def test_values_nest_up_to_the_limit():
    decode_value(nested(MAX_VALUE_DEPTH))
    with pytest.raises(MalformedPayloadError, match="nested too deep"):
        decode_value(nested(MAX_VALUE_DEPTH + 1))


REPEATED_LABEL = field(1, "label") + field(2, UNIT)


@pytest.mark.parametrize(
    "encoded, message",
    [
        (b"", "exactly one known member"),
        (UNIT + field(ValueKind.TEXT, "x"), "exactly one known member"),
        (field(17, b""), "exactly one known member"),
        (field(ValueKind.TEXT, 1), "unexpected wire type"),
        (field(ValueKind.DATE, 1 << 31), "exceeds 32 bits"),
        (field(ValueKind.VARIANT, field(2, "Constructor")), "missing nested value"),
        (field(ValueKind.RECORD, field(2, REPEATED_LABEL) * 2), "repeats a label"),
        (field(ValueKind.TEXT_MAP, field(1, REPEATED_LABEL) * 2), "repeats a label"),
    ],
)
def test_refuses_ambiguous_values(encoded, message):
    with pytest.raises(MalformedPayloadError, match=message):
        decode_value(encoded)


def test_record_fields_are_read_by_position():
    named = Value(
        ValueKind.RECORD, labels=("owner", "amount"), items=(party("a"), Value(ValueKind.UNIT))
    )
    unnamed = Value(ValueKind.RECORD, labels=("", ""), items=named.items)
    assert named.party(0, "owner") == unnamed.party(0, "owner") == "a"


@pytest.mark.parametrize(
    "position, label, message",
    [
        (1, "owner", "out of place"),
        (0, "admin", "out of place"),
        (2, "lock", "no field"),
        (1, "amount", "expected a PARTY"),
    ],
)
def test_refuses_record_fields_out_of_place(position, label, message):
    record = Value(
        ValueKind.RECORD, labels=("owner", "amount"), items=(party("a"), Value(ValueKind.UNIT))
    )
    with pytest.raises(MalformedPayloadError, match=message):
        record.party(position, label)


def test_refuses_an_invalid_decimal():
    record = Value(ValueKind.RECORD, labels=("",), items=(Value(ValueKind.NUMERIC, text="-1.0"),))
    with pytest.raises(MalformedPayloadError, match="Invalid ledger Decimal"):
        record.decimal(0, "amount")


def test_fixed_width_fields():
    message = Message(b"\x09" + b"\x01" + b"\x00" * 7 + b"\x15" + b"\x00" * 4)
    assert message.sfixed64(1) == 1
    assert message.numbers() == [1, 2]
