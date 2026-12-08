import type { DefaultAsset, Network } from "@x402/core/types";
import { NETWORKS } from "./constants";
import { normalizeAddress } from "./utils";

/** Recognize only configured USDT defaults for core's balance/spend controls.
 *
 * @param asset - Public token address.
 * @param network - Canonical network.
 * @returns USD-pegged default asset metadata, or undefined.
 */
export function findDefaultAsset(asset: string, network: Network): DefaultAsset | undefined {
  const token = NETWORKS[network]?.usdt;
  if (!token) return undefined;
  try {
    return normalizeAddress(asset, true) === normalizeAddress(token, true)
      ? { asset: token, decimals: 6, symbol: "USDT" }
      : undefined;
  } catch {
    return undefined;
  }
}
