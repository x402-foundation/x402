import type {
  AssetAmount,
  Network,
  PaymentFlowConfig,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  MoneyParser,
} from "@x402/core/types";
import { resolvePercentAmount } from "@x402/core/server";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";
import { findDefaultAsset, getDefaultAsset } from "../../defaultAssets";
import { createRpcClient } from "../../utils";
import {
  assertWithinCapabilities,
  CANONICAL_AMOUNT,
  type ExactSvmSplitConfig,
  getSplitCapabilities,
  parsePaymentLegs,
  usesSplitTerms,
} from "../splits";

/** Options for the server-side {@link ExactSvmScheme}. */
export interface ExactSvmServerOptions {
  /**
   * RPC endpoint used to fetch a recent blockhash to embed in the 402
   * challenge (`extra.recentBlockhash`). When omitted, no blockhash is embedded
   * and the client fetches its own — see {@link import('../../utils').resolveBlockhash}.
   */
  rpcUrl?: string;
}

/**
 * SVM server implementation for the Exact payment scheme.
 */
export class ExactSvmScheme implements SchemeNetworkServer {
  readonly scheme = "exact";
  readonly defaultAssetTransferMethod = "default";
  readonly paymentFlows = {
    default: { supported: ["authorization", "upfront"], default: "authorization" },
  } as const satisfies Record<string, PaymentFlowConfig>;
  readonly dynamicExtraFields = ["recentBlockhash", "lastValidBlockHeight"];
  private moneyParsers: MoneyParser[] = [];

  /**
   * Construct the server-side exact scheme.
   *
   * @param options - Optional server configuration (e.g. an `rpcUrl` to embed a
   *   recent blockhash in the challenge).
   */
  constructor(private readonly options: ExactSvmServerOptions = {}) {}

  /**
   * Register a custom money parser in the parser chain.
   * Multiple parsers can be registered - they will be tried in registration order.
   * Each parser receives a decimal string (e.g., "1.50" for $1.50).
   * If a parser returns null, the next parser in the chain will be tried.
   * The default parser is always the final fallback.
   *
   * @param parser - Custom function to convert amount to AssetAmount (or null to skip)
   * @returns The service instance for chaining
   */
  registerMoneyParser(parser: MoneyParser): ExactSvmScheme {
    this.moneyParsers.push(parser);
    return this;
  }

  /**
   * Decimals for a known default asset, or undefined.
   *
   * @param asset - Asset address or symbol
   * @param network - Target network
   * @returns Decimals when the asset is a known default; otherwise undefined
   */
  getAssetDecimals(asset: string, network: Network): number | undefined {
    return findDefaultAsset(asset, network)?.decimals;
  }

  /**
   * Parses a price into an asset amount.
   * If price is already an AssetAmount, returns it directly.
   * If price is Money (string | number), parses to decimal and tries custom parsers.
   * Falls back to default conversion if all custom parsers return null.
   *
   * @param price - The price to parse
   * @param network - The network to use
   * @returns Promise that resolves to the parsed asset amount
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    // If already an AssetAmount, return it directly
    if (typeof price === "object" && price !== null && "amount" in price) {
      if (!price.asset) {
        throw new Error(`Asset address must be specified for AssetAmount on network ${network}`);
      }
      return {
        amount: price.amount,
        asset: price.asset,
        extra: price.extra || {},
      };
    }

    const { amount, symbol } = parseMoney(price);

    // Try each custom money parser in order
    for (const parser of this.moneyParsers) {
      const result = await parser(amount, network);
      if (result !== null) {
        return result;
      }
    }

    // All custom parsers returned null, use default conversion
    return this.defaultMoneyConversion(amount, network, symbol);
  }

  /**
   * Build payment requirements for this scheme/network combination
   *
   * @param paymentRequirements - The base payment requirements
   * @param supportedKind - The supported kind configuration
   * @param supportedKind.x402Version - The x402 protocol version
   * @param supportedKind.scheme - The payment scheme
   * @param supportedKind.network - The network identifier
   * @param supportedKind.extra - Extra metadata including feePayer address
   * @param extensionKeys - Extension keys supported by the facilitator
   * @returns Enhanced payment requirements with feePayer in extra
   */
  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
    supportedKind: {
      x402Version: number;
      scheme: string;
      network: Network;
      extra?: Record<string, unknown>;
    },
    extensionKeys: string[],
  ): Promise<PaymentRequirements> {
    // Mark unused parameters to satisfy linter
    void extensionKeys;

    const extra: Record<string, unknown> = {
      ...paymentRequirements.extra,
      // The facilitator provides its address as the fee payer for transaction fees.
      feePayer: supportedKind.extra?.feePayer,
    };
    // Forward the facilitator's accepted transaction message versions so the
    // client can build one it will sign. Absent means version 0 only.
    if (supportedKind.extra && "transactionVersions" in supportedKind.extra) {
      const versions = supportedKind.extra.transactionVersions;
      extra.transactionVersions = Array.isArray(versions) ? [...versions] : versions;
    }

    const splits = paymentRequirements.extra?.splits;
    if (Array.isArray(splits)) {
      extra.splits = await this.resolveSplitAmounts(splits, paymentRequirements);
    }

    // A server MUST NOT issue splits the selected facilitator does not
    // advertise (§5.5), so a misconfigured route fails here rather than as a
    // verify rejection after the client has signed.
    const resolvedRequirements = { ...paymentRequirements, extra };
    if (usesSplitTerms(resolvedRequirements)) {
      assertWithinCapabilities(
        parsePaymentLegs(resolvedRequirements),
        getSplitCapabilities(supportedKind.extra),
      );
    }

    // When an RPC is configured, embed a fresh blockhash in the challenge so
    // the client can build its transaction without its own RPC round-trip and
    // against the same RPC that will settle it. The client reads it via
    // `resolveBlockhash`. Best-effort: on failure the field is omitted and the
    // client falls back to fetching its own.
    if (this.options.rpcUrl) {
      try {
        const rpc = createRpcClient(supportedKind.network, this.options.rpcUrl);
        const { value } = await rpc.getLatestBlockhash().send();
        extra.recentBlockhash = value.blockhash;
        extra.lastValidBlockHeight = value.lastValidBlockHeight.toString();
      } catch {
        // Leave the blockhash out; the client resolves one itself.
      }
    }

    return { ...paymentRequirements, extra };
  }

  /**
   * Resolves each `extra.splits[].amount` to base units. Malformed entries pass
   * through for `parsePaymentLegs` to reject.
   *
   * @param splits - The route's configured splits
   * @param requirements - Requirements whose `amount` is the total the splits carve from
   * @returns The splits with base-unit amounts
   */
  private resolveSplitAmounts(
    splits: Array<Partial<ExactSvmSplitConfig> | null>,
    requirements: PaymentRequirements,
  ): Promise<unknown[]> {
    return Promise.all(
      splits.map(async split => {
        if (split?.amount === undefined) return split;
        return { ...split, amount: await this.resolveSplitAmount(split.amount, requirements) };
      }),
    );
  }

  /**
   * Resolves one split amount: base-unit strings pass through, `"10%"` is a
   * share of the total floored to a base unit (the primary `payTo` keeps the
   * remainder), anything else goes through {@link parsePrice} and must be in
   * the requirements' asset.
   *
   * @param amount - Configured split amount
   * @param requirements - Requirements carrying the total amount, asset and network
   * @returns The amount in base units
   */
  private async resolveSplitAmount(
    amount: ExactSvmSplitConfig["amount"],
    requirements: PaymentRequirements,
  ): Promise<string> {
    if (typeof amount === "string" && CANONICAL_AMOUNT.test(amount)) return amount;

    const percentAmount =
      typeof amount === "string"
        ? resolvePercentAmount(amount, BigInt(requirements.amount))
        : undefined;
    if (percentAmount !== undefined) return percentAmount.toString();

    const parsed = await this.parsePrice(amount, requirements.network);
    if (parsed.asset !== requirements.asset) {
      throw new Error(
        `Split amount asset ${parsed.asset} does not match the payment asset ${requirements.asset}`,
      );
    }
    return parsed.amount;
  }

  /**
   * Default money conversion implementation.
   * Converts decimal amount to a supported stablecoin on the specified network.
   *
   * @param amount - The decimal amount (e.g., 1.50)
   * @param network - The network to use
   * @param symbol - Optional ticker from a suffixed price
   * @returns The parsed asset amount in USDC
   */
  private defaultMoneyConversion(amount: string, network: Network, symbol?: string): AssetAmount {
    const assetInfo = getDefaultAsset(network, symbol);
    const tokenAmount = convertToTokenAmount(amount, assetInfo.decimals);

    return {
      amount: tokenAmount,
      asset: assetInfo.asset,
      extra: {},
    };
  }
}
