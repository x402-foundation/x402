"""Creation of payments from the merchant's requirements."""

from types import SimpleNamespace

import pytest

from x402 import x402ClientSync
from x402.mechanisms.canton.exact import ExactCantonClientScheme
from x402.mechanisms.canton.exact import client as module
from x402.mechanisms.canton.prepared.transaction import PreparedTransaction
from x402.mechanisms.canton.signer import TransferRequest
from x402.schemas import PaymentRequired

from .helpers import CANTON_COIN, REGISTRY_TOKEN, STRANGER, without_contract

EXECUTE_BEFORE_MS = 1785242258497


class Signer:
    """Prepares the same transfer for any request, like a participant that cannot be trusted."""

    def __init__(self, payment=CANTON_COIN):
        self.payment = payment
        self.party = payment.payer
        self.requests = []
        self.signed = 0

    def prepare_transfer(self, request):
        self.requests.append(request)
        return self.payment.data

    def sign_prepared(self, prepared_transaction):
        assert prepared_transaction == self.payment.data
        self.signed += 1
        return self.payment.signed()


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """The client's clock, a second after the Canton Coin transfer was prepared."""
    clock = SimpleNamespace(now_ms=CANTON_COIN.now_ms)
    clock.time = lambda: clock.now_ms / 1000
    monkeypatch.setattr(module, "time", clock)
    return clock


def refuse(requirements, signer=None, match=None, **options):
    signer = signer or Signer()
    with pytest.raises(ValueError, match=match):
        ExactCantonClientScheme(signer, **options).create_payment_payload(requirements)
    assert not signer.signed
    return signer


def test_signs_the_prepared_transfer():
    signer = Signer()
    payload = ExactCantonClientScheme(signer).create_payment_payload(CANTON_COIN.requirements())
    assert payload == CANTON_COIN.signed().to_dict()
    assert signer.requests == [
        TransferRequest(CANTON_COIN.merchant, CANTON_COIN.amount, CANTON_COIN.instrument, 600)
    ]


def test_pays_through_the_core_client():
    client = x402ClientSync().register("canton:*", ExactCantonClientScheme(Signer()))
    terms = CANTON_COIN.requirements(asset="CC")
    payment = client.create_payment_payload(PaymentRequired(x402_version=2, accepts=[terms]))
    assert payment.accepted == terms
    assert payment.payload == CANTON_COIN.signed().to_dict()


@pytest.mark.parametrize(
    "seconds, asked",
    [
        (30, 30),
        (0.5, 0.5),
        (0, 60),
        (-1, 60),
        ("30", 60),
        (True, 60),
        (float("nan"), 60),
        (86_400, 600),
    ],
)
def test_execute_before(clock, seconds, asked):
    signer = Signer()
    terms = CANTON_COIN.requirements({"executeBeforeSeconds": seconds})
    clock.now_ms = EXECUTE_BEFORE_MS - int(asked * 1000) - 60_000
    ExactCantonClientScheme(signer).create_payment_payload(terms)
    assert signer.requests[0].execute_before_seconds == asked
    clock.now_ms -= 1
    refuse(terms, match="later deadline")


def test_the_longest_deadline_is_configurable():
    signer = Signer()
    client = ExactCantonClientScheme(signer, max_execute_before_seconds=3600)
    client.create_payment_payload(CANTON_COIN.requirements({"executeBeforeSeconds": 86_400}))
    assert signer.requests[0].execute_before_seconds == 3600


@pytest.mark.parametrize("asset", ["CC", "canton-coin", "Amulet", str(CANTON_COIN.instrument)])
def test_the_asset_names_the_instrument(asset):
    terms = CANTON_COIN.requirements(asset=asset)
    assert ExactCantonClientScheme(Signer()).create_payment_payload(terms)


@pytest.mark.parametrize(
    "payment, asset",
    [
        (CANTON_COIN, "USDCx"),
        (CANTON_COIN, str(REGISTRY_TOKEN.instrument)),
        (REGISTRY_TOKEN, "CC"),
        (REGISTRY_TOKEN, f"{STRANGER}::USDCx"),
    ],
)
def test_refuses_an_asset_that_names_another_instrument(payment, asset):
    signer = refuse(payment.requirements(asset=asset), match="does not name extra.instrumentId")
    assert not signer.requests


@pytest.mark.parametrize("instrument", [None, "Amulet", {"admin": STRANGER}])
def test_the_instrument_is_required(instrument):
    refuse(CANTON_COIN.requirements({"instrumentId": instrument}), match="need extra.instrumentId")


def test_the_amount_is_atomic():
    refuse(CANTON_COIN.requirements(amount="0.01"), match="Invalid atomic amount")


@pytest.mark.parametrize(
    "extra, changes, reason",
    [
        ({}, {"amount": "999999"}, "amount_mismatch"),
        ({}, {"pay_to": STRANGER}, "merchant_mismatch"),
        ({"memo": "order-1"}, {}, "memo_mismatch"),
        ({"synchronizerId": "other::1220"}, {}, "malformed_payload"),
    ],
)
def test_signs_nothing_but_the_required_transfer(extra, changes, reason):
    signer = refuse(CANTON_COIN.requirements(extra, **changes), match=reason)
    assert signer.requests


def test_signs_only_for_its_own_party():
    signer = Signer()
    signer.party = STRANGER
    refuse(CANTON_COIN.requirements(), signer, match="malformed_payload")


@pytest.mark.parametrize(
    "contract, reason",
    [
        ("Splice.ExternalPartyAmuletRules:ExternalPartyAmuletRules", "its instrument's factory"),
        ("Splice.Amulet:Amulet", "not a holding of the payer"),
    ],
)
def test_signs_nothing_that_would_not_settle(monkeypatch, contract, reason):
    altered = without_contract(CANTON_COIN.transaction, contract)
    monkeypatch.setattr(PreparedTransaction, "decode", lambda data: altered)
    refuse(CANTON_COIN.requirements(), match=reason)


def test_signs_nothing_that_has_expired(clock):
    clock.now_ms = CANTON_COIN.transaction.max_ledger_effective_time // 1000
    refuse(CANTON_COIN.requirements(), match="expired")


def test_optional_requirements():
    terms = CANTON_COIN.requirements({"synchronizerId": None, "memo": ["not text"]})
    signer = Signer()
    assert ExactCantonClientScheme(signer).create_payment_payload(terms)
    assert signer.requests[0].memo is None


def test_registry_parties_must_be_trusted(clock):
    clock.now_ms = REGISTRY_TOKEN.now_ms
    terms = REGISTRY_TOKEN.requirements(asset="USDCx")
    refuse(terms, Signer(REGISTRY_TOKEN), match="names other parties")
    trusted = {REGISTRY_TOKEN.instrument.admin: REGISTRY_TOKEN.trusted_parties}
    scheme = ExactCantonClientScheme(Signer(REGISTRY_TOKEN), registry_trusted_parties=trusted)
    assert scheme.create_payment_payload(terms) == REGISTRY_TOKEN.signed().to_dict()
