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
import { parseMoney } from "@x402/core/utils";
import { isAttoNetwork } from "../../block";
import { validateAmount, validateRequirements } from "../../requirements";

/** Offers exact native ATTO payments in the authorization flow. */
export class ExactAttoScheme implements SchemeNetworkServer {
  readonly scheme = "exact";
  readonly defaultAssetTransferMethod = "native";
  readonly paymentFlows = {
    native: { supported: ["authorization"], default: "authorization" },
  } as const satisfies Record<string, PaymentFlowConfig>;
  private readonly moneyParsers: MoneyParser[] = [];

  /**
   * Appends a money parser to the price conversion chain.
   *
   * @param parser - Custom parser returning native atomic ATTO amounts.
   * @returns This scheme.
   */
  registerMoneyParser(parser: MoneyParser): this {
    this.moneyParsers.push(parser);
    return this;
  }

  /**
   * Validates explicit atomic prices or converts money through custom parsers.
   *
   * @param price - Resource price.
   * @param network - Selected network.
   * @returns Price in atomic ATTO.
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    if (!isAttoNetwork(network)) throw new Error("Unsupported Atto network");
    if (typeof price === "object" && price !== null && "amount" in price) {
      validateAmount(price.asset, price.amount);
      return { amount: price.amount, asset: price.asset, extra: price.extra ?? {} };
    }

    if (this.moneyParsers.length > 0) {
      const { amount } = parseMoney(price);
      for (const parser of this.moneyParsers) {
        const result = await parser(amount, network);
        if (result !== null) {
          validateAmount(result.asset, result.amount);
          return { amount: result.amount, asset: result.asset, extra: result.extra ?? {} };
        }
      }
    }
    throw new Error("Atto requires an explicit atomic AssetAmount or a custom money parser");
  }

  /**
   * Validates the exact payment requirements without adding metadata.
   *
   * @param requirements - Requirements assembled by the resource server.
   * @param supportedKind - Facilitator-supported kind metadata.
   * @param extensionKeys - Supported facilitator extension keys.
   * @returns Validated requirements.
   */
  async enhancePaymentRequirements(
    requirements: PaymentRequirements,
    supportedKind: SupportedKind,
    extensionKeys: string[],
  ): Promise<PaymentRequirements> {
    void supportedKind;
    void extensionKeys;
    if (requirements.scheme !== this.scheme || !isAttoNetwork(requirements.network)) {
      throw new Error("Expected exact payment requirements for a supported Atto network");
    }
    validateRequirements(requirements);
    return requirements;
  }
}
