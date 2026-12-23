import type { PaymentRequirements } from "@x402/core/types";
import { decodeAttoAddress, isRecord, readInteger } from "./block";
import { ATTO_ASSET, ATTO_MAX_AMOUNT, MAX_FUTURE_MS } from "./constants";
import type { DecodedAttoPayment } from "./block";
import type { AttoAccount } from "./types";

/**
 * Validates the native asset id and exact atomic amount.
 *
 * @param asset - Requirements or price asset.
 * @param amount - Amount in raw units.
 * @returns Exact amount.
 */
export function validateAmount(asset: unknown, amount: unknown): bigint {
  if (asset !== ATTO_ASSET) throw new Error('Atto exact payments require asset "ATTO"');
  return readInteger(amount, 1n, ATTO_MAX_AMOUNT);
}

/**
 * Validates mandatory terms and optional method and flow.
 *
 * @param requirements - Requirements offered or echoed by a payer.
 * @returns Exact amount.
 */
export function validateRequirements(requirements: PaymentRequirements): bigint {
  const amount = validateAmount(requirements.asset, requirements.amount);
  decodeAttoAddress(requirements.payTo);
  if (!Number.isInteger(requirements.maxTimeoutSeconds) || requirements.maxTimeoutSeconds <= 0) {
    throw new Error("Atto maxTimeoutSeconds must be a positive integer");
  }
  const extra = requirements.extra;
  if (
    extra !== undefined &&
    (!isRecord(extra) ||
      (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== "native") ||
      (extra.paymentFlow !== undefined && extra.paymentFlow !== "authorization"))
  ) {
    throw new Error("Atto exact payments require the native method and authorization flow");
  }
  const splits = extra?.splits;
  if (splits != null && (!Array.isArray(splits) || splits.length > 0)) {
    throw new Error("Atto exact does not support extra.splits");
  }
  return amount;
}

/**
 * Checks the sender's frontier, funds, and admission window.
 *
 * @param payment - Offline-verified transaction.
 * @param account - Trusted sender state.
 * @param now - Current time in epoch milliseconds.
 * @param maxTimeoutSeconds - Maximum age at first submission.
 * @returns Wire rejection reason, if invalid.
 */
export function validateAccountState(
  payment: DecodedAttoPayment,
  account: AttoAccount | null,
  now: bigint,
  maxTimeoutSeconds: number,
): string | undefined {
  const { block } = payment.transaction;
  if (
    !account ||
    payment.height !== account.height + 1n ||
    block.previous !== account.lastTransactionHash.toUpperCase() ||
    block.version < account.version
  ) {
    return "invalid_exact_atto_chain_state";
  }
  if (account.balance < payment.amount) return "insufficient_funds";
  if (account.balance !== payment.balance + payment.amount) return "invalid_exact_atto_chain_state";
  if (
    payment.timestamp <= account.lastTransactionTimestamp ||
    payment.timestamp > now + MAX_FUTURE_MS ||
    now > payment.timestamp + 1000n * BigInt(maxTimeoutSeconds)
  ) {
    return "invalid_exact_atto_timestamp";
  }
}
