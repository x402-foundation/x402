import type {
  AssetAmount,
  MoneyParser,
  Network,
  PaymentFlowConfig,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  SupportedKind,
} from "@x402/core/types";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";
import { SCHEME_UPTO } from "../../constants";
import { findDefaultAsset, getDefaultAsset } from "../../defaultAssets";
import { getUptoContracts } from "../../types";
import {
  CASPER_ACCOUNTHASH_REGEX,
  isValidCasperAddress,
  isValidContractPackageHash,
} from "../../utils";
import {
  ErrAmountMustBeString,
  ErrFailedToConvertAmount,
  ErrFailedToParseAmount,
  ErrInvalidAsset,
  ErrInvalidPayTo,
  ErrMissingFacilitatorAddress,
  ErrNoDefaultAsset,
  ErrUptoNotDeployed,
} from "./errors";

const POSITIVE_INTEGER_REGEX = /^[1-9]\d*$/;
const MAX_U64 = 2n ** 64n - 1n;
const MAX_U256 = 2n ** 256n - 1n;

/**
 * Message of an unknown thrown value.
 *
 * @param error - Thrown value
 * @returns Its message
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a decimal string has more fractional digits than the token supports.
 *
 * @param amount - Decimal string
 * @param decimals - Token decimals
 * @returns True when atomic units would be fractional
 */
function hasFractionalAtomicUnits(amount: string, decimals: number): boolean {
  const [, fraction = ""] = amount.split(".");
  return fraction.replace(/0+$/, "").length > decimals;
}

/**
 * Checks the asset is a package hash and the amount a positive u256 integer.
 *
 * @param asset - Asset package hash
 * @param amount - Atomic amount string
 */
function validateAssetAmount(asset: string, amount: string): void {
  if (!isValidContractPackageHash(asset)) {
    throw new Error(`${ErrInvalidAsset}: ${asset}`);
  }
  if (
    typeof amount !== "string" ||
    !POSITIVE_INTEGER_REGEX.test(amount) ||
    BigInt(amount) > MAX_U256
  ) {
    throw new Error(
      `${ErrFailedToParseAmount}: amount must be a positive U256 integer in atomic units`,
    );
  }
}

/**
 * Fills the default asset, converts decimal amounts to atomic units, and validates
 * asset, amount and payTo.
 *
 * @param requirements - Payment requirements
 * @returns Normalized copy with `extra` initialised
 */
function normalizeRequirements(requirements: PaymentRequirements): PaymentRequirements {
  const result: PaymentRequirements = { ...requirements };

  if (!result.asset) {
    try {
      result.asset = getDefaultAsset(result.network).asset;
    } catch (error) {
      throw new Error(`${ErrNoDefaultAsset}: ${messageOf(error)}`);
    }
  }

  if (result.amount.includes(".")) {
    const info = findDefaultAsset(result.asset, result.network);
    if (!info) {
      throw new Error(
        `${ErrFailedToParseAmount}: unknown asset ${result.asset} on network ${result.network}`,
      );
    }
    if (hasFractionalAtomicUnits(result.amount.trim(), info.decimals)) {
      throw new Error(`${ErrFailedToParseAmount}: amount requires fractional atomic units`);
    }
    let atomic: string;
    try {
      atomic = convertToTokenAmount(result.amount.trim(), info.decimals);
    } catch (error) {
      throw new Error(`${ErrFailedToParseAmount}: ${messageOf(error)}`);
    }
    if (BigInt(atomic) > MAX_U64) {
      throw new Error(`${ErrFailedToParseAmount}: amount overflows uint64`);
    }
    result.amount = atomic;
  }

  validateAssetAmount(result.asset, result.amount);

  if (!isValidCasperAddress(result.payTo)) {
    throw new Error(`${ErrInvalidPayTo}: ${result.payTo}`);
  }

  result.extra = { ...(result.extra ?? {}) };
  return result;
}

/**
 * Casper server implementation for the upto payment scheme.
 */
export class UptoCasperScheme implements SchemeNetworkServer {
  readonly scheme = SCHEME_UPTO;
  readonly defaultAssetTransferMethod = "default";
  readonly paymentFlows = {
    default: { supported: ["authorization"], default: "authorization" },
  } as const satisfies Record<string, PaymentFlowConfig>;
  private moneyParsers: MoneyParser[] = [];

  /**
   * Register a custom money parser, tried in registration order.
   *
   * @param parser - Money parser
   * @returns This scheme
   */
  registerMoneyParser(parser: MoneyParser): this {
    this.moneyParsers.push(parser);
    return this;
  }

  /**
   * Decimals for a known default asset, or undefined.
   *
   * @param asset - Asset package hash
   * @param network - Network identifier
   * @returns Token decimals
   */
  getAssetDecimals(asset: string, network: Network): number | undefined {
    return findDefaultAsset(asset, network)?.decimals;
  }

  /**
   * Parse a price into an asset amount. Pricing is network-asset logic, so it does
   * not require an upto deployment.
   *
   * @param price - Price value
   * @param network - Network identifier
   * @returns Asset amount
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    if (typeof price === "object" && price !== null && "amount" in price) {
      if (typeof price.amount !== "string") {
        throw new Error(ErrAmountMustBeString);
      }
      const result: AssetAmount = {
        amount: price.amount,
        asset: price.asset ?? "",
        extra: price.extra || {},
      };
      validateAssetAmount(result.asset, result.amount);
      return result;
    }

    const { amount, symbol } = parseMoney(price);

    for (const parser of this.moneyParsers) {
      let result: AssetAmount | null;
      try {
        result = await parser(amount, network);
      } catch {
        // A failing parser is skipped, like Go.
        continue;
      }
      if (result !== null && result !== undefined) {
        validateAssetAmount(result.asset, result.amount);
        return result;
      }
    }

    return this.defaultMoneyConversion(amount, network, symbol);
  }

  /**
   * Validate and enrich payment requirements.
   *
   * @param paymentRequirements - Base payment requirements
   * @param supportedKind - Facilitator supported kind
   * @param extensionKeys - Supported extension keys
   * @returns Enhanced payment requirements
   */
  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
    supportedKind: SupportedKind,
    extensionKeys: string[],
  ): Promise<PaymentRequirements> {
    try {
      getUptoContracts(paymentRequirements.network);
    } catch (error) {
      throw new Error(`${ErrUptoNotDeployed}: ${messageOf(error)}`);
    }

    const requirements = normalizeRequirements(paymentRequirements);

    const facilitator = supportedKind.extra?.facilitatorAddress;
    if (typeof facilitator !== "string" || !CASPER_ACCOUNTHASH_REGEX.test(facilitator)) {
      throw new Error(ErrMissingFacilitatorAddress);
    }

    const extra = requirements.extra as Record<string, unknown>;
    if (supportedKind.extra) {
      for (const key of extensionKeys) {
        if (Object.prototype.hasOwnProperty.call(supportedKind.extra, key)) {
          extra[key] = supportedKind.extra[key];
        }
      }
    }
    // Set last so an extension key cannot overwrite the validated, normalized value.
    extra.facilitatorAddress = facilitator.toLowerCase();

    return requirements;
  }

  /**
   * Converts a decimal amount to a default-asset AssetAmount. The signed domain is
   * Permit2's, so there is no token name/version in `extra`.
   *
   * @param amount - Decimal amount string
   * @param network - Target network
   * @param symbol - Optional ticker from a suffixed price
   * @returns The converted asset amount
   */
  private defaultMoneyConversion(amount: string, network: Network, symbol?: string): AssetAmount {
    const asset = getDefaultAsset(network, symbol);
    if (hasFractionalAtomicUnits(amount, asset.decimals)) {
      throw new Error(`${ErrFailedToConvertAmount}: price requires fractional atomic units`);
    }
    let tokenAmount: string;
    try {
      tokenAmount = convertToTokenAmount(amount, asset.decimals);
    } catch (error) {
      throw new Error(`${ErrFailedToConvertAmount}: ${messageOf(error)}`);
    }
    validateAssetAmount(asset.asset, tokenAmount);
    return { amount: tokenAmount, asset: asset.asset, extra: {} };
  }
}
