import type {
  DefaultAsset,
  DefaultAssetTable,
  FindDefaultAsset,
  GetDefaultAsset,
  Network,
  PaymentRequirements,
} from "@x402/core/types";
import { convertToTokenAmount } from "@x402/core/utils";
import { EVM_NETWORK_CHAIN_ID_MAP } from "./constants";

/**
 * Base stablecoin asset configuration shared across all EVM payment schemes.
 * Contains the core fields needed to identify and convert tokens.
 */
export type DefaultAssetInfo = DefaultAsset & {
  /** EIP-712 domain name (must match the token's domain separator) */
  name: string;
  /** EIP-712 domain version (must match the token's domain separator) */
  version: string;
};

/**
 * Extended asset configuration for the exact scheme.
 * Includes transfer method hints that control client-side behaviour.
 */
export type ExactDefaultAssetInfo = DefaultAssetInfo & {
  /**
   * Transfer method override: `"permit2"` for tokens that don't support EIP-3009.
   * Omit for EIP-3009 tokens (default behaviour).
   */
  assetTransferMethod?: string;
  /**
   * Set to `true` for permit2 tokens that implement EIP-2612 `permit()`.
   * Controls whether name/version are included in `extra` so the client can
   * sign a gasless EIP-2612 permit for Permit2 approval.
   */
  supportsEip2612?: boolean;
};

/** Default USD-pegged assets by CAIP-2 network; index 0 is the `"$0.10"` default. */
export const DEFAULT_ASSETS: DefaultAssetTable<ExactDefaultAssetInfo> = {
  "eip155:8453": [
    {
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Base mainnet USDC
  "eip155:84532": [
    {
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Base Sepolia USDC
  "eip155:1": [
    {
      asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Ethereum mainnet USDC
  "eip155:11155111": [
    {
      asset: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Ethereum Sepolia USDC
  "eip155:43114": [
    {
      asset: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Avalanche C-Chain USDC
  "eip155:43113": [
    {
      asset: "0x5425890298aed601595a70AB815c96711a31Bc65",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Avalanche Fuji USDC
  "eip155:4326": [
    {
      asset: "0xFAfDdbb3FC7688494971a79cc65DCa3EF82079E7",
      name: "MegaUSD",
      version: "1",
      decimals: 18,
      symbol: "MegaUSD",
      assetTransferMethod: "permit2",
      supportsEip2612: true,
    },
  ], // MegaETH mainnet MegaUSD (no EIP-3009, supports EIP-2612)
  "eip155:143": [
    {
      asset: "0x754704Bc059F8C67012fEd69BC8A327a5aafb603",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Monad mainnet USDC
  "eip155:10143": [
    {
      asset: "0x534b2f3A21130d7a60830c2Df862319e593943A3",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Monad testnet USDC
  "eip155:988": [
    {
      asset: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
      name: "USDT0",
      version: "1",
      decimals: 6,
      symbol: "USDT0",
    },
  ], // Stable mainnet USDT0
  "eip155:2201": [
    {
      asset: "0x78Cf24370174180738C5B8E352B6D14c83a6c9A9",
      name: "USDT0",
      version: "1",
      decimals: 6,
      symbol: "USDT0",
    },
  ], // Stable testnet USDT0
  "eip155:137": [
    {
      asset: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Polygon mainnet USDC
  "eip155:80002": [
    {
      asset: "0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Polygon Amoy USDC
  "eip155:42161": [
    {
      asset: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
    {
      asset: "0xD74f5255D557944cf7Dd0E45FF521520002D5748",
      name: "Sperax USD",
      version: "1",
      decimals: 18,
      symbol: "USDs",
      assetTransferMethod: "permit2",
    },
  ], // Arbitrum One USDC, Sperax USD (no EIP-3009; permit() does not set allowances, so no EIP-2612)
  "eip155:421614": [
    {
      asset: "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Arbitrum Sepolia USDC
  "eip155:31612": [
    {
      asset: "0xdD468A1DDc392dcdbEf6db6e34E89AA338F9F186",
      name: "Mezo USD",
      version: "1",
      decimals: 18,
      symbol: "mUSD",
      assetTransferMethod: "permit2",
      supportsEip2612: true,
    },
  ], // Mezo mainnet mUSD (no EIP-3009, supports EIP-2612)
  "eip155:31611": [
    {
      asset: "0x118917a40FAF1CD7a13dB0Ef56C86De7973Ac503",
      name: "Mezo USD",
      version: "1",
      decimals: 18,
      symbol: "mUSD",
      assetTransferMethod: "permit2",
      supportsEip2612: true,
    },
  ], // Mezo Testnet mUSD (no EIP-3009, supports EIP-2612)
  "eip155:723487": [
    {
      asset: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
      name: "Stable Coin",
      version: "1",
      decimals: 6,
      symbol: "SBC",
      assetTransferMethod: "permit2",
      supportsEip2612: true,
    },
  ], // Radius Network SBC (no EIP-3009, supports EIP-2612)
  "eip155:72344": [
    {
      asset: "0x33ad9e4BD16B69B5BFdED37D8B5D9fF9aba014Fb",
      name: "Stable Coin",
      version: "1",
      decimals: 6,
      symbol: "SBC",
      assetTransferMethod: "permit2",
      supportsEip2612: true,
    },
  ], // Radius Testnet SBC (no EIP-3009, supports EIP-2612)
  "eip155:36900": [
    {
      asset: "0x9cb8142aEBBcdc60AF7c97Af897A67A8f3CA71C2",
      name: "USDC.e",
      version: "2",
      decimals: 6,
      symbol: "USDC.e",
    },
  ], // ADI Chain USDC.e (EIP-3009 supported)
  "eip155:190415": [
    {
      asset: "0x401eCb1D350407f13ba348573E5630B83638E30D",
      name: "Bridged USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC.e",
    },
  ], // HPP mainnet USDC.e
  "eip155:181228": [
    {
      asset: "0x401eCb1D350407f13ba348573E5630B83638E30D",
      name: "Bridged USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC.e",
    },
  ], // HPP Sepolia USDC.e
  "eip155:50": [
    {
      asset: "0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // XDC Network mainnet USDC (Bridged USDC Standard, EIP-3009 supported)
  "eip155:51": [
    {
      asset: "0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // XDC Apothem testnet USDC (Bridged USDC Standard, EIP-3009 supported)
  "eip155:38833": [
    {
      asset: "0xA5b8BF902b2844dA17d4506cc827F7F1681735E7",
      name: "USDC",
      version: "1",
      decimals: 6,
      symbol: "USDC",
      assetTransferMethod: "permit2",
    },
  ], // Igra mainnet USDC (no EIP-3009, no EIP-2612)
  "eip155:14": [
    {
      asset: "0xe7cd86e13AC4309349F30B3435a9d337750fC82D",
      name: "USD\u20AE0",
      version: "1",
      decimals: 6,
      symbol: "USDT0",
    },
  ], // Flare mainnet USD₮0 (EIP-3009 supported)
  "eip155:42220": [
    {
      asset: "0xcebA9300f2b948710d2653dD7B07f33A8B32118C",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
    {
      asset: "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e",
      name: "Tether USD",
      version: "1",
      decimals: 6,
      symbol: "USDT",
    },
    {
      asset: "0xD2ab3C9A02DBBAB236BfEC45D1d755DF4267F771",
      name: "Tether America USD",
      version: "1",
      decimals: 6,
      symbol: "USAT",
    },
  ], // Celo mainnet USDC, USDT, USAT (EIP-3009 supported)
  "eip155:11142220": [
    {
      asset: "0x01C5C0122039549AD1493B8220cABEdD739BC44E",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Celo Sepolia testnet USDC (EIP-3009 supported)
  "eip155:1329": [
    {
      asset: "0xe15fC38F6D8c56aF07bbCBe3BAf5708A2Bf42392",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Sei mainnet USDC (EIP-3009 supported)
  "eip155:1328": [
    {
      asset: "0x4fCF1784B31630811181f670Aea7A7bEF803eaED",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Sei testnet USDC (EIP-3009 supported)
  "eip155:5042": [
    {
      asset: "0x3600000000000000000000000000000000000000",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Arc mainnet USDC (EIP-3009 supported)
  "eip155:5042002": [
    {
      asset: "0x3600000000000000000000000000000000000000",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Arc Testnet USDC (EIP-3009 supported)
  "eip155:1776": [
    {
      asset: "0xa00C59fF5a080D2b954d0c75e46E22a0c371235a",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Injective EVM mainnet USDC (EIP-3009 supported)
  "eip155:1439": [
    {
      asset: "0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Injective EVM testnet USDC (EIP-3009 supported)
  "eip155:4663": [
    {
      asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
      name: "Global Dollar",
      version: "1",
      decimals: 6,
      symbol: "USDG",
    },
  ], // Robinhood Chain mainnet USDG (EIP-3009 supported)
  "eip155:43111": [
    {
      asset: "0xad11a8BEb98bbf61dbb1aa0F6d6F2ECD87b35afA",
      name: "Bridged USDC (Stargate)",
      version: "2",
      decimals: 6,
      symbol: "USDC.e",
    },
  ], // Hemi mainnet USDC.e (EIP-3009 supported)
  "eip155:743111": [
    {
      asset: "0xD47971C7F5B1067d25cd45d30b2c9eb60de96443",
      name: "USDC.e",
      version: "1",
      decimals: 6,
      symbol: "USDC.e",
      assetTransferMethod: "permit2",
    },
  ], // Hemi testnet USDC.e (no EIP-3009, no EIP-2612)
  "eip155:480": [
    {
      asset: "0x79A02482A880bCE3F13e09Da970dC34db4CD24d1",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // World Chain USDC
  "eip155:4801": [
    {
      asset: "0x66145f38cBAC35Ca6F1Dfb4914dF98F1614aeA88",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // World Chain Sepolia USDC
  "eip155:10": [
    {
      asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
      name: "USD Coin",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // OP Mainnet USDC
  "eip155:11155420": [
    {
      asset: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // OP Sepolia USDC
  "eip155:130": [
    {
      asset: "0x078D782b760474a361dDA0AF3839290b0EF57AD6",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Unichain USDC
  "eip155:146": [
    {
      asset: "0x29219dd400f2Bf60E5a23d13Be72B486D4038894",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Sonic USDC
  "eip155:999": [
    {
      asset: "0xb88339CB7199b77E23DB6E890353E22632Ba630f",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // HyperEVM USDC
  "eip155:57073": [
    {
      asset: "0x2D270e6886d130D724215A266106e6832161EAEd",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Ink USDC
  "eip155:59144": [
    {
      asset: "0x176211869cA2b568f2A7D4EE941E073a821EE1ff",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Linea USDC
  "eip155:81224": [
    {
      asset: "0xd996633a415985DBd7D6D12f4A4343E31f5037cf",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Codex USDC
  "eip155:98866": [
    {
      asset: "0x222365EF19F7947e5484218551B56bb3965Aa7aF",
      name: "USDC",
      version: "2",
      decimals: 6,
      symbol: "USDC",
    },
  ], // Plume USDC
};

/**
 * ERC-20 address of the native gas token, by CAIP-2 network.
 */
export const NATIVE_GAS_TOKENS = {
  "eip155:5042": "0x3600000000000000000000000000000000000000",
  "eip155:5042002": "0x3600000000000000000000000000000000000000",
} as const satisfies Record<string, `0x${string}`>;

/**
 * Map CAIP-2 or v1 legacy name to a {@link DEFAULT_ASSETS} key.
 *
 * @param network - CAIP-2 or legacy EVM network id
 * @returns Normalized CAIP-2 network key
 */
function resolveNetworkKey(network: Network): string {
  if (network in DEFAULT_ASSETS) {
    return network;
  }
  const chainId = EVM_NETWORK_CHAIN_ID_MAP[network as keyof typeof EVM_NETWORK_CHAIN_ID_MAP];
  if (chainId !== undefined) {
    return `eip155:${chainId}`;
  }
  return network;
}

/**
 * Look up a default asset by network and optional ticker.
 *
 * @param network - CAIP-2 or v1 network
 * @param symbol - Ticker; omit for the network default
 * @returns Matching entry
 * @throws If network or ticker is unknown
 */
export const getDefaultAsset: GetDefaultAsset<ExactDefaultAssetInfo> = (network, symbol?) => {
  const key = resolveNetworkKey(network);
  const assets = DEFAULT_ASSETS[key];
  if (!assets || assets.length === 0) {
    throw new Error(`No default asset configured for network ${network}`);
  }
  if (!symbol) {
    return assets[0];
  }
  const normalized = symbol.toUpperCase();
  const match = assets.find(entry => entry.symbol.toUpperCase() === normalized);
  if (!match) {
    throw new Error(`No ${symbol} default asset configured for network ${network}`);
  }
  return match;
};

/**
 * Reverse lookup by asset id (case-insensitive) and network.
 *
 * @param asset - Asset address from payment requirements
 * @param network - CAIP-2 or v1 network
 * @returns Matching entry, or undefined
 */
export const findDefaultAsset: FindDefaultAsset<ExactDefaultAssetInfo> = (asset, network) => {
  if (typeof asset !== "string") {
    return undefined;
  }
  const key = resolveNetworkKey(network);
  const assets = DEFAULT_ASSETS[key];
  if (!assets) {
    return undefined;
  }
  const normalized = asset.toLowerCase();
  return assets.find(entry => entry.asset.toLowerCase() === normalized);
};

/**
 * Requirement amount in atomic units. A dotted amount is converted with the decimals of the
 * default asset; any other amount is returned unchanged.
 *
 * @param requirements - Requirements carrying the amount, asset and network
 * @returns The amount in atomic units
 * @throws If the amount is dotted and the asset is not a known default
 */
export function toAtomicAmount(
  requirements: Pick<PaymentRequirements, "amount" | "asset" | "network">,
): string {
  const { amount, asset, network } = requirements;
  if (!amount.includes(".")) {
    return amount;
  }
  const defaultAsset = findDefaultAsset(asset, network);
  if (!defaultAsset) {
    throw new Error(
      `Token ${asset} is not a registered asset for network ${network}; provide amount in atomic units`,
    );
  }
  return convertToTokenAmount(amount, defaultAsset.decimals);
}

/**
 * `extra` fields a client needs to pay with a known default asset.
 *
 * EIP-3009 tokens always need name/version for their transferWithAuthorization domain.
 * Permit2 tokens only need them if the token supports EIP-2612 (for gasless permit signing).
 * Omitting name/version for permit2 tokens signals the client to skip EIP-2612 and use
 * ERC-20 approval gas sponsoring instead.
 *
 * @param assetInfo - Default asset entry
 * @returns EIP-712 domain and transfer method fields for `extra`
 */
export function defaultAssetExtra(assetInfo: ExactDefaultAssetInfo): Record<string, unknown> {
  const includeEip712Domain = !assetInfo.assetTransferMethod || assetInfo.supportsEip2612;
  return {
    ...(includeEip712Domain && {
      name: assetInfo.name,
      version: assetInfo.version,
    }),
    ...(assetInfo.assetTransferMethod && {
      assetTransferMethod: assetInfo.assetTransferMethod,
    }),
  };
}
