import { AfterSettleAbortError } from "@x402/core/server";
import type {
  AssetAmount,
  Network,
  PaymentFlowConfig,
  PaymentRequirements,
  Price,
  SchemeNetworkServer,
  SchemeServerHooks,
  SupportedKind,
} from "@x402/core/types";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";
import { findDefaultAsset } from "@x402/evm";
import { CLEARING_CANONICAL_DEPLOYMENTS, CLEARING_MAX_U64, CLEARING_SCHEME } from "../constants";
import { payRequestDigest } from "../encoding";
import { nextStateForRequest, statesEqual, verifySettlementExtra } from "../receipt";
import { recoverStateSigner, validateDeployment } from "../signature";
import {
  type ClearingDeployment,
  type ClearingPayRequest,
  type ResolvedClearingDeployment,
  compareAddress,
  decodePayRequestPayload,
  isRecord,
  isZeroAddress,
  parseStrictAddress,
  parseU64String,
} from "../types";

/** Pinned clearing deployment configured on a resource server. */
export interface ClearingServerDeployment extends ClearingDeployment {
  /**
   * Optional token decimals. Derived automatically from `DEFAULT_ASSETS` when `asset` is a
   * known default asset on `network` (and rejected if provided with a disagreeing value);
   * required when configuring a non-default asset.
   */
  decimals?: number;
}

/** Options for configuring a `ClearingEvmScheme` resource server with custom deployments. */
export interface ClearingServerOptions {
  /** Single pinned operator deployment override (shorthand for single-network custom/devnet servers). */
  deployment?: ClearingServerDeployment;
  /** Pinned operator deployments keyed by CAIP-2 network (e.g. `eip155:84532`). Defaults to `CLEARING_CANONICAL_DEPLOYMENTS`. */
  deployments?: Partial<Record<Network, ClearingServerDeployment>>;
}

interface ServerDeploymentEntry {
  deployment: ResolvedClearingDeployment;
  decimals: number;
}

/**
 * Checks whether a server constructor argument is a direct `ClearingServerDeployment`
 * rather than a `ClearingServerOptions` wrapper.
 *
 * @param config - Candidate constructor argument
 * @returns True when `config` is a `ClearingServerDeployment`
 */
function isServerDeployment(
  config: ClearingServerDeployment | ClearingServerOptions,
): config is ClearingServerDeployment {
  return "network" in config;
}

/**
 * Resource server EVM implementation of the x402 `clearing` scheme.
 *
 * Prices routes in the deployment's token, advertises only the `upfront` payment flow,
 * validates that the facilitator's `/supported` metadata matches the pinned deployment,
 * copies canonical `operator` and `feeAccount` into `PaymentRequirements.extra` (stripping
 * reserved `operatorUrl`), and verifies the operator's countersigned `entryReceipt` in
 * `onAfterSettle` before the resource handler executes. Because `entryReceipt` commits to the
 * epoch's cumulative total for `payTo` rather than a single-request increment, stateless servers
 * rely on the facilitator for per-request attribution and single-use deduplication; servers that
 * track the highest accounted cumulative total per `(deployment, payer, epoch, payTo)` prove that
 * previously unused aggregate credit to `payTo` increased by at least `amount`, while still
 * relying on the facilitator wherever per-request attribution is required.
 */
export class ClearingEvmScheme implements SchemeNetworkServer {
  readonly scheme = CLEARING_SCHEME;
  readonly defaultAssetTransferMethod = "default";
  readonly paymentFlows = {
    default: {
      supported: ["upfront"],
      default: "upfront",
    },
  } as const satisfies Record<string, PaymentFlowConfig>;
  readonly schemeHooks: SchemeServerHooks;

  private readonly deployments: Map<Network, ServerDeploymentEntry>;

  /**
   * Constructs a `ClearingEvmScheme` server.
   * When called with no arguments (or empty options), initializes from `CLEARING_CANONICAL_DEPLOYMENTS`.
   *
   * @param config - Optional custom deployment (`ClearingServerDeployment`) or `{ deployment }` / `{ deployments }` options
   */
  constructor(config?: ClearingServerDeployment | ClearingServerOptions) {
    const rawDeployments: Array<[Network, ClearingServerDeployment]> = [];
    if (config === undefined) {
      for (const [network, canonical] of Object.entries(CLEARING_CANONICAL_DEPLOYMENTS) as Array<
        [Network, ResolvedClearingDeployment | undefined]
      >) {
        if (canonical) {
          rawDeployments.push([network, canonical]);
        }
      }
    } else if (isServerDeployment(config)) {
      rawDeployments.push([config.network, config]);
    } else if (config.deployment === undefined && config.deployments === undefined) {
      for (const [network, canonical] of Object.entries(CLEARING_CANONICAL_DEPLOYMENTS) as Array<
        [Network, ResolvedClearingDeployment | undefined]
      >) {
        if (canonical) {
          rawDeployments.push([network, canonical]);
        }
      }
    } else {
      if (config.deployment) {
        rawDeployments.push([config.deployment.network, config.deployment]);
      }
      if (config.deployments) {
        for (const [network, rawDeployment] of Object.entries(config.deployments) as Array<
          [Network, ClearingServerDeployment | undefined]
        >) {
          if (!rawDeployment) {
            continue;
          }
          if (rawDeployment.network !== network) {
            throw new Error("clearing server: a deployment is keyed by another network");
          }
          rawDeployments.push([network, rawDeployment]);
        }
      }
    }

    this.deployments = new Map();
    for (const [network, rawDeployment] of rawDeployments) {
      if (this.deployments.has(network)) {
        throw new Error("clearing server: duplicate deployment for network");
      }
      const validated = validateDeployment(rawDeployment);
      const knownAsset = findDefaultAsset(validated.asset, validated.network);
      if (
        knownAsset !== undefined &&
        rawDeployment.decimals !== undefined &&
        rawDeployment.decimals !== knownAsset.decimals
      ) {
        throw new Error(
          `clearing server: decimals (${rawDeployment.decimals}) disagrees with known asset (${knownAsset.decimals})`,
        );
      }
      const resolvedDecimals = rawDeployment.decimals ?? knownAsset?.decimals;
      if (
        resolvedDecimals === undefined ||
        !Number.isInteger(resolvedDecimals) ||
        resolvedDecimals < 0 ||
        resolvedDecimals > 18
      ) {
        throw new Error("clearing server: decimals must be provided for non-default assets");
      }
      this.deployments.set(network, {
        deployment: validated,
        decimals: resolvedDecimals,
      });
    }

    if (this.deployments.size === 0) {
      throw new Error("clearing server: no deployments");
    }

    this.schemeHooks = {
      onAfterSettle: async ctx => {
        if (!ctx.result.success) {
          return;
        }
        try {
          const entry = this.deployments.get(ctx.requirements.network);
          if (
            !entry ||
            ctx.requirements.scheme !== CLEARING_SCHEME ||
            ctx.result.network !== entry.deployment.network
          ) {
            throw new Error("settlement network does not match pinned deployment");
          }
          const deployment = entry.deployment;
          const req = decodePayRequestPayload(ctx.paymentPayload.payload);
          const digest = payRequestDigest(req);
          if (
            typeof ctx.result.transaction !== "string" ||
            ctx.result.transaction.toLowerCase() !== digest.toLowerCase()
          ) {
            throw new Error("settlement transaction does not match request digest");
          }
          if (
            ctx.result.payer !== undefined &&
            parseStrictAddress(ctx.result.payer).toLowerCase() !==
              req.payerState.account.toLowerCase()
          ) {
            throw new Error("settlement payer does not match signed payer account");
          }
          const payTo = parseStrictAddress(ctx.requirements.payTo);
          const amount = parseU64String(ctx.requirements.amount);
          if (amount === 0n) {
            throw new Error("requirement amount must be positive");
          }
          this.verifyRequestCredits(deployment, req, payTo, amount);
          const countersigned = await verifySettlementExtra(
            deployment,
            req,
            payTo,
            amount,
            ctx.result.transaction,
            ctx.result.extra,
          );
          const payerSig = statesEqual(countersigned, req.payerState)
            ? req.signature
            : statesEqual(countersigned, nextStateForRequest(req))
              ? req.nextSignature
              : null;
          if (payerSig === null) {
            throw new Error("countersigned state does not match payRequest");
          }
          const recoveredPayer = await recoverStateSigner(deployment, countersigned, payerSig);
          if (recoveredPayer.toLowerCase() !== req.payerState.account.toLowerCase()) {
            throw new Error("payer signature does not recover to payer account");
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new AfterSettleAbortError(
            "clearing_invalid_receipt",
            `clearing server: invalid operator receipt: ${detail}`,
          );
        }
      },
    };
  }

  /**
   * Returns token decimals for a configured deployment `(asset, network)`, or undefined otherwise.
   *
   * @param asset - Token contract address
   * @param network - CAIP-2 network identifier
   * @returns Token decimals when matching a pinned deployment's asset and network; otherwise `undefined`
   */
  getAssetDecimals(asset: string, network: Network): number | undefined {
    const entry = this.deployments.get(network);
    if (entry && asset.toLowerCase() === entry.deployment.asset.toLowerCase()) {
      return entry.decimals;
    }
    return undefined;
  }

  /**
   * Parses money (`"$0.001"`, `"0.001 USDC"`, `0.001`) or `{ amount, asset }` into atomic token units.
   *
   * @param price - Route price in dollar money form or explicit atomic `AssetAmount`
   * @param network - Target CAIP-2 network identifier
   * @returns Validated `AssetAmount` in atomic base units
   */
  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    const entry = this.deployments.get(network);
    if (!entry) {
      throw new Error("clearing server: network is not a pinned deployment's");
    }
    if (price == null) {
      throw new Error("clearing server: price is required");
    }
    if (typeof price === "object") {
      if (typeof price.amount !== "string") {
        throw new Error("clearing server: asset amount must be a string");
      }
      return this.assetAmount(entry.deployment, price.amount, price.asset, price.extra);
    }

    const { amount, symbol } = parseMoney(price);
    if (symbol !== undefined && symbol !== "USDC") {
      throw new Error("clearing server: price must be in USD or USDC");
    }
    if ((amount.split(".")[1] ?? "").length > entry.decimals) {
      throw new Error(`clearing server: price has more than ${entry.decimals} decimal places`);
    }
    return this.assetAmount(
      entry.deployment,
      convertToTokenAmount(amount, entry.decimals),
      entry.deployment.asset,
    );
  }

  /**
   * Validates that the facilitator's `/supported` kind carries valid `operator` and `feeAccount`
   * matching the server's pinned deployment for `network`.
   *
   * @param network - CAIP-2 network identifier
   * @param supportedKind - Kind advertised by the facilitator
   * @param _ - Unused facilitator extension keys
   * @returns Human-readable error message when incomplete or mismatched, or undefined when valid
   */
  validateFacilitatorSupport(
    network: Network,
    supportedKind: SupportedKind,
    _: string[],
  ): string | void {
    const entry = this.deployments.get(network);
    if (!entry) {
      return `clearing server is not configured for ${network}`;
    }
    const parsed = this.parseFacilitatorExtra(entry.deployment, supportedKind.extra);
    if (typeof parsed === "string") {
      return parsed;
    }
  }

  /**
   * Copies validated canonical `operator` and `feeAccount` from `/supported`
   * into `PaymentRequirements.extra` and sets the checksummed asset.
   *
   * @param requirements - Base payment requirements
   * @param supportedKind - Facilitator's `/supported` entry
   * @param _ - Unused facilitator extension keys
   * @returns Enhanced `PaymentRequirements`
   */
  async enhancePaymentRequirements(
    requirements: PaymentRequirements,
    supportedKind: SupportedKind,
    _: string[],
  ): Promise<PaymentRequirements> {
    const entry = this.deployments.get(requirements.network);
    if (!entry) {
      throw new Error("clearing server: network is not a pinned deployment's");
    }
    const parsed = this.parseFacilitatorExtra(entry.deployment, supportedKind.extra);
    if (typeof parsed === "string") {
      throw new Error(`clearing server: ${parsed}`);
    }
    const routeExtra = { ...requirements.extra };
    delete routeExtra.operatorUrl;
    return {
      ...requirements,
      asset: entry.deployment.asset,
      extra: {
        ...routeExtra,
        operator: parsed.operator,
        feeAccount: parsed.feeAccount,
      },
    };
  }

  /**
   * Validates, canonicalizes, and pins facilitator `/supported` extra fields against `deployment`.
   *
   * @param deployment - Pinned deployment for the target network
   * @param extra - Candidate `SupportedKind.extra`
   * @returns Canonical `{ operator, feeAccount }` or an error message string
   */
  private parseFacilitatorExtra(
    deployment: ResolvedClearingDeployment,
    extra: unknown,
  ): { operator: `0x${string}`; feeAccount: `0x${string}` } | string {
    if (!isRecord(extra)) {
      return "clearing facilitator /supported kind is missing extra.operator and feeAccount";
    }
    let operator: `0x${string}`;
    let feeAccount: `0x${string}`;
    try {
      operator = parseStrictAddress(extra.operator);
      feeAccount = parseStrictAddress(extra.feeAccount);
    } catch {
      return "clearing facilitator /supported extra.operator and feeAccount must be valid EVM addresses";
    }
    if (isZeroAddress(operator) || isZeroAddress(feeAccount)) {
      return "clearing facilitator /supported extra.operator and feeAccount must be non-zero addresses";
    }
    if (
      operator.toLowerCase() !== deployment.operator.toLowerCase() ||
      feeAccount.toLowerCase() !== deployment.feeAccount.toLowerCase()
    ) {
      return "clearing facilitator /supported extra does not match the server's pinned deployment";
    }
    return { operator, feeAccount };
  }

  /**
   * Verifies that `req` pays `payTo` the exact required `amount` (plus at most one fee credit)
   * with strictly sorted non-zero credits and valid payer/recipient separation.
   *
   * @param deployment - Pinned deployment for the target network
   * @param req - Decoded payment request
   * @param payTo - Expected recipient address
   * @param amount - Required exact payment amount in base units
   */
  private verifyRequestCredits(
    deployment: ResolvedClearingDeployment,
    req: ClearingPayRequest,
    payTo: `0x${string}`,
    amount: bigint,
  ): void {
    const payer = req.payerState.account;
    if (
      isZeroAddress(payer) ||
      isZeroAddress(payTo) ||
      payer.toLowerCase() === payTo.toLowerCase() ||
      payer.toLowerCase() === deployment.feeAccount.toLowerCase() ||
      payTo.toLowerCase() === deployment.feeAccount.toLowerCase()
    ) {
      throw new Error("invalid payer or recipient account");
    }
    if (req.latest.toLowerCase() === req.payerState.payments.toLowerCase()) {
      throw new Error("latest root equals payments root");
    }
    if (req.credits.length < 1 || req.credits.length > 2) {
      throw new Error("payRequest must carry 1 or 2 credits");
    }
    if (
      req.credits.length === 2 &&
      compareAddress(req.credits[0].recipient, req.credits[1].recipient) >= 0
    ) {
      throw new Error("credits must be strictly sorted by recipient");
    }
    let paidSeller = false;
    let total = 0n;
    for (const credit of req.credits) {
      const val = parseU64String(credit.amount);
      if (val === 0n) {
        throw new Error("credit amount must be positive");
      }
      if (total > CLEARING_MAX_U64 - val) {
        throw new Error("credit total overflows u64");
      }
      total += val;
      if (credit.recipient.toLowerCase() === payTo.toLowerCase()) {
        if (val !== amount) {
          throw new Error("seller credit does not equal required amount");
        }
        paidSeller = true;
      } else if (credit.recipient.toLowerCase() !== deployment.feeAccount.toLowerCase()) {
        throw new Error("unexpected credit recipient");
      }
    }
    if (!paidSeller) {
      throw new Error("payRequest does not credit payTo");
    }
  }

  /**
   * Validates an atomic base-unit amount and asset address against `deployment.asset`.
   *
   * @param deployment - Pinned deployment for the target network
   * @param units - Integer decimal string in base units
   * @param asset - Candidate ERC-20 address
   * @param extra - Optional route extra metadata
   * @returns Normalized `AssetAmount`
   */
  private assetAmount(
    deployment: ResolvedClearingDeployment,
    units: string,
    asset: unknown,
    extra?: Record<string, unknown>,
  ): AssetAmount {
    let parsedAsset: `0x${string}`;
    try {
      parsedAsset = parseStrictAddress(asset);
    } catch {
      throw new Error("clearing server: asset is not the deployment's asset");
    }
    if (parsedAsset.toLowerCase() !== deployment.asset.toLowerCase()) {
      throw new Error("clearing server: asset is not the deployment's asset");
    }
    let amount: bigint;
    try {
      amount = parseU64String(units);
    } catch {
      throw new Error("clearing server: amount must be a whole number of base units");
    }
    if (amount === 0n) {
      throw new Error("clearing server: amount must be positive");
    }
    const normalized = amount.toString();
    return extra === undefined
      ? { asset: deployment.asset, amount: normalized }
      : { asset: deployment.asset, amount: normalized, extra };
  }
}
