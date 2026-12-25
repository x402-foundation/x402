"""Amounts and the wire encoding of prepared transactions."""

import base64
import gzip
import random
import zlib

import pytest

from x402.mechanisms.canton.constants import MAX_COMPRESSED_BYTES, MAX_DECOMPRESSED_BYTES
from x402.mechanisms.canton.default_assets import CANTON_COIN, find_default_asset
from x402.mechanisms.canton.utils import (
    decode_base64,
    decode_prepared_transaction,
    encode_prepared_transaction,
    from_ledger_decimal,
    parse_atomic_amount,
    to_ledger_decimal,
)


@pytest.mark.parametrize(
    "atomic, decimal",
    [
        (0, "0.0000000000"),
        (1, "0.0000000001"),
        (100_000_000, "0.0100000000"),
        (12_345_678_901_234_567_890, "1234567890.1234567890"),
    ],
)
def test_atomic_units_and_ledger_decimals(atomic, decimal):
    assert to_ledger_decimal(atomic) == decimal
    assert from_ledger_decimal(decimal) == atomic


@pytest.mark.parametrize("value, atomic", [("1", 10_000_000_000), ("0.5", 5_000_000_000)])
def test_ledger_decimals_may_be_short(value, atomic):
    assert from_ledger_decimal(value) == atomic


@pytest.mark.parametrize("value", ["", "-1", "01", ".5", "1.", "1.00000000001", "1e3", "٣", "1_0"])
def test_invalid_ledger_decimals(value):
    with pytest.raises(ValueError, match="Invalid ledger Decimal"):
        from_ledger_decimal(value)


def test_parse_atomic_amount():
    assert parse_atomic_amount(" 0100 ") == 100


@pytest.mark.parametrize("amount", ["", " ", "-1", "+1", "0.01", "1e3", "1_000", "٣", "0x10"])
def test_invalid_atomic_amounts(amount):
    with pytest.raises(ValueError, match="Invalid atomic amount"):
        parse_atomic_amount(amount)


@pytest.mark.parametrize("value", ["YQ", "YQ=", "YR==", " YQ==", "YQ==\n", "Y-==", "YQ==YQ=="])
def test_base64_has_one_spelling(value):
    assert decode_base64("YQ==") == b"a"
    with pytest.raises(ValueError):
        decode_base64(value)


def test_prepared_transaction_round_trip():
    data = b"prepared" * 100
    assert decode_prepared_transaction(encode_prepared_transaction(data)) == data


@pytest.mark.parametrize(
    "data",
    [random.Random(0).randbytes(MAX_COMPRESSED_BYTES), b"\0" * (MAX_DECOMPRESSED_BYTES + 1)],
    ids=["compressed", "decompressed"],
)
def test_encodes_nothing_over_the_size_caps(data):
    with pytest.raises(ValueError, match="too large for a payment"):
        encode_prepared_transaction(data)


@pytest.mark.parametrize(
    "member, message",
    [
        (b"", "gzip member"),
        (b"not gzip", "gzip member"),
        (zlib.compress(b"data"), "gzip member"),
        (gzip.compress(b"data")[:-1], "one gzip member"),
        (gzip.compress(b"data") + b"\0", "one gzip member"),
        (gzip.compress(b"data") + gzip.compress(b"more"), "one gzip member"),
        # The FNAME flag, then the file name the flag announces.
        (
            gzip.compress(b"data")[:3]
            + b"\x08"
            + gzip.compress(b"data")[4:10]
            + b"name\0"
            + gzip.compress(b"data")[10:],
            "optional fields",
        ),
        (gzip.compress(b"\0" * (MAX_DECOMPRESSED_BYTES + 1)), "decompressed size"),
        (b"\0" * (MAX_COMPRESSED_BYTES + 1), "compressed size"),
    ],
)
def test_prepared_transaction_is_exactly_one_gzip_member(member, message):
    with pytest.raises(ValueError, match=message):
        decode_prepared_transaction(base64.b64encode(member).decode())


@pytest.mark.parametrize("asset", ["CC", "canton-coin", "Amulet", "DSO::1220ab::Amulet"])
def test_spend_controls_know_canton_coin_by_each_name(asset):
    assert find_default_asset(asset, "canton:mainnet") == CANTON_COIN
    assert find_default_asset(asset, "eip155:8453") is None


@pytest.mark.parametrize("asset", ["USDCx", "registrar::1220ab::USDCx", "amulet", ""])
def test_spend_controls_know_no_other_token(asset):
    assert find_default_asset(asset, "canton:mainnet") is None
