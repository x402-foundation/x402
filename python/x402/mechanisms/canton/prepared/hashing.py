"""Canton hashing scheme V2 for externally signed transactions.

Contract keys, the maximum record time, the global key mapping and event blobs are not part of
the hash, so a signature does not cover them.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from hashlib import sha256
from typing import TypeVar

from ..errors import MalformedPayloadError
from .transaction import (
    Create,
    Fetch,
    Identifier,
    Node,
    PreparedTransaction,
    Rollback,
    Value,
    ValueKind,
)

_PURPOSE = bytes.fromhex("00000030")
_SCHEME_V2 = b"\x02"
_ENCODING_VERSION = b"\x01"
_CREATE = b"\x00"
_EXERCISE = b"\x01"
_FETCH = b"\x02"
_ROLLBACK = b"\x03"
_ABSENT = b"\x00"
_PRESENT = b"\x01"
_SEED_BYTES = 32

_VALUE_TAGS = {
    ValueKind.UNIT: 0x00,
    ValueKind.BOOL: 0x01,
    ValueKind.INT64: 0x02,
    ValueKind.NUMERIC: 0x03,
    ValueKind.TIMESTAMP: 0x04,
    ValueKind.DATE: 0x05,
    ValueKind.PARTY: 0x06,
    ValueKind.TEXT: 0x07,
    ValueKind.CONTRACT_ID: 0x08,
    ValueKind.OPTIONAL: 0x09,
    ValueKind.LIST: 0x0A,
    ValueKind.TEXT_MAP: 0x0B,
    ValueKind.RECORD: 0x0C,
    ValueKind.VARIANT: 0x0D,
    ValueKind.ENUM: 0x0E,
    ValueKind.GEN_MAP: 0x0F,
}

_LOWER_HEX = re.compile(r"(?:[0-9a-f]{2})+")

T = TypeVar("T")


def hash_prepared_transaction(transaction: PreparedTransaction) -> bytes:
    """Return the 32 bytes the submitter signs.

    Raises:
        MalformedPayloadError: An exercise has no seed, or a seed or contract id is malformed.
    """
    return sha256(
        _PURPOSE + _SCHEME_V2 + _hash_nodes(transaction) + _hash_metadata(transaction)
    ).digest()


def _hash_nodes(transaction: PreparedTransaction) -> bytes:
    hashes: dict[str, bytes] = {}
    for node_id, node in reversed(transaction.nodes.items()):
        hashes[node_id] = sha256(_node(node, transaction.seeds.get(node_id), hashes)).digest()
    return sha256(
        _PURPOSE + _text(transaction.version) + _join(hashes[root] for root in transaction.roots)
    ).digest()


def _hash_metadata(transaction: PreparedTransaction) -> bytes:
    return sha256(
        _PURPOSE
        + _ENCODING_VERSION
        + _texts(transaction.act_as)
        + _text(transaction.command_id)
        + _text(transaction.transaction_uuid)
        + _number(transaction.mediator_group, 4)
        + _text(transaction.synchronizer_id)
        + _optional(transaction.min_ledger_effective_time, _time)
        + _optional(transaction.max_ledger_effective_time, _time)
        + _time(transaction.preparation_time)
        + _join(
            _time(contract.created_at) + sha256(_create(contract, None)).digest()
            for contract in transaction.input_contracts.values()
        )
    ).digest()


def _node(node: Node, seed: bytes | None, hashes: dict[str, bytes]) -> bytes:
    if isinstance(node, Create):
        return _create(node, seed)
    if isinstance(node, Rollback):
        return _ENCODING_VERSION + _ROLLBACK + _join(hashes[child] for child in node.children)
    if isinstance(node, Fetch):
        return (
            _ENCODING_VERSION
            + _text(node.lf_version)
            + _FETCH
            + _contract_id(node.contract_id)
            + _text(node.package_name)
            + _identifier(node.template)
            + _texts(node.signatories)
            + _texts(node.stakeholders)
            + _optional(node.interface, _identifier)
            + _texts(node.acting_parties)
        )
    if seed is None:
        raise MalformedPayloadError("an exercise has no seed")
    return (
        _ENCODING_VERSION
        + _text(node.lf_version)
        + _EXERCISE
        + _seed(seed)
        + _contract_id(node.contract_id)
        + _text(node.package_name)
        + _identifier(node.template)
        + _texts(node.signatories)
        + _texts(node.stakeholders)
        + _texts(node.acting_parties)
        + _optional(node.interface, _identifier)
        + _text(node.choice)
        + _value(node.argument)
        + (_PRESENT if node.consuming else _ABSENT)
        + _optional(node.result, _value)
        + _texts(node.observers)
        + _join(hashes[child] for child in node.children)
    )


def _create(create: Create, seed: bytes | None) -> bytes:
    return (
        _ENCODING_VERSION
        + _text(create.lf_version)
        + _CREATE
        + _optional(seed, _seed)
        + _contract_id(create.contract_id)
        + _text(create.package_name)
        + _identifier(create.template)
        + _value(create.argument)
        + _texts(create.signatories)
        + _texts(create.stakeholders)
    )


def _value(value: Value) -> bytes:
    kind = value.kind
    tag = bytes([_VALUE_TAGS[kind]])
    if kind is ValueKind.UNIT:
        return tag
    if kind is ValueKind.BOOL:
        return tag + _number(value.number, 1)
    if kind is ValueKind.DATE:
        return tag + _number(value.number, 4)
    if kind in (ValueKind.INT64, ValueKind.TIMESTAMP):
        return tag + _number(value.number, 8)
    if kind is ValueKind.CONTRACT_ID:
        return tag + _contract_id(value.text)
    if kind in (ValueKind.NUMERIC, ValueKind.PARTY, ValueKind.TEXT):
        return tag + _text(value.text)
    items = [_value(item) for item in value.items]
    if kind is ValueKind.OPTIONAL:
        return tag + (_PRESENT + items[0] if items else _ABSENT)
    if kind is ValueKind.LIST:
        return tag + _join(items)
    if kind is ValueKind.GEN_MAP:
        return tag + _join(key + item for key, item in zip(items[::2], items[1::2], strict=True))
    if kind is ValueKind.TEXT_MAP:
        return tag + _join(_text(key) + item for key, item in zip(value.labels, items, strict=True))
    typed = tag + _optional(value.type_id, _identifier)
    if kind is ValueKind.RECORD:
        return typed + _join(
            _PRESENT + _text(label) + item for label, item in zip(value.labels, items, strict=True)
        )
    return typed + _text(value.text) + b"".join(items)


def _identifier(identifier: Identifier) -> bytes:
    return (
        _text(identifier.package_id)
        + _texts(identifier.module_name.split("."))
        + _texts(identifier.entity_name.split("."))
    )


def _seed(seed: bytes) -> bytes:
    if len(seed) != _SEED_BYTES:
        raise MalformedPayloadError(f"a node seed is not {_SEED_BYTES} bytes")
    return seed


def _contract_id(contract_id: str) -> bytes:
    if not _LOWER_HEX.fullmatch(contract_id):
        raise MalformedPayloadError("a contract id is not lower-case hex")
    return _bytes(bytes.fromhex(contract_id))


def _optional(value: T | None, encode: Callable[[T], bytes]) -> bytes:
    return _ABSENT if value is None else _PRESENT + encode(value)


def _time(microseconds: int) -> bytes:
    return _number(microseconds, 8)


def _texts(values: Iterable[str]) -> bytes:
    return _join(map(_text, values))


def _text(value: str) -> bytes:
    return _bytes(value.encode())


def _bytes(value: bytes) -> bytes:
    return _number(len(value), 4) + value


def _join(parts: Iterable[bytes]) -> bytes:
    """Encode a list: how many parts it has, then the parts."""
    encoded = list(parts)
    return _number(len(encoded), 4) + b"".join(encoded)


def _number(value: int, size: int) -> bytes:
    """Encode an integer big endian, a negative one as two's complement."""
    return (value % (1 << (8 * size))).to_bytes(size, "big")
