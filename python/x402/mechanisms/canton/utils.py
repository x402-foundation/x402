"""Amounts and wire encodings of the Canton exact scheme."""

import base64
import gzip
import re
import zlib

from .constants import LEDGER_DECIMALS, MAX_COMPRESSED_BYTES, MAX_DECOMPRESSED_BYTES

_ATOMIC_AMOUNT = re.compile(r"[0-9]+")
_LEDGER_DECIMAL = re.compile(r"(0|[1-9][0-9]*)(?:\.([0-9]{1,10}))?")
_OPTIONAL_GZIP_FIELDS = 0xFE
_GZIP_CONTAINER = 16 + zlib.MAX_WBITS


def parse_atomic_amount(amount: str) -> int:
    """Read an integer string of atomic units."""
    digits = amount.strip()
    if not _ATOMIC_AMOUNT.fullmatch(digits):
        raise ValueError(f"Invalid atomic amount: {amount!r}")
    return int(digits)


def to_ledger_decimal(atomic: int) -> str:
    """Write atomic units as a ledger Decimal, e.g. 100000000 as "0.0100000000"."""
    whole, fraction = divmod(atomic, 10**LEDGER_DECIMALS)
    return f"{whole}.{fraction:0{LEDGER_DECIMALS}d}"


def from_ledger_decimal(value: str) -> int:
    """Read a non-negative ledger Decimal as atomic units."""
    match = _LEDGER_DECIMAL.fullmatch(value)
    if match is None:
        raise ValueError(f"Invalid ledger Decimal: {value!r}")
    whole, fraction = match.groups(default="")
    return int(whole + fraction.ljust(LEDGER_DECIMALS, "0"))


def decode_base64(value: str) -> bytes:
    """Decode padded base64, refusing any second spelling of the same bytes."""
    data = base64.b64decode(value, validate=True)
    if base64.b64encode(data).decode() != value:
        raise ValueError("not canonical base64")
    return data


def encode_prepared_transaction(data: bytes) -> str:
    """Encode a prepared transaction as base64 of one gzip member, within both size caps."""
    member = gzip.compress(data, mtime=0)
    if len(data) > MAX_DECOMPRESSED_BYTES or len(member) > MAX_COMPRESSED_BYTES:
        raise ValueError("the transaction is too large for a payment, spend fewer holdings in it")
    return base64.b64encode(member).decode()


def decode_prepared_transaction(value: str) -> bytes:
    """Decode exactly one gzip member without optional fields, within both size caps."""
    member = decode_base64(value)
    if len(member) > MAX_COMPRESSED_BYTES:
        raise ValueError(f"compressed size exceeds {MAX_COMPRESSED_BYTES} bytes")
    inflater = zlib.decompressobj(wbits=_GZIP_CONTAINER)
    try:
        # One byte past the cap proves an overflow without inflating the rest.
        data = inflater.decompress(member, MAX_DECOMPRESSED_BYTES + 1)
    except zlib.error as exc:
        raise ValueError(f"not a gzip member: {exc}") from exc
    if len(data) > MAX_DECOMPRESSED_BYTES:
        raise ValueError(f"decompressed size exceeds {MAX_DECOMPRESSED_BYTES} bytes")
    if not inflater.eof or inflater.unused_data:
        raise ValueError("not exactly one gzip member")
    if member[3] & _OPTIONAL_GZIP_FIELDS:
        raise ValueError("gzip header carries optional fields")
    return data
