import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import { CASPER_CAIP2_FAMILY, DEFAULT_UPTO_PAYMENT_MOTES, SCHEME_UPTO } from "../../constants";
import { SettlementCache } from "../../settlementCache";
import { getUptoContracts, type FacilitatorCasperSigner } from "../../types";
import { isValidCasperAddress } from "../../utils";
import { readChainView, type ChainReader } from "./state";
import { settleUpto } from "./settle";
import { verifyUpto, type VerifyDeps } from "./verify";

/** Clock skew tolerated beyond maxTimeoutSeconds when bounding deadline. */
const DEFAULT_DEADLINE_SKEW_SECONDS = 60;

const ACCOUNT_HASH_REGEX = /^[0-9a-fA-F]{64}$/;

export type UptoCasperSchemeConfig = {
  /** Overrides the gas payment for proxy settle calls. */
  limitedPaymentMotes?: number;
  settlementCache?: SettlementCache;
  /**
   * Clock skew allowed beyond maxTimeoutSeconds; 0, unset, negative or
   * non-finite means 60.
   */
  deadlineSkewSeconds?: number;
  pendingSettlementStore?: PendingSettlementStore;
};

/**
 * Casper upto facilitator scheme, settled through the x402UptoPermit2Proxy.
 */
export class UptoCasperScheme implements SchemeNetworkFacilitator {
  readonly scheme = SCHEME_UPTO;
  readonly caipFamily = CASPER_CAIP2_FAMILY;

  private readonly limitedPaymentMotes: number;
  private readonly settlementCache: SettlementCache;
  private readonly deadlineSkewSeconds: number;
  private readonly pendingSettlementStore: PendingSettlementStore;
  /** Reads chain state for verification; replaced in tests. */
  private chainReader: ChainReader = readChainView;

  /**
   * Creates an upto facilitator scheme.
   *
   * @param signer - Facilitator signer.
   * @param config - Optional configuration.
   */
  constructor(
    private readonly signer: FacilitatorCasperSigner,
    config: UptoCasperSchemeConfig = {},
  ) {
    this.limitedPaymentMotes = config.limitedPaymentMotes ?? DEFAULT_UPTO_PAYMENT_MOTES;
    this.settlementCache = config.settlementCache ?? new SettlementCache();
    const skew = config.deadlineSkewSeconds;
    this.deadlineSkewSeconds =
      skew !== undefined && Number.isFinite(skew) && skew > 0
        ? skew
        : DEFAULT_DEADLINE_SKEW_SECONDS;
    this.pendingSettlementStore =
      config.pendingSettlementStore ?? new InMemoryPendingSettlementStore();
  }

  /**
   * Returns the signer's addresses unchanged (bare account hashes, like exact).
   *
   * @param network - Network identifier.
   * @returns Signer addresses.
   */
  getSigners(network: Network): string[] {
    return this.signer.getAddresses(network);
  }

  /**
   * Announces the facilitator account clients must sign as witness.facilitator.
   *
   * @param network - Network identifier.
   * @returns Extra data, or undefined when upto is unavailable.
   */
  getExtra(network: Network): Record<string, unknown> | undefined {
    try {
      getUptoContracts(network);
    } catch {
      return undefined;
    }
    const addresses = this.facilitatorAddresses(network);
    if (addresses.length === 0) return undefined;
    return { facilitatorAddress: addresses[0] };
  }

  /**
   * Verifies an upto authorization against requirements and chain state.
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements.
   * @param _context - Facilitator context (unused).
   * @returns Valid response with the payer, or the invalid response.
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    _context?: FacilitatorContext,
  ): Promise<VerifyResponse> {
    const result = await verifyUpto(this.verifyDeps(), payload, requirements, "verify");
    if (!result.ok) return result.response;
    return { isValid: true, payer: result.verified.payer };
  }

  /**
   * Settles requirements.amount (at most the signed maximum) through the
   * proxy's settle entry point, at most once per authorization.
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements; amount is the amount to charge.
   * @param _context - Facilitator context (unused).
   * @returns Settle response; expected failures are returned, not thrown.
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    _context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    return settleUpto(
      {
        ...this.verifyDeps(),
        settlementCache: this.settlementCache,
        pendingSettlementStore: this.pendingSettlementStore,
      },
      payload,
      requirements,
    );
  }

  /**
   * Collects the scheme internals verification needs.
   *
   * @returns Verification dependencies.
   */
  private verifyDeps(): VerifyDeps {
    return {
      signer: this.signer,
      limitedPaymentMotes: this.limitedPaymentMotes,
      deadlineSkewSeconds: this.deadlineSkewSeconds,
      chainReader: this.chainReader,
      facilitatorAddresses: network => this.facilitatorAddresses(network),
    };
  }

  /**
   * Returns the signer's accounts as lowercase 00-tagged addresses. Bare
   * 64-hex account hashes are tagged; entries already tagged are kept.
   *
   * @param network - Network identifier.
   * @returns Valid 00-tagged addresses.
   */
  private facilitatorAddresses(network: Network): string[] {
    const out: string[] = [];
    for (const raw of this.signer.getAddresses(network)) {
      let address = ACCOUNT_HASH_REGEX.test(raw) ? "00" + raw : raw;
      address = address.toLowerCase();
      if (address.startsWith("00") && isValidCasperAddress(address)) out.push(address);
    }
    return out;
  }
}
