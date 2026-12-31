import type { PendingSettlementStore } from "@x402/core/facilitator";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";
import type { Transaction } from "casper-js-sdk";
import { SETTLEMENT_TTL_MS } from "../../constants";
import { parseCanonicalU64 } from "../../permit2";
import type { SettlementCache } from "../../settlementCache";
import { isCasperTransactionExecutionError, isCasperTransactionRejectedError } from "../../signer";
import { parseUptoPayload, type UptoCasperPayload } from "../../types";
import { mapRevert } from "./args";
import {
  ErrDuplicateSettlement,
  ErrFacilitatorMismatch,
  ErrInvalidPayload,
  ErrInvalidTransactionState,
  ErrSettlementPending,
} from "./errors";
import {
  buildSettleCall,
  SettlingAccountMismatchError,
  verifyUpto,
  type VerifyDeps,
  type VerifyResult,
} from "./verify";

/** Scheme internals settlement needs. */
export type SettleDeps = VerifyDeps & {
  settlementCache: SettlementCache;
  pendingSettlementStore: PendingSettlementStore;
};

/**
 * Caps the deadline used as a dedupe expiry. Verification rejects any
 * deadline anywhere near it.
 */
const MAX_DEDUPE_DEADLINE = 1n << 62n;

const errorMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Returns when to stop tracking an authorization: its deadline (capped at
 * 2^62 seconds) plus SETTLEMENT_TTL_MS, because verify judges the deadline on
 * chain time, which can lag the wall clock. A nonzero settlement is also kept
 * at least SETTLEMENT_TTL_MS from now so an in-flight broadcast stays tracked.
 *
 * @param deadline - Authorization deadline in Unix seconds.
 * @param nonzero - Whether the settlement amount is nonzero.
 * @param nowMs - Current time in milliseconds.
 * @returns Expiry in milliseconds since epoch.
 */
export function dedupeExpiry(deadline: bigint, nonzero: boolean, nowMs = Date.now()): number {
  const capped = deadline > MAX_DEDUPE_DEADLINE ? MAX_DEDUPE_DEADLINE : deadline;
  const expiresAt = Number(capped) * 1000 + SETTLEMENT_TTL_MS;
  const inFlight = nowMs + SETTLEMENT_TTL_MS;
  return nonzero && expiresAt < inFlight ? inFlight : expiresAt;
}

/** Identifies one settlement across calls. */
type SettleKeys = {
  /** Pending store key: the lowercase signature. */
  pending: string;
  /** Settlement cache key: lowercase network:from:nonce. */
  settlement: string;
};

/**
 * Builds a failed settle response.
 *
 * @param reason - Error reason.
 * @param payer - Payer, once the payload has parsed.
 * @param network - Network.
 * @param transaction - Transaction hash, once one exists.
 * @param message - Detail message.
 * @returns Failed response.
 */
function failure(
  reason: string,
  payer: string | undefined,
  network: Network,
  transaction: string,
  message: string,
): SettleResponse {
  return {
    success: false,
    errorReason: reason,
    errorMessage: message,
    payer,
    transaction,
    network,
  };
}

/**
 * Runs a pending-store call whose failure must not change the outcome.
 *
 * @param call - Store call.
 * @returns The call's result, or undefined if it failed.
 */
async function ignoringErrors<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch {
    return undefined;
  }
}

/**
 * Re-runs full verification with requirements.amount as the amount to charge,
 * then settles it through the proxy's settle entry point. A zero amount
 * submits nothing. Each authorization (network, from, nonce) is tracked so it
 * is settled at most once.
 *
 * @param deps - Scheme internals.
 * @param payload - Payment payload.
 * @param requirements - Payment requirements; amount is the amount to charge.
 * @returns Settle response; expected failures are returned, not thrown.
 */
export async function settleUpto(
  deps: SettleDeps,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<SettleResponse> {
  const network = requirements.network;

  let p: UptoCasperPayload;
  try {
    p = parseUptoPayload(payload.payload);
  } catch (err) {
    return failure(ErrInvalidPayload, undefined, network, "", errorMessage(err));
  }
  const auth = p.permit2Authorization;
  const payer = auth.from;
  const keys: SettleKeys = {
    pending: p.signature.toLowerCase(),
    settlement: [requirements.network, auth.from, auth.nonce].join(":").toLowerCase(),
  };

  // A settlement_pending result keeps its cache entry, so the pending store
  // must be consulted before the cache or a retry could never reconcile.
  const pendingHash = await ignoringErrors(() => deps.pendingSettlementStore.get(keys.pending));
  if (pendingHash) {
    // Remove before reconciling so a later retry misses here and is rejected
    // by the duplicate settlement check below instead.
    await ignoringErrors(() => deps.pendingSettlementStore.delete(keys.pending));
    return awaitSettlement(deps, keys, pendingHash, payer, network, requirements.amount);
  }

  let deadline: bigint;
  try {
    deadline = parseCanonicalU64(auth.deadline);
  } catch (err) {
    return failure(ErrInvalidPayload, payer, network, "", `invalid deadline: ${errorMessage(err)}`);
  }
  // No await between this check and its insert: isDuplicateUntil does both.
  const expiresAtMs = dedupeExpiry(deadline, requirements.amount !== "0");
  if (deps.settlementCache.isDuplicateUntil(keys.settlement, expiresAtMs)) {
    return failure(
      ErrDuplicateSettlement,
      payer,
      network,
      "",
      "authorization is already settled or being settled",
    );
  }

  let release = true;
  try {
    let result: VerifyResult;
    try {
      result = await verifyUpto(deps, payload, requirements, "settle");
    } catch (err) {
      return failure(ErrInvalidTransactionState, payer, network, "", errorMessage(err));
    }
    if (!result.ok) {
      const { invalidReason, invalidMessage, payer: verifyPayer } = result.response;
      return failure(
        invalidReason ?? ErrInvalidTransactionState,
        verifyPayer,
        network,
        "",
        invalidMessage ?? "",
      );
    }
    const v = result.verified;

    // Zero settlement: nothing to submit, and the nonce stays unused, so the
    // authorization stays tracked until its deadline.
    if (v.transferAmount === 0n) {
      release = false;
      return {
        success: true,
        transaction: "",
        network,
        payer: v.payer,
        amount: requirements.amount,
      };
    }

    let transaction: Transaction;
    try {
      transaction = buildSettleCall(deps, v, "transaction-v1");
    } catch (err) {
      const reason =
        err instanceof SettlingAccountMismatchError
          ? ErrFacilitatorMismatch
          : ErrInvalidTransactionState;
      return failure(reason, v.payer, network, "", errorMessage(err));
    }
    try {
      await deps.signer.signTransaction(transaction, network);
    } catch (err) {
      return failure(ErrInvalidTransactionState, v.payer, network, "", errorMessage(err));
    }
    // Taken before broadcasting so a transport failure still reports it.
    const txHash = transaction.hash.toHex();
    try {
      await deps.signer.putTransaction(network, transaction);
    } catch (err) {
      if (isCasperTransactionRejectedError(err)) {
        // The node answered and rejected the transaction: nothing was broadcast.
        return failure(ErrInvalidTransactionState, v.payer, network, txHash, errorMessage(err));
      }
      // Transport failure: the node may have accepted it. Keep the
      // authorization tracked and let a retry reconcile instead of rebroadcasting.
      release = false;
      return await markPending(deps, keys, txHash, v.payer, network, err);
    }
    // Broadcast: keep the authorization tracked until its expiry, whatever
    // the outcome, unless execution fails terminally.
    release = false;
    return await awaitSettlement(deps, keys, txHash, v.payer, network, requirements.amount);
  } finally {
    if (release) deps.settlementCache.delete(keys.settlement);
  }
}

/**
 * Waits for the settlement transaction to execute. A terminal execution
 * failure maps its revert and releases the authorization; any other wait
 * failure records the hash so a retry reconciles instead of rebroadcasting.
 *
 * @param deps - Scheme internals.
 * @param keys - Pending store and settlement cache keys.
 * @param txHash - Settlement transaction hash.
 * @param payer - Payer.
 * @param network - Network.
 * @param amount - Settled amount, reported on success.
 * @returns Settle response.
 */
async function awaitSettlement(
  deps: SettleDeps,
  keys: SettleKeys,
  txHash: string,
  payer: string,
  network: Network,
  amount: string,
): Promise<SettleResponse> {
  try {
    await deps.signer.waitForTransaction(network, txHash);
  } catch (err) {
    if (isCasperTransactionExecutionError(err)) {
      await ignoringErrors(() => deps.pendingSettlementStore.delete(keys.pending));
      deps.settlementCache.delete(keys.settlement);
      return failure(mapRevert(err.executionMessage), payer, network, txHash, err.message);
    }
    return markPending(deps, keys, txHash, payer, network, err);
  }

  await ignoringErrors(() => deps.pendingSettlementStore.delete(keys.pending));
  return { success: true, transaction: txHash, network, payer, amount };
}

/**
 * Records txHash so a retry reconciles it instead of rebroadcasting, and
 * returns settlement_pending carrying the hash.
 *
 * @param deps - Scheme internals.
 * @param keys - Pending store and settlement cache keys.
 * @param txHash - Settlement transaction hash.
 * @param payer - Payer.
 * @param network - Network.
 * @param cause - The failure that left the settlement unconfirmed.
 * @returns settlement_pending response.
 */
async function markPending(
  deps: SettleDeps,
  keys: SettleKeys,
  txHash: string,
  payer: string,
  network: Network,
  cause: unknown,
): Promise<SettleResponse> {
  try {
    await deps.pendingSettlementStore.set(keys.pending, txHash);
  } catch (setErr) {
    // The authorization stays tracked, so a retry is rejected as a duplicate
    // rather than broadcast again; reconcile with txHash.
    return failure(
      ErrSettlementPending,
      payer,
      network,
      txHash,
      `${errorMessage(cause)}; failed to persist for retry: ${errorMessage(setErr)}`,
    );
  }
  return failure(ErrSettlementPending, payer, network, txHash, errorMessage(cause));
}
