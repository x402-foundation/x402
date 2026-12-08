import type {
  AssetAmount,
  Network,
  PaymentFlowConfig,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  SchemeServerHooks,
} from "@x402/core/types";
import { findDefaultAsset } from "../../defaultAssets";
import { authorizationKey } from "../../typedData";
import type { DeliveryStore } from "../../settlement";
import { NETWORKS } from "../../constants";
import type { FacilitatorTronSigner, TimePolicy } from "../../types";
import { checkTime, resolveTimePolicy } from "../../time";
import { normalizeAddress, uint256 } from "../../utils";
import { validatePayment, validateRequirements } from "../../validation";

export interface TronServerOptions extends TimePolicy {
  /** Atomic, durable resource-delivery claims shared across routes and workers. */
  deliveryStore: DeliveryStore;
  /** Bound remaining resource execution AND handoff, in seconds. Must be selected by the seller. */
  resourceProcessingSeconds: number;
  /** Fresh block timestamp reader for the route's network. Required before authorizing execution. */
  getChainTime?: FacilitatorTronSigner["getChainTime"];
}
type SupportedKindLike = {
  x402Version: number;
  scheme: string;
  network: Network;
  extra?: Record<string, unknown>;
};
/** TRON resource-server mechanism, including the seller's completion-budget gate. */
export class ExactTronScheme implements SchemeNetworkServer {
  readonly scheme = "exact";
  readonly defaultAssetTransferMethod = "tip3009";
  readonly paymentFlows = {
    tip3009: { supported: ["authorization"], default: "authorization" },
    permit2: { supported: ["authorization"], default: "authorization" },
  } as const satisfies Record<string, PaymentFlowConfig>;
  readonly schemeHooks: SchemeServerHooks;
  /**
   * Configure the seller's finite execution budget and chain-time source.
   *
   * @param options - Resource processing and verifier time bounds.
   */
  constructor(private readonly options: TronServerOptions) {
    if (
      !Number.isSafeInteger(options.resourceProcessingSeconds) ||
      options.resourceProcessingSeconds < 0
    )
      throw new Error("Invalid resource processing budget");
    if (!options.deliveryStore || typeof options.deliveryStore.claim !== "function")
      throw new Error("TRON resource server requires an atomic deliveryStore");
    const policy = resolveTimePolicy(options);
    this.schemeHooks = {
      onBeforeVerify: async ctx => {
        try {
          const payload = validatePayment(
            JSON.parse(JSON.stringify(ctx.paymentPayload)),
            JSON.parse(JSON.stringify(ctx.requirements)),
          );
          const reason = options.getChainTime
            ? await checkTime(
                { getChainTime: options.getChainTime },
                payload,
                policy,
                options.resourceProcessingSeconds,
              )
            : "chain_time_unavailable";
          if (reason) return { abort: true, reason };
        } catch (error) {
          return {
            abort: true,
            reason: error instanceof Error ? error.message : "invalid_payload",
          };
        }
      },
      onAfterVerify: async ctx => {
        if (!ctx.result.isValid) return;
        try {
          const terms = JSON.parse(JSON.stringify(ctx.requirements));
          const payload = validatePayment(JSON.parse(JSON.stringify(ctx.paymentPayload)), terms);
          const timing = options.getChainTime
            ? await checkTime(
                { getChainTime: options.getChainTime },
                payload,
                policy,
                options.resourceProcessingSeconds,
              )
            : "chain_time_unavailable";
          if (timing) return { abort: true, reason: timing };
          let claimed = false;
          try {
            claimed = await options.deliveryStore.claim(authorizationKey(payload, terms));
          } catch {
            return { abort: true, reason: "delivery_store_unavailable" };
          }
          if (!claimed) return { abort: true, reason: "payment_already_used" };
          // Durable claim latency also consumes the seller's budget. A failed final gate retains the claim.
          const finalTiming = options.getChainTime
            ? await checkTime(
                { getChainTime: options.getChainTime },
                payload,
                policy,
                options.resourceProcessingSeconds,
              )
            : "chain_time_unavailable";
          if (finalTiming) return { abort: true, reason: finalTiming };
        } catch (error) {
          return {
            abort: true,
            reason: error instanceof Error ? error.message : "invalid_payload",
          };
        }
      },
    };
  }
  /**
   * Convert exact USDT money strings, or accept explicitly configured atomic asset amounts.
   *
   * @param price - Decimal price or explicit asset amount.
   * @param network - Canonical TRON network.
   * @returns Exact atomic units and explicit method metadata.
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    const config = NETWORKS[network];
    if (!config) throw new Error("invalid_exact_tron_network_mismatch");
    if (typeof price === "object" && price !== null) {
      normalizeAddress(price.asset, true);
      uint256(price.amount);
      return { ...price, extra: price.extra ?? {} };
    }
    if (!config.usdt) throw new Error("Configure an explicit asset on this network");
    const text = String(price);
    const match = /^\$?([0-9]+)(?:\.([0-9]{1,6}))?(?: USDT)?$/.exec(text);
    if (!match) throw new Error("Price must be an exact decimal with at most six places");
    const amount = (
      BigInt(match[1]) * 1000000n +
      BigInt((match[2] ?? "").padEnd(6, "0"))
    ).toString();
    uint256(amount);
    return { amount, asset: config.usdt, extra: { assetTransferMethod: "permit2" } };
  }
  /**
   * Return decimals only for a configured USD-pegged default token.
   *
   * @param asset - TRC-20 address.
   * @param network - Canonical network.
   * @returns Six for known USDT, undefined otherwise.
   */
  getAssetDecimals(asset: string, network: Network): number | undefined {
    return findDefaultAsset(asset, network)?.decimals;
  }
  /**
   * Validate facilitator capabilities without silently changing selected methods.
   *
   * @param requirements - Server-selected terms.
   * @param kind - Advertised facilitator capability.
   * @param _ - Extension keys (unused).
   * @returns Unchanged validated terms.
   */
  async enhancePaymentRequirements(
    requirements: PaymentRequirements,
    kind: SupportedKindLike,
    _: string[],
  ): Promise<PaymentRequirements> {
    const method = validateRequirements(requirements);
    const methods = kind.extra?.supportedAssetTransferMethods;
    if (
      kind.x402Version !== 2 ||
      kind.scheme !== "exact" ||
      kind.network !== requirements.network ||
      !Array.isArray(methods) ||
      !methods.includes(method)
    )
      throw new Error("invalid_exact_tron_unsupported_asset_transfer_method");
    return requirements;
  }
}

export { MemoryDeliveryStore } from "../../settlement";
export type { DeliveryStore } from "../../settlement";
