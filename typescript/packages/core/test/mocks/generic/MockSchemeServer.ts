import {
  PaymentFlowConfig,
  SchemeNetworkServer,
  SchemeServerHooks,
} from "../../../src/types/mechanisms";
import { AssetAmount, Network, Price } from "../../../src/types";
import { PaymentRequirementsV2 } from "../../../src/types/payments";
import type { SupportedKind } from "../../../src/types/facilitator";

/**
 * Mock scheme network server for testing.
 */
export class MockSchemeNetworkServer implements SchemeNetworkServer {
  public readonly scheme: string;
  public readonly defaultAssetTransferMethod = "default";
  public readonly paymentFlows: Readonly<Record<string, PaymentFlowConfig>> = {
    default: { supported: ["authorization"], default: "authorization" },
  };
  public readonly schemeHooks?: SchemeServerHooks;
  public settleOnCancel?: SchemeNetworkServer["settleOnCancel"];
  private parsePriceResult: AssetAmount | Error;
  private enhanceResult: PaymentRequirementsV2 | Error | null = null;
  private assetDecimalsResult: number | undefined | null = null;

  // Call tracking
  public parsePriceCalls: Array<{ price: Price; network: Network }> = [];
  public enhanceCalls: Array<{
    requirements: PaymentRequirementsV2;
    supportedKind: SupportedKind;
  }> = [];

  /**
   *
   * @param scheme
   * @param parsePriceResult
   */
  constructor(
    scheme: string,
    parsePriceResult: AssetAmount = { amount: "1000000", asset: "USDC", extra: {} },
    schemeHooks?: SchemeServerHooks,
  ) {
    this.scheme = scheme;
    this.parsePriceResult = parsePriceResult;
    this.schemeHooks = schemeHooks;
  }

  /**
   *
   * @param price
   * @param network
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    this.parsePriceCalls.push({ price, network });

    if (this.parsePriceResult instanceof Error) {
      throw this.parsePriceResult;
    }
    return this.parsePriceResult;
  }

  /**
   *
   * @param paymentRequirements
   * @param supportedKind
   * @param supportedKind.x402Version
   * @param supportedKind.scheme
   * @param supportedKind.network
   * @param supportedKind.extra
   * @param facilitatorExtensions
   */
  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirementsV2,
    _supportedKind: SupportedKind,
    _facilitatorExtensions: string[],
  ): Promise<PaymentRequirementsV2> {
    this.enhanceCalls.push({ requirements: paymentRequirements, supportedKind: _supportedKind });

    if (this.enhanceResult instanceof Error) {
      throw this.enhanceResult;
    }

    // If no custom result, return the input
    return this.enhanceResult || paymentRequirements;
  }

  getAssetDecimals(_asset: string, _network: Network): number | undefined {
    if (this.assetDecimalsResult === null) {
      return 6;
    }
    return this.assetDecimalsResult;
  }

  // Helper methods for test configuration
  /**
   *
   * @param result
   */
  setAssetDecimalsResult(result: number | undefined): void {
    this.assetDecimalsResult = result;
  }

  /**
   *
   * @param result
   */
  setParsePriceResult(result: AssetAmount | Error): void {
    this.parsePriceResult = result;
  }

  /**
   *
   * @param result
   */
  setEnhanceResult(result: PaymentRequirementsV2 | Error): void {
    this.enhanceResult = result;
  }

  /**
   *
   */
  reset(): void {
    this.parsePriceCalls = [];
    this.enhanceCalls = [];
  }
}
