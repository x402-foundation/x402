"""Default assets for Canton payment schemes."""

from typing import TypedDict

from .constants import (
    CANTON_COIN_ALIAS,
    CANTON_COIN_INSTRUMENT_ID,
    CANTON_COIN_SYMBOL,
    LEDGER_DECIMALS,
    is_canton_network,
)


class CantonDefaultAsset(TypedDict):
    asset: str
    decimals: int
    symbol: str


CANTON_COIN: CantonDefaultAsset = {
    "asset": CANTON_COIN_SYMBOL,
    "decimals": LEDGER_DECIMALS,
    "symbol": CANTON_COIN_SYMBOL,
}


def find_default_asset(asset: str, network: str) -> CantonDefaultAsset | None:
    """Return Canton Coin for its symbol, alias or instrument on a Canton network, else None."""
    names = (CANTON_COIN_SYMBOL, CANTON_COIN_ALIAS, CANTON_COIN_INSTRUMENT_ID)
    if is_canton_network(network) and (
        asset in names or asset.endswith(f"::{CANTON_COIN_INSTRUMENT_ID}")
    ):
        return CANTON_COIN
    return None
