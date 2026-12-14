import { createPublicKey, verify } from "node:crypto";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { decodeTransaction, isAttoNetwork, isRecord, type DecodedAttoPayment } from "../../block";
import { ATTO_NETWORKS } from "../../constants";
import { validateRequirements } from "../../requirements";
import type { AttoNetwork } from "../../types";
import { verifyWork } from "../../work";

const ED25519_SPKI_PREFIX = Buffer.from("302A300506032B6570032100", "hex");

/**
 * Verifies the raw block hash with the sender's Ed25519 public key.
 *
 * @param payment - Decoded Atto transaction.
 * @returns Whether its signature is valid.
 */
export function verifySignature(payment: DecodedAttoPayment): boolean {
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, payment.publicKey]),
    format: "der",
    type: "spki",
  });
  return verify(null, payment.blockHash, key, payment.signature);
}

export type OfflineValidation =
  | { reason: string; payer?: string }
  | { payment: DecodedAttoPayment; network: AttoNetwork; payer: string; terms: string };

const terms = (requirements: PaymentRequirements) =>
  JSON.stringify([
    requirements.scheme,
    requirements.network,
    requirements.asset,
    requirements.payTo,
    requirements.amount,
    requirements.maxTimeoutSeconds,
  ]);

/**
 * Enforces the same offline rules for verify and settle.
 *
 * @param payload - Incoming signed payment.
 * @param requirements - Facilitator's selected terms.
 * @returns Verified transaction or the first wire rejection.
 */
export function validateOffline(
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): OfflineValidation {
  if (payload.x402Version !== 2) return { reason: "invalid_x402_version" };
  if (requirements.scheme !== "exact") return { reason: "invalid_scheme" };
  const { network } = requirements;
  if (!isAttoNetwork(network)) return { reason: "invalid_network" };

  const transaction = payload.payload?.transaction;
  if (
    isRecord(transaction) &&
    isRecord(transaction.block) &&
    typeof transaction.block.network === "string" &&
    transaction.block.network !== ATTO_NETWORKS[network].native
  ) {
    return { reason: "invalid_network" };
  }

  let amount: bigint;
  let paymentTerms: string;
  try {
    amount = validateRequirements(requirements);
    validateRequirements(payload.accepted);
    paymentTerms = terms(requirements);
    if (terms(payload.accepted) !== paymentTerms) return { reason: "invalid_payment_requirements" };
  } catch {
    return { reason: "invalid_payment_requirements" };
  }

  let payment: DecodedAttoPayment;
  try {
    payment = decodeTransaction(transaction, network);
  } catch {
    return { reason: "invalid_payload" };
  }
  const { block } = payment.transaction;
  const payer = block.address;
  if (block.receiverAddress !== requirements.payTo) {
    return { payer, reason: "invalid_exact_atto_recipient_mismatch" };
  }
  if (payment.amount !== amount) return { payer, reason: "invalid_exact_atto_amount_mismatch" };
  if (!verifySignature(payment)) return { payer, reason: "invalid_exact_atto_signature" };
  if (
    !verifyWork({ network, timestamp: payment.timestamp, previous: block.previous }, payment.work)
  ) {
    return { payer, reason: "invalid_exact_atto_pow" };
  }
  return { payment, network, payer, terms: paymentTerms };
}
