"""The payment payload and its decoding."""

import pytest

from x402.mechanisms.canton.constants import ERR_MALFORMED_PAYLOAD, ERR_MISSING_PROOF
from x402.mechanisms.canton.errors import PaymentRejectedError
from x402.mechanisms.canton.types import ExactCantonPayload, InstrumentId

from .helpers import CANTON_COIN

HASH = "ab" * 32


def test_payload_round_trip():
    signed = CANTON_COIN.signed()
    wire = signed.to_dict()
    assert wire["assetTransferMethod"] == "transfer-factory"
    assert wire["hashingSchemeVersion"] == "HASHING_SCHEME_VERSION_V2"
    assert ExactCantonPayload.from_dict(wire) == signed
    del wire["assetTransferMethod"], wire["hashingSchemeVersion"]
    assert ExactCantonPayload.from_dict(wire) == signed


def test_multihash_prefix_is_not_part_of_the_hash():
    wire = CANTON_COIN.signed().to_dict()
    prefixed = {**wire, "preparedTxHash": "1220" + wire["preparedTxHash"]}
    assert ExactCantonPayload.from_dict(prefixed) == ExactCantonPayload.from_dict(wire)
    starts_alike = {**wire, "preparedTxHash": "1220" + "ab" * 30}
    assert ExactCantonPayload.from_dict(starts_alike).prepared_tx_hash == "1220" + "ab" * 30


@pytest.mark.parametrize("field", ["preparedTransaction", "preparedTxHash", "signature"])
@pytest.mark.parametrize("value", [None, "", 1, ["x"]])
def test_missing_proof(field, value):
    with pytest.raises(PaymentRejectedError) as rejected:
        ExactCantonPayload.from_dict({**CANTON_COIN.signed().to_dict(), field: value})
    assert rejected.value.reason == ERR_MISSING_PROOF


@pytest.mark.parametrize(
    "field, value",
    [
        ("preparedTransaction", "not base64"),
        ("preparedTransaction", "YQ=="),
        ("preparedTxHash", HASH.upper()),
        ("preparedTxHash", HASH[:-1]),
        ("preparedTxHash", "0x" + HASH),
        ("preparedTxHash", "ab" * 65),
        ("signature", "not base64"),
        ("signature", "AAAA" * 65),
        ("hashingSchemeVersion", "HASHING_SCHEME_VERSION_V3"),
        ("hashingSchemeVersion", None),
    ],
)
def test_malformed_payload(field, value):
    with pytest.raises(PaymentRejectedError) as rejected:
        ExactCantonPayload.from_dict({**CANTON_COIN.signed().to_dict(), field: value})
    assert rejected.value.reason == ERR_MALFORMED_PAYLOAD


def test_instrument_id():
    instrument = InstrumentId.from_extra({"instrumentId": {"admin": "DSO::1220", "id": "Amulet"}})
    assert instrument == InstrumentId("DSO::1220", "Amulet")
    assert str(instrument) == "DSO::1220::Amulet"


@pytest.mark.parametrize(
    "value",
    [
        None,
        "DSO::1220::Amulet",
        {},
        {"admin": "a"},
        {"admin": "a", "id": ""},
        {"admin": 1, "id": "b"},
    ],
)
def test_incomplete_instrument_id(value):
    assert InstrumentId.from_extra({"instrumentId": value}) is None
