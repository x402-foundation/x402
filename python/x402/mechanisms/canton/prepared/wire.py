"""Strict reader of the protobuf wire format.

The payer signs what this package reads from a prepared transaction, and the participant
executes what its own decoder reads. Encodings the two could read differently are refused.
"""

from __future__ import annotations

from typing import Any

from ..errors import MalformedPayloadError

_VARINT = 0
_FIXED64 = 1
_LENGTH_DELIMITED = 2
_FIXED32 = 5
_MAX_VARINT_BYTES = 10


class Message:
    """The fields of one encoded message, by field number.

    Reading a field refuses a second occurrence unless it is repeated, and any occurrence
    under another wire type. A field that is never read is ignored.
    """

    def __init__(self, data: bytes):
        self._fields: dict[int, list[tuple[int, int | bytes]]] = {}
        position = 0

        def take(size: int) -> bytes:
            nonlocal position
            chunk = data[position : position + size]
            if len(chunk) != size:
                raise MalformedPayloadError("field runs past the end of its message")
            position += size
            return chunk

        def varint(bits: int) -> int:
            value = 0
            for index in range(_MAX_VARINT_BYTES):
                byte = take(1)[0]
                value |= (byte & 0x7F) << (7 * index)
                if byte < 0x80:
                    break
            else:
                raise MalformedPayloadError(f"varint exceeds {_MAX_VARINT_BYTES} bytes")
            if value >> bits:
                raise MalformedPayloadError(f"varint exceeds {bits} bits")
            return value

        while position < len(data):
            tag = varint(32)
            number, wire_type = tag >> 3, tag & 7
            if number == 0:
                raise MalformedPayloadError("field number 0")
            value: int | bytes
            if wire_type == _VARINT:
                value = varint(64)
            elif wire_type == _FIXED64:
                value = take(8)
            elif wire_type == _LENGTH_DELIMITED:
                value = take(varint(32))
            elif wire_type == _FIXED32:
                value = take(4)
            else:
                raise MalformedPayloadError(f"unsupported wire type {wire_type}")
            self._fields.setdefault(number, []).append((wire_type, value))

    def numbers(self) -> list[int]:
        """The numbers of the fields present."""
        return list(self._fields)

    def varint(self, number: int) -> int | None:
        value: int | None = self._single(number, _VARINT)
        return value

    def sfixed64(self, number: int) -> int | None:
        value: bytes | None = self._single(number, _FIXED64)
        return None if value is None else int.from_bytes(value, "little", signed=True)

    def data(self, number: int) -> bytes | None:
        value: bytes | None = self._single(number, _LENGTH_DELIMITED)
        return value

    def text(self, number: int) -> str:
        """A string field, empty when absent as proto3 reads it."""
        return _utf8(self.data(number) or b"")

    def message(self, number: int) -> Message | None:
        value = self.data(number)
        return None if value is None else Message(value)

    def texts(self, number: int) -> tuple[str, ...]:
        """A repeated string field."""
        return tuple(_utf8(value) for value in self._all(number, _LENGTH_DELIMITED))

    def messages(self, number: int) -> list[Message]:
        """A repeated message field."""
        return [Message(value) for value in self._all(number, _LENGTH_DELIMITED)]

    def _single(self, number: int, wire_type: int) -> Any:
        values = self._all(number, wire_type)
        if len(values) > 1:
            raise MalformedPayloadError(f"field {number} is given {len(values)} times")
        return values[0] if values else None

    def _all(self, number: int, wire_type: int) -> list[Any]:
        occurrences = self._fields.get(number, [])
        if any(found != wire_type for found, _ in occurrences):
            raise MalformedPayloadError(f"field {number} has an unexpected wire type")
        return [value for _, value in occurrences]


def _utf8(value: bytes) -> str:
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise MalformedPayloadError("text is not valid UTF-8") from exc
