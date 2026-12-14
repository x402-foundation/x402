import type {
  Money,
  Network,
  PaymentPayloadContext,
  PaymentPayloadResult,
  PaymentRequirements,
  SchemeClientHooks,
  SchemeNetworkClient,
} from "@x402/core/types";
import { findDefaultAsset } from "@x402/evm";
import type { ClientEvmSigner } from "@x402/evm";
import {
  CLEARING_CANONICAL_OPERATOR_URLS,
  CLEARING_DEFAULT_IN_FLIGHT_LIMIT_MS,
  CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS,
  CLEARING_EMPTY_ROOT,
  CLEARING_MAX_TIMEOUT_MS,
  CLEARING_MAX_U64,
  CLEARING_MAX_UNRESOLVED,
  CLEARING_SCHEME,
} from "../constants";
import { payRequestDigest } from "../encoding";
import { ClearingOperatorClient, fetchClearingDeployment, isValidTimeoutMs } from "../operator";
import { nextStateForRequest, statesEqual, verifySettlementExtra } from "../receipt";
import {
  buildStateTypedData,
  collectDeployments,
  deploymentId,
  recoverStateSigner,
  validateDeployment,
} from "../signature";
import { creditsRoot, paymentsRoot } from "../tree";
import {
  type ClearingAccountView,
  type ClearingCredit,
  type ClearingDeployment,
  type ClearingEntry,
  type ClearingFeeRule,
  type ClearingPayRequest,
  type ClearingState,
  type CurrentEpochResponse,
  type FeeQuote,
  type PrepareResponse,
  type PreviousState,
  type ResolvedClearingDeployment,
  compareAddress,
  computeClearingFee,
  decodePayRequestPayload,
  isZeroAddress,
  normalizeOperatorUrl,
  normalizeSignerSignature,
  parseStrictAddress,
} from "../types";
import {
  type CountersignedState,
  checkPrepare,
  checkPrepareEnvelope,
  countersignedMatchesPrevious,
  parseRequirements,
  tryAdvanceLocalEntries,
} from "./checks";
import {
  type ClearingDepositOptions,
  type ClearingDepositResult,
  type ClearingWithdrawOptions,
  type ClearingWithdrawResult,
  depositClearing,
  getClearingAccount,
  withdrawClearing,
} from "./ledger";

const NON_NEGATIVE_INT_RE = /^[0-9]+$/;
const RESYNC_ERROR_REASONS = new Set([
  "clearing_payment_refused",
  "invalid_payload",
  "clearing_operator_error",
  "unknown_error",
]);

/** Error thrown when a caller starts a new clearing payment while another is still in flight. */
export class PaymentInFlightError extends Error {
  /** Remaining milliseconds before the in-flight payment transitions to unresolved. */
  readonly retryAfterMs: number;

  /**
   * Creates a `PaymentInFlightError` error instance.
   *
   * @param retryAfterMs - Remaining milliseconds before the in-flight lock expires
   */
  constructor(retryAfterMs = 0) {
    super("clearing client: a payment is in flight");
    this.name = "PaymentInFlightError";
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  }
}

/** Options for the EVM `clearing` client scheme. */
export interface ClearingClientOptions {
  /** Single pinned operator deployment override (shorthand for single-network custom/devnet clients). */
  deployment?: ClearingDeployment;
  /**
   * Pinned operator deployments keyed by CAIP-2 network (e.g. `eip155:84532`).
   * When neither `deployment` nor `deployments` is supplied, the client lazily fetches
   * `GET /v1/deployment` from `CLEARING_CANONICAL_OPERATOR_URLS` on first async use.
   */
  deployments?: Partial<Record<Network, ClearingDeployment>>;
  /**
   * Optional operator base URL override for single-network dev/staging setups.
   * Defaults to `deployment.operatorUrl` or `CLEARING_CANONICAL_OPERATOR_URLS[network]`.
   */
  operatorUrl?: string;
  /** Optional custom `fetch` implementation for operator calls. */
  fetch?: typeof globalThis.fetch;
  /** Optional maximum milliseconds before an unanswered payment becomes unresolved (default 60,000, must be > 0). */
  inFlightLimitMs?: number;
  /** Optional operator HTTP request timeout in milliseconds (default 15,000). */
  operatorTimeoutMs?: number;
  /**
   * Sign steady-state payments locally from TLS-verified epoch state (default `true`).
   * `false` prepares every payment and skips the epoch fetch and automatic refusal retries.
   */
  localSigning?: boolean;
  /** Optional callback invoked when a settled response carries an invalid or missing operator receipt. */
  onReceiptError?: (error: Error, requestDigest: `0x${string}`) => void;
}

/** Counters tracking payment outcomes since client construction. */
export interface ClearingClientStats {
  /** Payments whose operator receipt verified. */
  paid: number;
  /** Payments taken by the operator whose resource request did not succeed. */
  chargedNotServed: number;
  /** Payments that could no longer settle before their outcome was observed. */
  unknown: number;
  /** Settled responses whose operator receipt failed verification without discarding the response. */
  receiptErrors: number;
}

type PaymentPhase = "idle" | "inFlight" | "unresolved";
type UnresolvedOutcome = "open" | "taken" | "dropped" | "unknown";

interface SignedRequestRecord {
  req: ClearingPayRequest;
  digest: `0x${string}`;
  entries: ClearingEntry[];
  totalSpend: bigint;
  effectiveCap: bigint | undefined;
  usedCache: boolean;
  delivered: boolean;
}

interface CachedEpochState {
  epoch: string;
  previousRoot: `0x${string}`;
  entries: ClearingEntry[];
  feeRule: ClearingFeeRule | null;
  spendable: bigint;
  syncedAtMs: number;
}

interface AccountState {
  deployment: ResolvedClearingDeployment;
  operator: ClearingOperatorClient;
  lock: Promise<void>;
  cached: CachedEpochState | null;
  last: CountersignedState | null;
  pending: SignedRequestRecord | null;
  phase: PaymentPhase;
  sinceMs: number;
  unresolved: SignedRequestRecord[];
}

interface UnresolvedResolutionPlan {
  nextLast: CountersignedState | null;
  expectedPreviousRoot: `0x${string}` | null;
  nextUnresolved: SignedRequestRecord[];
  nextPending: SignedRequestRecord | null;
  nextPhase: PaymentPhase;
  chargedNotServedDelta: number;
  unknownDelta: number;
}

/**
 * Builds the current-epoch `CountersignedState` view for a signed request.
 *
 * @param record - Signed request record
 * @returns Current-epoch countersigned state
 */
function currentCountersigned(record: SignedRequestRecord): CountersignedState {
  return {
    state: record.req.payerState,
    signature: record.req.signature,
    entries: record.entries,
  };
}

/**
 * Builds the fallback next-epoch `CountersignedState` view for a signed request.
 *
 * @param record - Signed request record
 * @returns Fallback next-epoch countersigned state
 */
function nextCountersigned(record: SignedRequestRecord): CountersignedState {
  return {
    state: nextStateForRequest(record.req),
    signature: record.req.nextSignature,
    entries: record.req.credits.map(c => ({ recipient: c.recipient, cumulative: c.amount })),
  };
}

/**
 * Checks whether `candidate` monotonically covers every `(recipient, cumulative)` entry in `required`.
 *
 * @param candidate - Later epoch payment map reported by the operator
 * @param required - Entries that would be present if a pending payment had settled
 * @returns True when every entry in `required` is present in `candidate` with `>= cumulative`
 */
function entriesDominate(
  candidate: readonly ClearingEntry[],
  required: readonly ClearingEntry[],
): boolean {
  const map = new Map(candidate.map(e => [e.recipient.toLowerCase(), BigInt(e.cumulative)]));
  for (const entry of required) {
    const have = map.get(entry.recipient.toLowerCase());
    if (have === undefined || have < BigInt(entry.cumulative)) {
      return false;
    }
  }
  return true;
}

/**
 * Classifies one unresolved request against a newer prepare response.
 * `"dropped"` means it cannot settle; `"unknown"` means both histories remain possible.
 *
 * @param record - Unresolved signed request
 * @param msg - Current open-epoch state from prepare
 * @param prev - Previous state from prepare
 * @returns Classified outcome (`open`, `taken`, `dropped`, or `unknown`)
 */
function classifyOutcome(
  record: SignedRequestRecord,
  msg: ClearingState,
  prev: PreviousState,
): UnresolvedOutcome {
  const reqEpoch = BigInt(record.req.payerState.epoch);
  const msgEpoch = BigInt(msg.epoch);
  const cur = currentCountersigned(record);
  const next = nextCountersigned(record);

  if (msgEpoch < reqEpoch) {
    return "open";
  }
  if (msgEpoch === reqEpoch) {
    if (countersignedMatchesPrevious(cur, prev)) {
      return "taken";
    }
    const prevRoot = prev.payments ?? CLEARING_EMPTY_ROOT;
    if (prevRoot.toLowerCase() === record.req.latest.toLowerCase()) {
      return "open";
    }
    if (prev.payments === null) {
      return "unknown";
    }
    return entriesDominate(prev.entries, cur.entries) ? "unknown" : "dropped";
  }
  if (msgEpoch === reqEpoch + 1n) {
    if (
      countersignedMatchesPrevious(next, prev) ||
      msg.previous.toLowerCase() === record.req.payerState.payments.toLowerCase()
    ) {
      return "taken";
    }
    if (msg.previous.toLowerCase() === record.req.latest.toLowerCase()) {
      if (prev.payments === null) {
        return "open";
      }
      return entriesDominate(prev.entries, next.entries) ? "unknown" : "dropped";
    }
    return "unknown";
  }
  if (msgEpoch === reqEpoch + 2n) {
    if (msg.previous.toLowerCase() === next.state.payments.toLowerCase()) {
      return "taken";
    }
  }
  return "unknown";
}

/**
 * Freshness window with a 1/6-epoch margin before close.
 * Returns `0` when `epochSeconds` is unset, which keeps every payment on `prepare`.
 *
 * @param deployment - Pinned clearing deployment
 * @returns Freshness window in milliseconds (`0` disables local caching)
 */
function cacheFreshnessMs(deployment: ClearingDeployment): number {
  if (deployment.epochSeconds === undefined) {
    return 0;
  }
  const epochMs = deployment.epochSeconds * 1000;
  return Math.min(CLEARING_MAX_TIMEOUT_MS, Math.max(0, Math.floor((epochMs * 5) / 6)));
}

/**
 * Validates that a `GET /v1/epochs/current` answer matches `deployment` and a verified `prepare`
 * response, and extracts its `CachedEpochState` for steady-state local signing.
 *
 * @param currentEpoch - Optional answer from `GET /v1/epochs/current`
 * @param prep - Validated operator prepare response
 * @param deployment - Pinned clearing deployment
 * @param amount - Seller payment amount in atomic base units
 * @param syncedAtMs - Timestamp captured when the operator sync request started
 * @returns Verified `CachedEpochState`, or `null` if `currentEpoch` is unavailable or mismatched
 */
function buildCachedState(
  currentEpoch: CurrentEpochResponse | null,
  prep: PrepareResponse,
  deployment: ClearingDeployment,
  amount: bigint,
  syncedAtMs: number,
): CachedEpochState | null {
  if (
    currentEpoch === null ||
    currentEpoch.epoch !== prep.typedData.message.epoch ||
    cacheFreshnessMs(deployment) <= 0
  ) {
    return null;
  }
  if (
    (currentEpoch.operator !== undefined &&
      currentEpoch.operator.toLowerCase() !== deployment.operator.toLowerCase()) ||
    (currentEpoch.settlement !== undefined &&
      currentEpoch.settlement.toLowerCase() !== deployment.settlement.toLowerCase()) ||
    (currentEpoch.deploymentId !== undefined &&
      currentEpoch.deploymentId.toLowerCase() !== deploymentId(deployment).toLowerCase())
  ) {
    return null;
  }
  let feeRule: ClearingFeeRule | null = null;
  if (currentEpoch.fee === null || currentEpoch.fee.rule === null) {
    if (prep.fee !== null && BigInt(prep.fee.amount) !== 0n) {
      return null;
    }
  } else {
    if (currentEpoch.fee.account.toLowerCase() !== deployment.feeAccount.toLowerCase()) {
      return null;
    }
    feeRule = currentEpoch.fee.rule;
    const expectedFee = computeClearingFee(feeRule, amount);
    if (prep.fee === null || BigInt(prep.fee.amount) !== expectedFee) {
      return null;
    }
  }
  return {
    epoch: prep.typedData.message.epoch,
    previousRoot: prep.typedData.message.previous,
    entries: prep.previous.entries.map(e => ({ ...e })),
    feeRule,
    spendable: BigInt(prep.spendable),
    syncedAtMs,
  };
}

/**
 * Checks whether a pending request's signed fee credit already matches a freshly prepared `FeeQuote`.
 *
 * @param record - Pending signed request record
 * @param deployment - Pinned clearing deployment
 * @param feeQuote - Fee quote returned by operator prepare
 * @returns True when the signed fee equals the prepared fee
 */
function pendingFeeMatchesQuote(
  record: SignedRequestRecord,
  deployment: ClearingDeployment,
  feeQuote: FeeQuote | null,
): boolean {
  const expectedFee = feeQuote === null ? 0n : BigInt(feeQuote.amount);
  const feeCredit = record.req.credits.find(
    c => c.recipient.toLowerCase() === deployment.feeAccount.toLowerCase(),
  );
  const signedFee = feeCredit ? BigInt(feeCredit.amount) : 0n;
  return signedFee === expectedFee;
}

/**
 * Client-side EVM implementation of the x402 `clearing` scheme.
 *
 * Signs steady-state dual-epoch payments locally from TLS-verified operator epoch state and
 * version-1 fee rules with zero per-request operator calls. Refreshes state over TLS against the
 * pinned operator on cold start, after idle periods, when cached spendable balance looks low, or
 * on resyncable refusals (`stale_state`, `fee_mismatch`), serializing in-flight payments per
 * deployment and guarding open unresolved authorizations up to a hard cap of 16.
 */
export class ClearingEvmScheme implements SchemeNetworkClient {
  readonly scheme = CLEARING_SCHEME;
  readonly schemeHooks: SchemeClientHooks;
  findDefaultAsset = findDefaultAsset;

  private readonly signer: ClientEvmSigner;
  private readonly payer: `0x${string}`;
  private readonly inFlightLimitMs: number;
  private readonly operatorTimeoutMs: number;
  private readonly fetchFn?: typeof globalThis.fetch;
  private readonly localSigning: boolean;
  private readonly onReceiptError?: (error: Error, requestDigest: `0x${string}`) => void;
  private readonly deployments: Map<Network, ResolvedClearingDeployment>;
  private readonly accounts: Map<Network, AccountState>;
  private readonly lazyOperatorUrls: Map<Network, string>;
  private readonly pendingDeployments: Map<Network, Promise<AccountState>>;

  private paidCount = 0;
  private chargedNotServedCount = 0;
  private unknownCount = 0;
  private receiptErrorCount = 0;

  /**
   * Constructs a `ClearingEvmScheme` client bound to `signer`.
   * When neither `options.deployment` nor `options.deployments` is provided, lazily resolves
   * deployments via `GET /v1/deployment` against `CLEARING_CANONICAL_OPERATOR_URLS` on first async use.
   *
   * @param signer - EVM signer providing `address` and EIP-712 `signTypedData` (including domain `salt`)
   * @param options - Optional deployment overrides, operator transport options, and signing preferences
   */
  constructor(signer: ClientEvmSigner, options?: ClearingClientOptions) {
    if (!signer) {
      throw new Error("clearing client: no signer");
    }
    this.signer = signer;
    try {
      this.payer = parseStrictAddress(signer.address);
    } catch {
      throw new Error("clearing client: the signer's address is invalid");
    }
    if (isZeroAddress(this.payer)) {
      throw new Error("clearing client: the signer's address cannot be the zero address");
    }
    this.inFlightLimitMs = options?.inFlightLimitMs ?? CLEARING_DEFAULT_IN_FLIGHT_LIMIT_MS;
    if (!isValidTimeoutMs(this.inFlightLimitMs)) {
      throw new Error("clearing client: invalid inFlightLimitMs");
    }
    const operatorTimeoutMs = options?.operatorTimeoutMs ?? CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS;
    if (!isValidTimeoutMs(operatorTimeoutMs)) {
      throw new Error("clearing client: invalid operatorTimeoutMs");
    }
    this.operatorTimeoutMs = operatorTimeoutMs;
    this.fetchFn = options?.fetch;
    this.localSigning = options?.localSigning ?? true;
    this.onReceiptError = options?.onReceiptError;

    this.deployments = new Map();
    this.accounts = new Map();
    this.lazyOperatorUrls = new Map();
    this.pendingDeployments = new Map();

    const hasExplicitDeployments =
      options?.deployment !== undefined || options?.deployments !== undefined;
    if (hasExplicitDeployments) {
      const rawDeployments = collectDeployments(options, "clearing client");
      if (options?.operatorUrl !== undefined && rawDeployments.length > 1) {
        throw new Error(
          "clearing client: options.operatorUrl cannot be used with multiple deployments; set operatorUrl per deployment instead",
        );
      }
      for (const [network, rawDeployment] of rawDeployments) {
        if (this.deployments.has(network)) {
          throw new Error("clearing client: duplicate deployment for network");
        }
        const deployment = validateDeployment(
          options?.operatorUrl !== undefined
            ? { ...rawDeployment, operatorUrl: options.operatorUrl }
            : rawDeployment,
        );
        this.pinDeployment(deployment);
      }
      if (this.accounts.size === 0) {
        throw new Error("clearing client: no deployments");
      }
    } else {
      const canonicalEntries = Object.entries(CLEARING_CANONICAL_OPERATOR_URLS).filter(
        (entry): entry is [Network, string] => typeof entry[1] === "string" && entry[1].length > 0,
      );
      if (options?.operatorUrl !== undefined && canonicalEntries.length > 1) {
        throw new Error(
          "clearing client: options.operatorUrl cannot be used with multiple deployments; set operatorUrl per deployment instead",
        );
      }
      const overrideUrl =
        options?.operatorUrl !== undefined ? normalizeOperatorUrl(options.operatorUrl) : undefined;
      for (const [network, canonicalUrl] of canonicalEntries) {
        this.lazyOperatorUrls.set(network, overrideUrl ?? normalizeOperatorUrl(canonicalUrl));
      }
      if (this.lazyOperatorUrls.size === 0) {
        throw new Error("clearing client: no deployments");
      }
    }

    this.schemeHooks = {
      onPaymentCreationFailure: async ctx => {
        if (!ctx.paymentPayload) {
          return;
        }
        const { deployment } = parseRequirements(
          ctx.selectedRequirements,
          this.deployments,
          this.payer,
        );
        const account = this.requireAccount(deployment.network);
        const req = decodePayRequestPayload(ctx.paymentPayload.payload);
        const digest = payRequestDigest(req);

        await this.withAccountLock(account, async () => {
          if (
            account.pending !== null &&
            account.pending.digest === digest &&
            account.phase === "inFlight"
          ) {
            account.pending = null;
            account.phase = "idle";
            account.sinceMs = 0;
          }
        });
      },
      onPaymentResponse: async ctx => {
        await this.ensureAccount(ctx.requirements.network);
        const { deployment, payment } = parseRequirements(
          ctx.requirements,
          this.deployments,
          this.payer,
        );
        const account = this.requireAccount(deployment.network);
        const req = decodePayRequestPayload(ctx.paymentPayload.payload);
        const digest = payRequestDigest(req);
        const delivered =
          ctx.status !== undefined ? ctx.status >= 200 && ctx.status < 300 : undefined;

        return this.withAccountLock(account, async () => {
          const isPending = account.pending !== null && account.pending.digest === digest;
          const record = isPending
            ? account.pending
            : account.unresolved.find(r => r.digest === digest);
          if (delivered === true && record) {
            record.delivered = true;
          }
          const settle = ctx.settleResponse;

          if (settle?.success) {
            let countersigned: ClearingState;
            try {
              countersigned = await verifySettlementExtra(
                deployment,
                req,
                payment.payTo,
                payment.amount,
                settle.transaction,
                settle.extra,
              );
            } catch (err) {
              if (isPending) {
                account.phase = "unresolved";
                account.cached = null;
              }
              this.receiptErrorCount += 1;
              const error = err instanceof Error ? err : new Error(String(err));
              try {
                this.onReceiptError?.(error, digest);
              } catch {
                // Never discard a paid response because an observability callback threw.
              }
              return;
            }
            if (isPending && account.pending) {
              if (delivered === false) {
                this.chargedNotServedCount += 1;
              } else {
                this.paidCount += 1;
              }
              this.acceptState(
                account,
                account.pending,
                this.selectCountersigned(account.pending, countersigned),
              );
            } else if (record) {
              if (delivered === false) {
                this.chargedNotServedCount += 1;
              } else {
                this.paidCount += 1;
              }
              this.acceptState(account, record, this.selectCountersigned(record, countersigned));
            }
            return;
          }

          if (!isPending || !account.pending) {
            return;
          }

          // A resyncable refusal on a cached payment refreshes from the pinned operator over TLS.
          // Seller-supplied state is ignored; one automatic retry is considered only after that.
          if (
            this.localSigning &&
            account.pending.usedCache &&
            settle &&
            !settle.success &&
            settle.errorReason !== undefined &&
            RESYNC_ERROR_REASONS.has(settle.errorReason)
          ) {
            const pendingRecord = account.pending;
            const syncStartedAtMs = Date.now();
            try {
              const [prep, currentEpoch] = await Promise.all([
                account.operator.prepare(this.payer, [
                  { recipient: payment.payTo, amount: payment.amount.toString() },
                ]),
                account.operator.currentEpoch().catch(() => null),
              ]);
              checkPrepareEnvelope(prep, deployment, this.payer, account.last);
              const resolution = this.planUnresolvedResolution(account, prep, true);
              await checkPrepare(
                prep,
                deployment,
                this.payer,
                payment,
                pendingRecord.effectiveCap,
                resolution.nextLast,
                resolution.expectedPreviousRoot,
              );
              const pendingOutcome = classifyOutcome(
                pendingRecord,
                prep.typedData.message,
                prep.previous,
              );
              this.commitUnresolvedResolution(account, resolution);
              account.cached = buildCachedState(
                currentEpoch,
                prep,
                deployment,
                payment.amount,
                syncStartedAtMs,
              );

              if (resolution.nextUnresolved.length >= CLEARING_MAX_UNRESOLVED) {
                return;
              }
              const prepEpoch = BigInt(prep.typedData.message.epoch);
              const pendingEpoch = BigInt(pendingRecord.req.payerState.epoch);
              if (
                pendingOutcome === "dropped" ||
                (pendingOutcome === "open" &&
                  prepEpoch === pendingEpoch &&
                  !pendingFeeMatchesQuote(pendingRecord, deployment, prep.fee))
              ) {
                return { recovered: true as const };
              }
              return;
            } catch {
              // Operator unreachable or response failed validation: fail closed to unresolved.
            }
          }

          // Non-success, including settlement_pending, becomes unresolved. A cached payload could
          // otherwise be attached to a different request for the same merchant and price.
          account.phase = "unresolved";
          account.cached = null;
        });
      },
    };
  }

  /**
   * Returns payment outcome counters observed since construction.
   *
   * @returns Snapshot of client payment statistics
   */
  stats(): ClearingClientStats {
    return {
      paid: this.paidCount,
      chargedNotServed: this.chargedNotServedCount,
      unknown: this.unknownCount,
      receiptErrors: this.receiptErrorCount,
    };
  }

  /**
   * Reads the signer's open epoch account view (`epoch`, `spendable`, `received`, `deploymentId`)
   * from the pinned clearing operator for `network`.
   *
   * @param network - CAIP-2 EVM network identifier (e.g. `eip155:84532`)
   * @param options - Optional abort signal
   * @param options.signal - AbortSignal to cancel the request
   * @returns Open epoch account view
   */
  async getAccount(
    network: Network,
    options?: { signal?: AbortSignal },
  ): Promise<ClearingAccountView> {
    const account = await this.ensureAccount(network, options?.signal);
    return getClearingAccount(account.operator, this.payer, options?.signal);
  }

  /**
   * Deposits ERC-20 tokens into the clearing settlement contract for `network` and optionally
   * waits for operator `open.spendable` to reflect the deposit.
   *
   * @param network - CAIP-2 EVM network identifier (e.g. `eip155:84532`)
   * @param amount - Human-readable `Money` (e.g. `"$5"`, `"1.5 USDC"`, `2.5`) or atomic `bigint`
   * @param options - Optional viem clients, RPC URL, and polling options
   * @returns Transaction hashes, atomic amount, and optional updated spendable balance
   */
  async deposit(
    network: Network,
    amount: Money | bigint,
    options?: ClearingDepositOptions,
  ): Promise<ClearingDepositResult> {
    const account = await this.ensureAccount(network, options?.signal);
    const result = await depositClearing({
      deployment: account.deployment,
      operator: account.operator,
      signer: this.signer,
      amount,
      ...options,
    });
    await this.withAccountLock(account, async () => {
      account.cached = null;
    });
    return result;
  }

  /**
   * Signs an EIP-712 `Withdrawal` request for `network`, waits until ready, and claims the
   * payout onchain via `settlement.withdrawPayout(uint64, bytes)`.
   *
   * @param network - CAIP-2 EVM network identifier (e.g. `eip155:84532`)
   * @param amountOrAll - `"all"`, human-readable `Money`, or atomic `bigint`
   * @param options - Optional viem clients, RPC URL, withdrawal tag, and polling options
   * @returns Withdrawal identifier, epoch, released atomic amount, and claim transaction hash
   */
  async withdraw(
    network: Network,
    amountOrAll: "all" | Money | bigint,
    options?: ClearingWithdrawOptions,
  ): Promise<ClearingWithdrawResult> {
    const account = await this.ensureAccount(network, options?.signal);
    const result = await withdrawClearing({
      deployment: account.deployment,
      operator: account.operator,
      signer: this.signer,
      amountOrAll,
      ...options,
    });
    await this.withAccountLock(account, async () => {
      account.cached = null;
    });
    return result;
  }

  /**
   * Builds and signs a dual-epoch `clearing` payment payload.
   * Signs locally with zero operator calls in steady state; calls the pinned operator over TLS on
   * cold start, after idle periods, when local spendable balance looks low, or when unresolved
   * authorizations need reconciliation.
   *
   * @param x402Version - Protocol version (must be `2`)
   * @param paymentRequirements - Server-advertised payment requirements
   * @param context - Optional payload creation context carrying spend-control caps
   * @returns Signed `PaymentPayloadResult`
   */
  async createPaymentPayload(
    x402Version: number,
    paymentRequirements: PaymentRequirements,
    context?: PaymentPayloadContext,
  ): Promise<PaymentPayloadResult> {
    if (x402Version !== 2) {
      throw new Error(`Unsupported x402Version: ${x402Version}. Only version 2 is supported.`);
    }

    await this.ensureAccount(paymentRequirements.network);
    const { deployment, payment } = parseRequirements(
      paymentRequirements,
      this.deployments,
      this.payer,
    );
    const effectiveCap = this.resolveEffectiveCap(context?.maxAmountPerPayment);
    if (effectiveCap !== undefined && payment.amount > effectiveCap) {
      throw new Error("clearing client: amount and fee exceed maxAmountPerPayment");
    }

    const account = this.requireAccount(deployment.network);
    return this.withAccountLock(account, async () => {
      if (account.pending !== null && account.phase === "inFlight") {
        const elapsedMs = Date.now() - account.sinceMs;
        if (elapsedMs >= this.inFlightLimitMs) {
          account.phase = "unresolved";
          account.cached = null;
        } else {
          throw new PaymentInFlightError(this.inFlightLimitMs - elapsedMs);
        }
      }

      // Sign locally while the cache is fresh, spendable covers amount plus fee, and nothing is unresolved.
      // Otherwise refresh with prepare before rejecting.
      const cached = account.cached;
      const freshnessMs = cacheFreshnessMs(deployment);
      const canUseLocalSigning = this.localSigning && freshnessMs > 0;
      const cacheAgeMs = cached === null ? -1 : Date.now() - cached.syncedAtMs;
      if (
        canUseLocalSigning &&
        cached !== null &&
        account.phase !== "unresolved" &&
        account.unresolved.length === 0 &&
        cacheAgeMs >= 0 &&
        cacheAgeMs < freshnessMs
      ) {
        const fee = cached.feeRule ? computeClearingFee(cached.feeRule, payment.amount) : 0n;
        const withinCap =
          fee <= CLEARING_MAX_U64 - payment.amount &&
          (effectiveCap === undefined || payment.amount + fee <= effectiveCap);
        const totalSpend = withinCap ? payment.amount + fee : 0n;
        if (withinCap && cached.spendable >= totalSpend) {
          const credits: ClearingCredit[] = [
            { recipient: payment.payTo, amount: payment.amount.toString() },
          ];
          if (fee > 0n) {
            credits.push({ recipient: deployment.feeAccount, amount: fee.toString() });
            credits.sort((a, b) => compareAddress(a.recipient, b.recipient));
          }
          const nextEntries = tryAdvanceLocalEntries(cached.entries, credits);
          if (nextEntries !== null) {
            const latest =
              cached.entries.length === 0 ? CLEARING_EMPTY_ROOT : paymentsRoot(cached.entries);
            const payerState: ClearingState = {
              epoch: cached.epoch,
              account: this.payer,
              payments: paymentsRoot(nextEntries),
              previous: cached.previousRoot,
            };
            const nextState: ClearingState = {
              epoch: (BigInt(cached.epoch) + 1n).toString(),
              account: this.payer,
              payments: creditsRoot(credits),
              previous: latest,
            };
            const signature = await this.signState(deployment, payerState);
            const nextSignature = await this.signState(deployment, nextState);
            const req: ClearingPayRequest = {
              payerState,
              signature,
              credits,
              nextSignature,
              latest,
            };
            const payload: Record<string, unknown> = JSON.parse(
              JSON.stringify({ payRequest: req }),
            ) as Record<string, unknown>;
            account.pending = {
              req,
              digest: payRequestDigest(req),
              entries: nextEntries,
              totalSpend,
              effectiveCap,
              usedCache: true,
              delivered: false,
            };
            account.phase = "inFlight";
            account.sinceMs = Date.now();
            return { x402Version: 2, payload };
          }
        }
      }

      // Cache miss, expiry, low balance, unresolved payments, or localSigning false: call prepare.
      const syncStartedAtMs = Date.now();
      const [prep, currentEpoch] = await Promise.all([
        account.operator.prepare(this.payer, [
          { recipient: payment.payTo, amount: payment.amount.toString() },
        ]),
        canUseLocalSigning
          ? account.operator.currentEpoch().catch(() => null)
          : Promise.resolve(null),
      ]);
      checkPrepareEnvelope(prep, deployment, this.payer, account.last);
      const resolution = this.planUnresolvedResolution(account, prep, false);
      const totalSpend = await checkPrepare(
        prep,
        deployment,
        this.payer,
        payment,
        effectiveCap,
        resolution.nextLast,
        resolution.expectedPreviousRoot,
      );

      const latest = prep.previous.payments ?? CLEARING_EMPTY_ROOT;
      const baseReq: Omit<ClearingPayRequest, "signature" | "nextSignature"> = {
        payerState: prep.typedData.message,
        credits: prep.credits,
        latest,
      };
      const nextState: ClearingState = {
        epoch: (BigInt(baseReq.payerState.epoch) + 1n).toString(),
        account: baseReq.payerState.account,
        payments: prep.next.typedData.message.payments,
        previous: latest,
      };

      // Do not sign a state that matches an open unresolved authorization.
      // A deterministic signer would otherwise reuse that request for a different resource.
      for (const open of resolution.nextUnresolved) {
        const openNext = nextStateForRequest(open.req);
        if (
          statesEqual(open.req.payerState, baseReq.payerState) ||
          statesEqual(openNext, baseReq.payerState) ||
          statesEqual(open.req.payerState, nextState) ||
          statesEqual(openNext, nextState)
        ) {
          throw new Error(
            "clearing client: prepared payment conflicts with an open unresolved authorization",
          );
        }
      }

      if (resolution.nextUnresolved.length >= CLEARING_MAX_UNRESOLVED) {
        throw new Error("clearing client: too many open unresolved authorizations");
      }

      this.commitUnresolvedResolution(account, resolution);
      account.cached = canUseLocalSigning
        ? buildCachedState(currentEpoch, prep, deployment, payment.amount, syncStartedAtMs)
        : null;

      const signature = await this.signState(deployment, baseReq.payerState);
      const nextSignature = await this.signState(deployment, nextState);
      const req: ClearingPayRequest = {
        payerState: baseReq.payerState,
        signature,
        credits: baseReq.credits,
        nextSignature,
        latest: baseReq.latest,
      };

      const payload: Record<string, unknown> = JSON.parse(
        JSON.stringify({ payRequest: req }),
      ) as Record<string, unknown>;
      const record: SignedRequestRecord = {
        req,
        digest: payRequestDigest(req),
        entries: prep.entries,
        totalSpend,
        effectiveCap,
        usedCache: false,
        delivered: false,
      };
      account.pending = record;
      account.phase = "inFlight";
      account.sinceMs = Date.now();

      return {
        x402Version: 2,
        payload,
      };
    });
  }

  /**
   * Pins a validated deployment and creates its `AccountState`.
   *
   * @param deployment - Validated clearing deployment
   * @returns Newly pinned `AccountState`
   */
  private pinDeployment(deployment: ResolvedClearingDeployment): AccountState {
    if (this.payer.toLowerCase() === deployment.feeAccount.toLowerCase()) {
      throw new Error("clearing client: payer cannot be the deployment feeAccount");
    }
    const account: AccountState = {
      deployment,
      operator: new ClearingOperatorClient(
        deployment.operatorUrl,
        this.fetchFn,
        this.operatorTimeoutMs,
      ),
      lock: Promise.resolve(),
      cached: null,
      last: null,
      pending: null,
      phase: "idle",
      sinceMs: 0,
      unresolved: [],
    };
    this.deployments.set(deployment.network, deployment);
    this.accounts.set(deployment.network, account);
    return account;
  }

  /**
   * Returns the pinned `AccountState` for `network`, lazily fetching `GET /v1/deployment`
   * once from the configured operator URL if not yet resolved.
   *
   * @param network - CAIP-2 EVM network identifier
   * @param signal - Optional AbortSignal bounding how long this caller waits
   * @returns Pinned `AccountState`
   */
  private async ensureAccount(network: Network, signal?: AbortSignal): Promise<AccountState> {
    const existing = this.accounts.get(network);
    if (existing) {
      return existing;
    }
    const operatorUrl = this.lazyOperatorUrls.get(network);
    if (!operatorUrl) {
      throw new Error("clearing client: network is not a pinned deployment's");
    }
    if (signal?.aborted) {
      throw new Error("clearing client: deployment resolution aborted");
    }
    let pending = this.pendingDeployments.get(network);
    if (!pending) {
      pending = fetchClearingDeployment(network, {
        operatorUrl,
        fetch: this.fetchFn,
        timeoutMs: this.operatorTimeoutMs,
      })
        .then(deployment => this.pinDeployment(deployment))
        .finally(() => {
          this.pendingDeployments.delete(network);
        });
      this.pendingDeployments.set(network, pending);
    }
    if (!signal) {
      return pending;
    }
    let onAbort: (() => void) | undefined;
    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error("clearing client: deployment resolution aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return await Promise.race([pending, abortPromise]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  /**
   * Resolves the per-network `AccountState`, throwing if `network` is not pinned.
   *
   * @param network - CAIP-2 EVM network identifier
   * @returns Pinned `AccountState`
   */
  private requireAccount(network: Network): AccountState {
    const account = this.accounts.get(network);
    if (!account) {
      throw new Error("clearing client: network is not a pinned deployment's");
    }
    return account;
  }

  /**
   * Parses an optional core spend-control atomic cap (`context.maxAmountPerPayment`).
   *
   * @param coreMaxAmount - Optional atomic cap string passed by `@x402/core`
   * @returns Parsed cap for `amount + fee`, or `undefined` when spend controls are disabled
   */
  private resolveEffectiveCap(coreMaxAmount?: string): bigint | undefined {
    if (coreMaxAmount === undefined) {
      return undefined;
    }
    if (!NON_NEGATIVE_INT_RE.test(coreMaxAmount)) {
      throw new Error("clearing client: invalid maxAmountPerPayment");
    }
    return BigInt(coreMaxAmount);
  }

  /**
   * Serializes all state transitions and operator calls for one deployment account.
   *
   * @param account - Per-network account state
   * @param fn - Async critical section
   * @returns Result of `fn`
   */
  private async withAccountLock<T>(account: AccountState, fn: () => Promise<T>): Promise<T> {
    const prev = account.lock;
    let release!: () => void;
    account.lock = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Signs `state` via `ClientEvmSigner.signTypedData`, normalizes `v`, and verifies recovery.
   *
   * @param deployment - Pinned clearing deployment
   * @param state - State to sign
   * @returns Canonical 65-byte signature hex string
   */
  private async signState(
    deployment: ClearingDeployment,
    state: ClearingState,
  ): Promise<`0x${string}`> {
    const typedData = buildStateTypedData(deployment, state);
    const rawSig = await this.signer.signTypedData({
      domain: { ...typedData.domain },
      types: { State: [...typedData.types.State] },
      primaryType: typedData.primaryType,
      message: { ...typedData.message },
    });

    let sig: `0x${string}`;
    try {
      sig = normalizeSignerSignature(
        rawSig,
        "clearing client: the signer's signature does not recover to it",
      );
    } catch {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }
    let recovered: `0x${string}`;
    try {
      recovered = await recoverStateSigner(deployment, state, sig);
    } catch {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }
    if (recovered.toLowerCase() !== this.payer.toLowerCase()) {
      throw new Error("clearing client: the signer's signature does not recover to it");
    }
    return sig;
  }

  /**
   * Computes candidate state and counter updates for unresolved payments against `prep`
   * without mutating `account` or stats until `checkPrepare` succeeds.
   *
   * @param account - Per-network account state
   * @param prep - Operator prepare response
   * @param includeInFlightPending - Include current in-flight pending record (used during refusal resync)
   * @returns Pure reconciliation plan ready to commit after validation
   */
  private planUnresolvedResolution(
    account: AccountState,
    prep: PrepareResponse,
    includeInFlightPending: boolean,
  ): UnresolvedResolutionPlan {
    const includePending =
      account.pending !== null && (account.phase === "unresolved" || includeInFlightPending);
    const candidates = includePending
      ? [...account.unresolved, account.pending!]
      : [...account.unresolved];
    let nextPending = includePending ? null : account.pending;
    let nextPhase: PaymentPhase = includePending ? "idle" : account.phase;

    const msg = prep.typedData.message;
    const kept: SignedRequestRecord[] = [];
    let latest: CountersignedState | null = null;
    let chargedNotServedDelta = 0;
    let unknownDelta = 0;

    for (const record of candidates) {
      const outcome = classifyOutcome(record, msg, prep.previous);
      if (outcome === "open") {
        kept.push(record);
      } else if (outcome === "taken") {
        if (!record.delivered) {
          chargedNotServedDelta += 1;
        }
        for (const candidate of [currentCountersigned(record), nextCountersigned(record)]) {
          if (
            candidate.state.epoch === msg.epoch &&
            candidate.state.previous.toLowerCase() === msg.previous.toLowerCase() &&
            countersignedMatchesPrevious(candidate, prep.previous)
          ) {
            latest = candidate;
          }
        }
      } else if (outcome === "unknown") {
        unknownDelta += 1;
      }
    }

    let nextUnresolved = kept;

    let nextLast = account.last;
    let expectedPreviousRoot: `0x${string}` | null = null;
    if (account.last !== null && BigInt(msg.epoch) === BigInt(account.last.state.epoch) + 1n) {
      expectedPreviousRoot = account.last.state.payments;
      for (const record of candidates) {
        if (
          BigInt(record.req.payerState.epoch) === BigInt(account.last.state.epoch) &&
          msg.previous.toLowerCase() === record.req.payerState.payments.toLowerCase()
        ) {
          expectedPreviousRoot = record.req.payerState.payments;
        }
      }
    }
    if (latest !== null) {
      if (nextPending !== null) {
        const cur = currentCountersigned(nextPending).state;
        const next = nextCountersigned(nextPending).state;
        if (statesEqual(cur, latest.state) || statesEqual(next, latest.state)) {
          nextPending = null;
          nextPhase = "idle";
        }
      }
      if (nextLast === null || BigInt(latest.state.epoch) >= BigInt(nextLast.state.epoch)) {
        nextLast = latest;
      }
      nextUnresolved = [];
    }

    return {
      nextLast,
      expectedPreviousRoot,
      nextUnresolved,
      nextPending,
      nextPhase,
      chargedNotServedDelta,
      unknownDelta,
    };
  }

  /**
   * Commits a previously planned unresolved-payment reconciliation after `checkPrepare` passes.
   *
   * @param account - Per-network account state
   * @param plan - Validated reconciliation plan
   */
  private commitUnresolvedResolution(account: AccountState, plan: UnresolvedResolutionPlan): void {
    account.last = plan.nextLast;
    account.unresolved = plan.nextUnresolved;
    account.pending = plan.nextPending;
    account.phase = plan.nextPhase;
    this.chargedNotServedCount += plan.chargedNotServedDelta;
    this.unknownCount += plan.unknownDelta;
  }

  /**
   * Selects whichever of a signed request's two states matches `countersigned`.
   *
   * @param record - Signed request record
   * @param countersigned - Verified state from the operator receipt
   * @returns Matching `CountersignedState`
   */
  private selectCountersigned(
    record: SignedRequestRecord,
    countersigned: ClearingState,
  ): CountersignedState {
    if (statesEqual(countersigned, record.req.payerState)) {
      return currentCountersigned(record);
    }
    return nextCountersigned(record);
  }

  /**
   * Advances `account.last` and `account.cached` to `countersigned` after receipt verification.
   *
   * @param account - Per-network account state
   * @param record - Settled request record
   * @param countersigned - Verified countersigned state
   */
  private acceptState(
    account: AccountState,
    record: SignedRequestRecord,
    countersigned: CountersignedState,
  ): void {
    if (account.pending !== null) {
      const cur = currentCountersigned(account.pending).state;
      const next = nextCountersigned(account.pending).state;
      if (statesEqual(cur, countersigned.state) || statesEqual(next, countersigned.state)) {
        account.pending = null;
        account.phase = "idle";
      }
    }
    if (
      account.last === null ||
      BigInt(countersigned.state.epoch) >= BigInt(account.last.state.epoch)
    ) {
      account.last = countersigned;
    }
    if (
      this.localSigning &&
      account.cached !== null &&
      BigInt(countersigned.state.epoch) >= BigInt(account.cached.epoch)
    ) {
      const advancedEpoch = BigInt(countersigned.state.epoch) > BigInt(account.cached.epoch);
      // A fallback receipt confirms the payment, not the fee rule for the new epoch.
      const syncedAtMs = account.cached.syncedAtMs;
      const ageMs = Date.now() - syncedAtMs;
      if (advancedEpoch || ageMs < 0 || ageMs >= cacheFreshnessMs(account.deployment)) {
        account.cached = null;
      } else {
        account.cached = {
          epoch: countersigned.state.epoch,
          previousRoot: countersigned.state.previous,
          entries: countersigned.entries.map(e => ({ ...e })),
          feeRule: account.cached.feeRule,
          spendable:
            account.cached.spendable >= record.totalSpend
              ? account.cached.spendable - record.totalSpend
              : 0n,
          syncedAtMs,
        };
      }
    }
    account.unresolved = [];
  }
}
