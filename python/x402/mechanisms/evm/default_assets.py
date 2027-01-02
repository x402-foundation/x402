"""Default USD-pegged assets for EVM payment schemes.

Index 0 of each network list is the ``"$0.10"`` default. Extra entries enable
suffixed prices such as ``"1 USDT"`` via core ``parse_money``.
"""

from __future__ import annotations

from typing import Any, TypedDict

from .v1.constants import V1_NETWORK_CHAIN_IDS


class _ExactDefaultAssetInfoRequired(TypedDict):
    asset: str
    name: str
    version: str
    decimals: int
    symbol: str


class ExactDefaultAssetInfo(_ExactDefaultAssetInfoRequired, total=False):
    """Default stablecoin entry for EVM exact/upto/batch-settlement schemes."""

    asset_transfer_method: str
    supports_eip2612: bool


# EIP-3009 entries must leave asset_transfer_method unset.
DEFAULT_ASSETS: dict[str, list[ExactDefaultAssetInfo]] = {
    "eip155:8453": [
        {
            "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Base mainnet USDC
    "eip155:84532": [
        {
            "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Base Sepolia USDC
    "eip155:1": [
        {
            "asset": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Ethereum mainnet USDC
    "eip155:11155111": [
        {
            "asset": "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Ethereum Sepolia USDC
    "eip155:43114": [
        {
            "asset": "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Avalanche C-Chain USDC
    "eip155:43113": [
        {
            "asset": "0x5425890298aed601595a70AB815c96711a31Bc65",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Avalanche Fuji USDC
    "eip155:4326": [
        {
            "asset": "0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7",
            "name": "MegaUSD",
            "version": "1",
            "decimals": 18,
            "symbol": "MegaUSD",
            "asset_transfer_method": "permit2",
            "supports_eip2612": True,
        },
    ],  # MegaETH mainnet MegaUSD (no EIP-3009, supports EIP-2612)
    "eip155:143": [
        {
            "asset": "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Monad mainnet USDC
    "eip155:10143": [
        {
            "asset": "0x534b2f3A21130d7a60830c2Df862319e593943A3",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Monad testnet USDC
    "eip155:988": [
        {
            "asset": "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
            "name": "USDT0",
            "version": "1",
            "decimals": 6,
            "symbol": "USDT0",
        },
    ],  # Stable mainnet USDT0
    "eip155:2201": [
        {
            "asset": "0x78Cf24370174180738C5B8E352B6D14c83a6c9A9",
            "name": "USDT0",
            "version": "1",
            "decimals": 6,
            "symbol": "USDT0",
        },
    ],  # Stable testnet USDT0
    "eip155:137": [
        {
            "asset": "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Polygon mainnet USDC
    "eip155:80002": [
        {
            "asset": "0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Polygon Amoy USDC
    "eip155:42161": [
        {
            "asset": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
        {
            "asset": "0xD74f5255D557944cf7Dd0E45FF521520002D5748",
            "name": "Sperax USD",
            "version": "1",
            "decimals": 18,
            "symbol": "USDs",
            "asset_transfer_method": "permit2",
        },
    ],  # Arbitrum One USDC; Sperax USD is Permit2 only (no EIP-3009, permit does not set allowances)
    "eip155:421614": [
        {
            "asset": "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Arbitrum Sepolia USDC
    "eip155:31612": [
        {
            "asset": "0xdD468A1DDc392dcdbEf6db6e34E89AA338F9F186",
            "name": "Mezo USD",
            "version": "1",
            "decimals": 18,
            "symbol": "mUSD",
            "asset_transfer_method": "permit2",
            "supports_eip2612": True,
        },
    ],  # Mezo mainnet mUSD (no EIP-3009, supports EIP-2612)
    "eip155:31611": [
        {
            "asset": "0x118917a40FAF1CD7a13dB0Ef56C86De7973Ac503",
            "name": "Mezo USD",
            "version": "1",
            "decimals": 18,
            "symbol": "mUSD",
            "asset_transfer_method": "permit2",
            "supports_eip2612": True,
        },
    ],  # Mezo Testnet mUSD (no EIP-3009, supports EIP-2612)
    "eip155:723487": [
        {
            "asset": "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
            "name": "Stable Coin",
            "version": "1",
            "decimals": 6,
            "symbol": "SBC",
            "asset_transfer_method": "permit2",
            "supports_eip2612": True,
        },
    ],  # Radius Network SBC (no EIP-3009, supports EIP-2612)
    "eip155:72344": [
        {
            "asset": "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
            "name": "Stable Coin",
            "version": "1",
            "decimals": 6,
            "symbol": "SBC",
            "asset_transfer_method": "permit2",
            "supports_eip2612": True,
        },
    ],  # Radius Testnet SBC (no EIP-3009, supports EIP-2612)
    "eip155:36900": [
        {
            "asset": "0x9cb8142aEBBcdc60AF7c97Af897A67A8f3CA71C2",
            "name": "USDC.e",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC.e",
        },
    ],  # ADI Chain USDC.e (EIP-3009 supported)
    "eip155:190415": [
        {
            "asset": "0x401eCb1D350407f13ba348573E5630B83638E30D",
            "name": "Bridged USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC.e",
        },
    ],  # HPP mainnet USDC.e
    "eip155:181228": [
        {
            "asset": "0x401eCb1D350407f13ba348573E5630B83638E30D",
            "name": "Bridged USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC.e",
        },
    ],  # HPP Sepolia USDC.e
    "eip155:50": [
        {
            "asset": "0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # XDC Network mainnet USDC (Bridged USDC Standard, EIP-3009 supported)
    "eip155:51": [
        {
            "asset": "0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # XDC Apothem testnet USDC (Bridged USDC Standard, EIP-3009 supported)
    "eip155:38833": [
        {
            "asset": "0xA5b8BF902b2844dA17d4506cc827F7F1681735E7",
            "name": "USDC",
            "version": "1",
            "decimals": 6,
            "symbol": "USDC",
            "asset_transfer_method": "permit2",
        },
    ],  # Igra mainnet USDC (no EIP-3009, no EIP-2612)
    "eip155:14": [
        {
            "asset": "0xe7cd86e13AC4309349F30B3435a9d337750fC82D",
            "name": "USD\u20ae0",
            "version": "1",
            "decimals": 6,
            "symbol": "USDT0",
        },
    ],  # Flare mainnet USD₮0 (EIP-3009 supported)
    "eip155:42220": [
        {
            "asset": "0xcebA9300f2b948710d2653dD7B07f33A8B32118C",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
        {
            "asset": "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
            "name": "Tether USD",
            "version": "1",
            "decimals": 6,
            "symbol": "USDT",
        },
        {
            "asset": "0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771",
            "name": "Tether America USD",
            "version": "1",
            "decimals": 6,
            "symbol": "USAT",
        },
    ],  # Celo mainnet USDC, USDT, USAT (EIP-3009 supported)
    "eip155:11142220": [
        {
            "asset": "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Celo Sepolia testnet USDC (EIP-3009 supported)
    "eip155:1329": [
        {
            "asset": "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Sei mainnet USDC (EIP-3009 supported)
    "eip155:1328": [
        {
            "asset": "0x4fCF1784B31630811181f670Aea7A7bEF803eaED",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Sei testnet USDC (EIP-3009 supported)
    "eip155:5042": [
        {
            "asset": "0x3600000000000000000000000000000000000000",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Arc mainnet USDC (EIP-3009 supported)
    "eip155:5042002": [
        {
            "asset": "0x3600000000000000000000000000000000000000",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Arc Testnet USDC (EIP-3009 supported)
    "eip155:1776": [
        {
            "asset": "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Injective EVM mainnet USDC (EIP-3009 supported)
    "eip155:1439": [
        {
            "asset": "0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Injective EVM testnet USDC (EIP-3009 supported)
    "eip155:4663": [
        {
            "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
            "name": "Global Dollar",
            "version": "1",
            "decimals": 6,
            "symbol": "USDG",
        },
    ],  # Robinhood Chain mainnet USDG (EIP-3009 supported)
    "eip155:43111": [
        {
            "asset": "0xad11a8BEb98bbf61dbb1aa0F6d6F2ECD87b35afA",
            "name": "Bridged USDC (Stargate)",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC.e",
        },
    ],  # Hemi mainnet USDC.e (EIP-3009 supported)
    "eip155:743111": [
        {
            "asset": "0xD47971C7F5B1067d25cd45d30b2c9eb60de96443",
            "name": "USDC.e",
            "version": "1",
            "decimals": 6,
            "symbol": "USDC.e",
            "asset_transfer_method": "permit2",
        },
    ],  # Hemi testnet USDC.e (no EIP-3009, no EIP-2612)
    "eip155:480": [
        {
            "asset": "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # World Chain USDC
    "eip155:4801": [
        {
            "asset": "0x66145f38cBAC35Ca6F1Dfb4914dF98F1614aeA88",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # World Chain Sepolia USDC
    "eip155:10": [
        {
            "asset": "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
            "name": "USD Coin",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # OP Mainnet USDC
    "eip155:11155420": [
        {
            "asset": "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # OP Sepolia USDC
    "eip155:130": [
        {
            "asset": "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Unichain USDC
    "eip155:146": [
        {
            "asset": "0x29219dd400f2Bf60E5a23d13Be72B486D4038894",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Sonic USDC
    "eip155:999": [
        {
            "asset": "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # HyperEVM USDC
    "eip155:57073": [
        {
            "asset": "0x2D270e6886d130D724215A266106e6832161EAEd",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Ink USDC
    "eip155:59144": [
        {
            "asset": "0x176211869cA2b568f2A7D4EE941E073a821EE1ff",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Linea USDC
    "eip155:81224": [
        {
            "asset": "0xd996633a415985DBd7D6D12f4A4343E31f5037cf",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Codex USDC
    "eip155:98866": [
        {
            "asset": "0x222365EF19F7947e5484218551B56bb3965Aa7aF",
            "name": "USDC",
            "version": "2",
            "decimals": 6,
            "symbol": "USDC",
        },
    ],  # Plume USDC
}


def _resolve_network_key(network: str) -> str:
    """Map CAIP-2 or v1 legacy name to a ``DEFAULT_ASSETS`` key."""
    if network in DEFAULT_ASSETS:
        return network
    chain_id = V1_NETWORK_CHAIN_IDS.get(network)
    if chain_id is not None:
        return f"eip155:{chain_id}"
    return network


def get_default_asset(network: str, symbol: str | None = None) -> ExactDefaultAssetInfo:
    """Look up a default asset by network and optional ticker.

    Args:
        network: CAIP-2 or v1 network.
        symbol: Ticker; omit for the network default.

    Returns:
        Matching entry.

    Raises:
        ValueError: If network or ticker is unknown.
    """
    key = _resolve_network_key(network)
    assets = DEFAULT_ASSETS.get(key)
    if not assets:
        raise ValueError(f"No default asset configured for network {network}")
    if not symbol:
        return assets[0]
    normalized = symbol.upper()
    for entry in assets:
        if entry["symbol"].upper() == normalized:
            return entry
    raise ValueError(f"No {symbol} default asset configured for network {network}")


def find_default_asset(asset: str, network: str) -> ExactDefaultAssetInfo | None:
    """Reverse lookup by asset id (case-insensitive) and network.

    Args:
        asset: Asset address from payment requirements.
        network: CAIP-2 or v1 network.

    Returns:
        Matching entry, or ``None``.
    """
    key = _resolve_network_key(network)
    assets = DEFAULT_ASSETS.get(key)
    if not assets:
        return None
    normalized = asset.lower()
    for entry in assets:
        if entry["asset"].lower() == normalized:
            return entry
    return None


def default_asset_extra(asset_info: ExactDefaultAssetInfo) -> dict[str, Any]:
    """``extra`` fields a client needs to pay with a known default asset.

    EIP-3009 tokens always need name/version for their transferWithAuthorization domain.
    Permit2 tokens only need them if the token supports EIP-2612 (for gasless permit signing).
    Omitting name/version for permit2 tokens signals the client to skip EIP-2612 and use
    ERC-20 approval gas sponsoring instead.

    Args:
        asset_info: Default asset entry.

    Returns:
        EIP-712 domain and transfer method fields for ``extra``.
    """
    atm = asset_info.get("asset_transfer_method")
    include_eip712_domain = not atm or asset_info.get("supports_eip2612", False)

    extra: dict[str, Any] = {}
    if include_eip712_domain:
        extra["name"] = asset_info["name"]
        extra["version"] = asset_info["version"]
    if atm:
        extra["assetTransferMethod"] = atm
    return extra
