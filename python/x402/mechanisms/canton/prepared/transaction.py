"""Prepared transactions, decoded into what the scheme hashes and checks.

Field numbers follow com.daml.ledger.api.v2.interactive.PreparedTransaction with its v1 nodes,
and com.daml.ledger.api.v2.Value.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from enum import IntEnum
from typing import TypeVar

from ..errors import MalformedPayloadError
from ..utils import from_ledger_decimal
from .wire import Message

MAX_NODES = 256
MAX_VALUE_DEPTH = 64

# Nine digits always fit the int32 a node seed refers to its node with.
_NODE_ID = re.compile(r"0|[1-9][0-9]{0,8}")
_V1_NODE = 1000

T = TypeVar("T")


class ValueKind(IntEnum):
    """The members of a Daml value, by field number."""

    UNIT = 1
    BOOL = 2
    INT64 = 3
    DATE = 4
    TIMESTAMP = 5
    NUMERIC = 6
    PARTY = 7
    TEXT = 8
    CONTRACT_ID = 9
    OPTIONAL = 10
    LIST = 11
    TEXT_MAP = 12
    GEN_MAP = 13
    RECORD = 14
    VARIANT = 15
    ENUM = 16


@dataclass(frozen=True)
class Identifier:
    package_id: str
    module_name: str
    entity_name: str

    @property
    def qualified_name(self) -> str:
        """The name without its package, e.g. "Splice.Amulet:Amulet"."""
        return f"{self.module_name}:{self.entity_name}"


@dataclass(frozen=True)
class Value:
    """A Daml value.

    Attributes:
        number: A bool, an int64, a date in days or a timestamp in microseconds.
        text: A numeric, party, text or contract id, or the constructor of a variant or enum.
        type_id: The type of a record, variant or enum, when the encoding names it.
        labels: The field labels of a record or the keys of a text map, one per item.
        items: The values inside this one. A gen map alternates its keys and values.
    """

    kind: ValueKind
    number: int = 0
    text: str = ""
    type_id: Identifier | None = None
    labels: tuple[str, ...] = ()
    items: tuple[Value, ...] = ()

    def expect(self, kind: ValueKind) -> Value:
        """Return this value, refusing it unless it is of the given kind."""
        if self.kind is not kind:
            raise MalformedPayloadError(f"expected a {kind.name} value, got {self.kind.name}")
        return self

    def field(self, position: int, label: str) -> Value:
        """Return the record field at its Daml declaration position.

        The ledger binds fields by position, so a label that contradicts it is refused.
        """
        record = self.expect(ValueKind.RECORD)
        for index, name in enumerate(record.labels):
            if name and (name == label) != (index == position):
                raise MalformedPayloadError(
                    f"record field {name!r} is out of place at position {index}"
                )
        if position >= len(record.items):
            raise MalformedPayloadError(f"record has no field {label!r}")
        return record.items[position]

    def party(self, position: int, label: str) -> str:
        """Return a Party field, see field."""
        return self.field(position, label).expect(ValueKind.PARTY).text

    def decimal(self, position: int, label: str) -> int:
        """Return a Decimal field in atomic units, see field."""
        value = self.field(position, label).expect(ValueKind.NUMERIC).text
        try:
            return from_ledger_decimal(value)
        except ValueError as exc:
            raise MalformedPayloadError(str(exc)) from exc

    def time_ms(self, position: int, label: str) -> int:
        """Return a Time field in milliseconds since the epoch, see field."""
        return self.field(position, label).expect(ValueKind.TIMESTAMP).number // 1000

    def parties(self) -> Iterator[str]:
        """Every party inside this value."""
        if self.kind is ValueKind.PARTY:
            yield self.text
        for item in self.items:
            yield from item.parties()


@dataclass(frozen=True)
class _ContractNode:
    lf_version: str
    contract_id: str
    package_name: str
    template: Identifier
    signatories: tuple[str, ...]
    stakeholders: tuple[str, ...]
    key_parties: tuple[str, ...]


@dataclass(frozen=True)
class Create(_ContractNode):
    argument: Value


@dataclass(frozen=True)
class Fetch(_ContractNode):
    acting_parties: tuple[str, ...]
    interface: Identifier | None


@dataclass(frozen=True)
class Exercise(_ContractNode):
    acting_parties: tuple[str, ...]
    interface: Identifier | None
    choice: str
    argument: Value
    consuming: bool
    children: tuple[str, ...]
    result: Value | None
    observers: tuple[str, ...]


@dataclass(frozen=True)
class Rollback:
    children: tuple[str, ...]


Node = Create | Fetch | Exercise | Rollback


@dataclass(frozen=True)
class InputContract(Create):
    """A contract the transaction uses but does not create."""

    created_at: int


@dataclass(frozen=True)
class PreparedTransaction:
    """A transaction a participant prepared for its submitter to sign.

    Times are microseconds since the epoch.

    Attributes:
        nodes: The nodes by id, each before its children.
        seeds: The node seeds by node id.
        input_contracts: The input contracts by contract id.
    """

    version: str
    roots: tuple[str, ...]
    nodes: dict[str, Node]
    seeds: dict[str, bytes]
    act_as: tuple[str, ...]
    command_id: str
    synchronizer_id: str
    mediator_group: int
    transaction_uuid: str
    preparation_time: int
    input_contracts: dict[str, InputContract]
    min_ledger_effective_time: int | None
    max_ledger_effective_time: int | None
    max_record_time: int | None

    @classmethod
    def decode(cls, data: bytes) -> PreparedTransaction:
        """Decode the bytes of a PreparedTransaction message.

        Raises:
            MalformedPayloadError: The bytes are ambiguous or over a cap, or their nodes are not a
                forest of node types that hashing scheme V2 covers.
        """
        message = Message(data)
        transaction = _required(message.message(1), "transaction")
        metadata = _required(message.message(2), "metadata")
        submitter = metadata.message(2) or Message(b"")
        roots = transaction.texts(2)
        return cls(
            version=transaction.text(1),
            roots=roots,
            nodes=_execution_order(roots, _nodes(transaction.messages(3))),
            seeds=_unique(
                (str(seed.varint(1) or 0), seed.data(2) or b"") for seed in transaction.messages(4)
            ),
            act_as=submitter.texts(1),
            command_id=submitter.text(2),
            synchronizer_id=metadata.text(3),
            mediator_group=metadata.varint(4) or 0,
            transaction_uuid=metadata.text(5),
            preparation_time=metadata.varint(6) or 0,
            input_contracts=_unique(map(_input_contract, metadata.messages(7))),
            min_ledger_effective_time=metadata.varint(9),
            max_ledger_effective_time=metadata.varint(10),
            max_record_time=metadata.varint(11),
        )

    def exercises(self) -> list[Exercise]:
        """The exercises, each before the ones it caused."""
        return [node for node in self.nodes.values() if isinstance(node, Exercise)]


def _required(value: T | None, what: str) -> T:
    if value is None:
        raise MalformedPayloadError(f"missing {what}")
    return value


def _unique(entries: Iterable[tuple[str, T]]) -> dict[str, T]:
    """Index entries by id, refusing an id used twice."""
    indexed: dict[str, T] = {}
    for key, value in entries:
        if key in indexed:
            raise MalformedPayloadError(f"id {key!r} is used twice")
        indexed[key] = value
    return indexed


def _execution_order(roots: tuple[str, ...], nodes: dict[str, Node]) -> dict[str, Node]:
    """Order the nodes parents first, refusing one that is not reached exactly once."""
    ordered: dict[str, Node] = {}
    pending = list(reversed(roots))
    while pending:
        node_id = pending.pop()
        node = nodes.get(node_id)
        if node is None or node_id in ordered:
            raise MalformedPayloadError(f"node {node_id!r} does not exist or is reached twice")
        ordered[node_id] = node
        if isinstance(node, (Exercise, Rollback)):
            pending.extend(reversed(node.children))
    if len(ordered) != len(nodes):
        raise MalformedPayloadError("a node is not reached from the roots")
    return ordered


def _nodes(messages: list[Message]) -> dict[str, Node]:
    if len(messages) > MAX_NODES:
        raise MalformedPayloadError(f"transaction has more than {MAX_NODES} nodes")
    return _unique(map(_node, messages))


def _node(message: Message) -> tuple[str, Node]:
    node_id = message.text(1)
    if not _NODE_ID.fullmatch(node_id):
        raise MalformedPayloadError(f"invalid node id {node_id!r}")
    if set(message.numbers()) != {1, _V1_NODE}:
        raise MalformedPayloadError(f"node {node_id} has an unknown version")
    versioned = _required(message.message(_V1_NODE), "node content")
    numbers = versioned.numbers()
    decode = _NODE_TYPES.get(numbers[0]) if len(numbers) == 1 else None
    if decode is None:
        raise MalformedPayloadError(f"node {node_id} has an unknown type")
    return node_id, decode(_required(versioned.message(numbers[0]), "node content"))


def _create(message: Message) -> Create:
    return Create(
        lf_version=message.text(1),
        contract_id=message.text(2),
        package_name=message.text(3),
        template=_template(message),
        argument=_value(_required(message.message(5), "create argument")),
        signatories=message.texts(6),
        stakeholders=message.texts(7),
        key_parties=_key_parties(message.message(8)),
    )


def _fetch(message: Message) -> Fetch:
    return Fetch(
        lf_version=message.text(1),
        contract_id=message.text(2),
        package_name=message.text(3),
        template=_template(message),
        signatories=message.texts(5),
        stakeholders=message.texts(6),
        acting_parties=message.texts(7),
        interface=_identifier(message.message(8)),
        key_parties=_key_parties(message.message(9)),
    )


def _exercise(message: Message) -> Exercise:
    result = message.message(13)
    return Exercise(
        lf_version=message.text(1),
        contract_id=message.text(2),
        package_name=message.text(3),
        template=_template(message),
        signatories=message.texts(5),
        stakeholders=message.texts(6),
        acting_parties=message.texts(7),
        interface=_identifier(message.message(8)),
        choice=message.text(9),
        argument=_value(_required(message.message(10), "choice argument")),
        consuming=bool(message.varint(11)),
        children=message.texts(12),
        result=None if result is None else _value(result),
        observers=message.texts(14),
        key_parties=_key_parties(message.message(15)),
    )


def _rollback(message: Message) -> Rollback:
    return Rollback(children=message.texts(1))


_NODE_TYPES: dict[int, Callable[[Message], Node]] = {
    1: _create,
    2: _fetch,
    3: _exercise,
    4: _rollback,
}


def _input_contract(message: Message) -> tuple[str, InputContract]:
    create = _create(_required(message.message(1), "input contract"))
    contract = InputContract(**vars(create), created_at=message.varint(1000) or 0)
    return contract.contract_id, contract


def _template(message: Message) -> Identifier:
    return _required(_identifier(message.message(4)), "template id")


def _identifier(message: Message | None) -> Identifier | None:
    if message is None:
        return None
    return Identifier(message.text(1), message.text(2), message.text(3))


def _key_parties(message: Message | None) -> tuple[str, ...]:
    """The maintainers of a contract key and the parties inside its value."""
    if message is None:
        return ()
    key = message.message(1)
    value = None if key is None else key.message(3)
    named = () if value is None else tuple(_value(value).parties())
    return message.texts(2) + named


def _value(message: Message, depth: int = 0) -> Value:
    if depth > MAX_VALUE_DEPTH:
        raise MalformedPayloadError("values are nested too deep")
    numbers = message.numbers()
    if len(numbers) != 1 or not ValueKind.UNIT <= numbers[0] <= ValueKind.ENUM:
        raise MalformedPayloadError("a value must have exactly one known member")
    kind = ValueKind(numbers[0])
    if kind in (ValueKind.NUMERIC, ValueKind.PARTY, ValueKind.TEXT, ValueKind.CONTRACT_ID):
        return Value(kind, text=message.text(kind))
    if kind is ValueKind.TIMESTAMP:
        return Value(kind, number=message.sfixed64(kind) or 0)
    if kind is ValueKind.BOOL:
        return Value(kind, number=int(bool(message.varint(kind))))
    if kind is ValueKind.INT64:
        return Value(kind, number=_zigzag(message.varint(kind) or 0))
    if kind is ValueKind.DATE:
        return Value(kind, number=_int32(message.varint(kind) or 0))

    content = _required(message.message(kind), kind.name)

    def nested(item: Message | None) -> Value:
        return _value(_required(item, "nested value"), depth + 1)

    if kind is ValueKind.OPTIONAL:
        item = content.message(1)
        return Value(kind, items=() if item is None else (nested(item),))
    if kind is ValueKind.LIST:
        return Value(kind, items=tuple(map(nested, content.messages(1))))
    if kind is ValueKind.GEN_MAP:
        entries = content.messages(1)
        return Value(
            kind, items=tuple(nested(entry.message(part)) for entry in entries for part in (1, 2))
        )
    if kind is ValueKind.TEXT_MAP:
        entries = content.messages(1)
        return Value(
            kind,
            labels=_labels(entries),
            items=tuple(nested(entry.message(2)) for entry in entries),
        )
    if kind is ValueKind.RECORD:
        fields = content.messages(2)
        return Value(
            kind,
            type_id=_identifier(content.message(1)),
            labels=_labels(fields),
            items=tuple(nested(field.message(2)) for field in fields),
        )
    if kind is ValueKind.VARIANT:
        return Value(
            kind,
            text=content.text(2),
            type_id=_identifier(content.message(1)),
            items=(nested(content.message(3)),),
        )
    if kind is ValueKind.ENUM:
        return Value(kind, text=content.text(2), type_id=_identifier(content.message(1)))
    return Value(kind)


def _labels(entries: list[Message]) -> tuple[str, ...]:
    """The labels of record fields or text map entries, refusing one used twice."""
    labels = tuple(entry.text(1) for entry in entries)
    named = [label for label in labels if label]
    if len(set(named)) != len(named):
        raise MalformedPayloadError("a record or text map repeats a label")
    return labels


def _zigzag(raw: int) -> int:
    return (raw >> 1) ^ -(raw & 1)


def _int32(raw: int) -> int:
    """Read a proto3 int32, whose negative values are sign-extended to 64 bits."""
    value = raw - (1 << 64) if raw >> 63 else raw
    if not -(1 << 31) <= value < 1 << 31:
        raise MalformedPayloadError("number exceeds 32 bits")
    return value
