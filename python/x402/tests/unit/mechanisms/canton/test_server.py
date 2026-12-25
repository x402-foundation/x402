"""Prices and payment requirements of a merchant."""

import pytest

from x402.mechanisms.canton.exact import ExactCantonServerScheme
from x402.schemas import AssetAmount, SupportedKind

from .helpers import CANTON_COIN, FACILITATOR, NETWORK, STRANGER, SYNCHRONIZER

ADVERTISED = {"feePayer": FACILITATOR, "synchronizerId": SYNCHRONIZER}


@pytest.fixture
def scheme():
    return ExactCantonServerScheme()


def enhance(scheme, requirements, extra=ADVERTISED):
    kind = SupportedKind(x402_version=2, scheme="exact", network=NETWORK, extra=extra)
    return scheme.enhance_payment_requirements(requirements, kind, [])


def test_parses_explicit_amounts(scheme):
    price = {"amount": "100000000", "asset": "CC", "extra": {"memo": "order-1"}}
    expected = AssetAmount(amount="100000000", asset="CC", extra={"memo": "order-1"})
    assert scheme.parse_price(price, NETWORK) == expected
    assert scheme.parse_price(expected, NETWORK) == expected


@pytest.mark.parametrize(
    "price, message",
    [
        ("$0.01", "must be an AssetAmount"),
        (0.01, "must be an AssetAmount"),
        ({"amount": "1"}, "Asset must be specified"),
        (AssetAmount(amount="1", asset=""), "Asset must be specified"),
    ],
)
def test_refuses_other_prices(scheme, price, message):
    with pytest.raises(ValueError, match=message):
        scheme.parse_price(price, NETWORK)


def test_knows_the_decimals_of_canton_coin(scheme):
    assert scheme.get_asset_decimals("CC", NETWORK) == 10
    assert scheme.get_asset_decimals("USDCx", NETWORK) is None


def test_adds_what_the_facilitator_advertises(scheme):
    bare = {"feePayer": None, "synchronizerId": None, "assetTransferMethod": None}
    requirements = CANTON_COIN.requirements(bare)
    assert enhance(scheme, requirements) == CANTON_COIN.requirements()
    assert requirements == CANTON_COIN.requirements(bare)


def test_keeps_the_merchant_s_synchronizer_but_not_its_fee_payer(scheme):
    own = {"feePayer": STRANGER, "synchronizerId": "own::1220"}
    enhanced = enhance(scheme, CANTON_COIN.requirements(own))
    assert enhanced.extra["feePayer"] == FACILITATOR
    assert enhanced.extra["synchronizerId"] == "own::1220"


def test_adds_nothing_that_is_not_advertised(scheme):
    bare = {"feePayer": None, "synchronizerId": None}
    enhanced = enhance(scheme, CANTON_COIN.requirements(bare), extra=None)
    assert enhanced == CANTON_COIN.requirements(bare)


def test_the_asset_must_name_the_instrument(scheme):
    asset = str(CANTON_COIN.instrument)
    enhance(scheme, CANTON_COIN.requirements(asset="CC"))
    enhance(scheme, CANTON_COIN.requirements(asset=asset))
    enhance(scheme, CANTON_COIN.requirements({"instrumentId": None}, asset=asset))
    incomplete = {"instrumentId": {"id": "Amulet"}}
    for terms in (
        CANTON_COIN.requirements(asset=f"{STRANGER}::Amulet"),
        CANTON_COIN.requirements(incomplete, asset=asset),
    ):
        with pytest.raises(ValueError, match="does not name extra.instrumentId"):
            enhance(scheme, terms)
