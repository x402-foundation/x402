import type { PaymentRequirements } from "@x402/core/types";
import { TRANSFER_TOPIC } from "./constants";
import type { TransactionInfo } from "./types";
import { normalizeAddress, normalizeTxID } from "./utils";

/**
 * Validate exact-length display hex without trimming or truncating bytes.
 *
 * @param value - Raw node value.
 * @param bytes - Required length.
 * @returns Lowercase byte string, or undefined.
 */
function hex(value: unknown, bytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const h = value.replace(/^0x/i, "").toLowerCase();
  return new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(h) ? h : undefined;
}
/**
 * Decode TVM and exact TRC-20 transfer evidence from a policy-confirmed receipt.
 *
 * @param info - Receipt fetched from the configured node view.
 * @param txID - Locally derived original ID.
 * @param requirements - Original trusted terms.
 * @param payer - Expected debited account.
 * @param facilitators - Submitting accounts that must not fund the token transfer.
 * @returns success, failure for complete contradictory evidence, or pending.
 */
export function evaluateReceipt(
  info: TransactionInfo,
  txID: string,
  requirements: PaymentRequirements,
  payer: string,
  facilitators: readonly string[],
): "success" | "failure" | "pending" {
  if (
    !info ||
    !Number.isSafeInteger(info.blockNumber) ||
    info.blockNumber! < 0 ||
    !info.id ||
    normalizeTxID(info.id) !== txID
  )
    return "pending";
  if (!info.receipt?.result) return "pending";
  if (info.receipt.result !== "SUCCESS") {
    const failures = [
      "FAILED",
      "REVERT",
      "BAD_JUMP_DESTINATION",
      "OUT_OF_MEMORY",
      "PRECOMPILED_CONTRACT",
      "STACK_TOO_SMALL",
      "STACK_TOO_LARGE",
      "ILLEGAL_OPERATION",
      "STACK_OVERFLOW",
      "OUT_OF_ENERGY",
      "OUT_OF_TIME",
      "JVM_STACK_OVER_FLOW",
      "TRANSFER_FAILED",
      "INVALID_CODE",
    ];
    return failures.includes(info.receipt.result) ? "failure" : "pending";
  }
  if (!Array.isArray(info.log)) return "pending";
  const token = normalizeAddress(requirements.asset).slice(2);
  const from = normalizeAddress(payer).slice(2);
  const to = normalizeAddress(requirements.payTo).slice(2);
  const submitters = facilitators.map(a => normalizeAddress(a).slice(2));
  let matches = 0;
  for (const log of info.log) {
    if (!Array.isArray(log.topics) || hex(log.topics[0], 32) !== TRANSFER_TOPIC) continue;
    const emitter = hex(log.address, 20);
    if (emitter !== token) {
      // A standard Transfer debiting a submitting account contradicts facilitator safety.
      const source = hex(log.topics[1], 32);
      if (source?.startsWith("0".repeat(24)) && submitters.includes(source.slice(24)))
        return "failure";
      continue;
    }
    const source = hex(log.topics[1], 32);
    const target = hex(log.topics[2], 32);
    const amount = hex(log.data, 32);
    if (
      log.topics.length !== 3 ||
      !source?.startsWith("0".repeat(24)) ||
      !target?.startsWith("0".repeat(24)) ||
      !amount
    )
      return "failure";
    const src = source.slice(24);
    const dst = target.slice(24);
    if (submitters.includes(src)) return "failure";
    if (src === from) {
      if (dst !== to || BigInt("0x" + amount) !== BigInt(requirements.amount)) return "failure";
      matches++;
    } else if (src === to && BigInt("0x" + amount) > 0n) {
      return "failure"; // A reversal/forwarding transfer contradicts the exact recipient effect.
    }
  }
  return matches === 1 ? "success" : "failure";
}
