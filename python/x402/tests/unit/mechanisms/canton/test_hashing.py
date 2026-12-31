"""Hashing scheme V2."""

from dataclasses import replace

import pytest

from x402.mechanisms.canton.errors import MalformedPayloadError
from x402.mechanisms.canton.prepared.hashing import hash_prepared_transaction
from x402.mechanisms.canton.prepared.transaction import PreparedTransaction
from x402.mechanisms.canton.utils import decode_prepared_transaction

from .helpers import CANTON_COIN, FIXTURES, with_node


@pytest.mark.parametrize("fixture", FIXTURES.values(), ids=FIXTURES.keys())
def test_hashes_match_other_implementations(fixture):
    data = decode_prepared_transaction(fixture["preparedTransaction"])
    transaction = PreparedTransaction.decode(data)
    assert hash_prepared_transaction(transaction).hex() == fixture["hash"]


def test_refuses_what_the_scheme_cannot_hash():
    transaction = CANTON_COIN.transaction
    seeds = transaction.seeds
    for unhashable, message in [
        (replace(transaction, seeds={}), "no seed"),
        (replace(transaction, seeds={**seeds, "0": b"\0" * 31}), "not 32 bytes"),
        (with_node(transaction, "0", contract_id="00AA"), "lower-case hex"),
        (with_node(transaction, "0", contract_id=""), "lower-case hex"),
    ]:
        with pytest.raises(MalformedPayloadError, match=message):
            hash_prepared_transaction(unhashable)
