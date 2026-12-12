import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { NETWORKS } from "./constants";
import type { Authorization, ExactTronPayload, PermitAuthorization, TransferMethod } from "./types";
import { normalizeAddress, normalizeSignature, stableJSON, uint256 } from "./utils";

/**
 * Reject non-record wire values.
 *
 * @param value - Untrusted JSON.
 * @returns Validated record.
 */
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("invalid_payload");
  return value as Record<string, unknown>;
}
/**
 * Validate trusted requirements before signing or consulting the chain.
 *
 * @param value - Server-selected terms.
 * @returns Selected transfer method.
 */
export function validateRequirements(value: PaymentRequirements): TransferMethod {
  try {
    record(value);
    if (value.scheme !== "exact") throw new Error("invalid_exact_tron_scheme");
    if (!Object.hasOwn(NETWORKS, value.network))
      throw new Error("invalid_exact_tron_network_mismatch");
    normalizeAddress(value.asset, true);
    normalizeAddress(value.payTo, true);
    uint256(value.amount);
    if (!Number.isSafeInteger(value.maxTimeoutSeconds) || value.maxTimeoutSeconds <= 0)
      throw new Error("invalid_payment_requirements");
    const extra = record(value.extra ?? {});
    const method = extra.assetTransferMethod === undefined ? "tip3009" : extra.assetTransferMethod;
    if (method !== "tip3009" && method !== "permit2")
      throw new Error("invalid_exact_tron_asset_transfer_method");
    if (extra.paymentFlow !== undefined && extra.paymentFlow !== "authorization")
      throw new Error("invalid_payment_requirements");
    if (
      method === "tip3009" &&
      (!(typeof extra.name === "string" && extra.name) ||
        !(typeof extra.version === "string" && extra.version))
    )
      throw new Error("missing_tip712_domain");
    return method;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    throw new Error(reason === "invalid_payload" ? "invalid_payment_requirements" : reason);
  }
}
/**
 * Validate accepted terms and both authorization formats without modifying them.
 *
 * @param payment - Untrusted client payload.
 * @param requirements - Trusted server terms.
 * @returns Validated wire authorization.
 */
export function validatePayment(
  payment: PaymentPayload,
  requirements: PaymentRequirements,
): ExactTronPayload {
  const method = validateRequirements(requirements);
  record(payment);
  if (payment.x402Version !== 2) throw new Error("invalid_x402_version");
  const accepted = record(payment.accepted);
  if (accepted.scheme !== "exact") throw new Error("invalid_exact_tron_scheme");
  if (accepted.network !== requirements.network)
    throw new Error("invalid_exact_tron_network_mismatch");
  if (normalizeAddress(accepted.asset, true) !== normalizeAddress(requirements.asset, true))
    throw new Error("invalid_exact_tron_payload_asset_mismatch");
  if (normalizeAddress(accepted.payTo, true) !== normalizeAddress(requirements.payTo, true))
    throw new Error("invalid_exact_tron_payload_recipient_mismatch");
  const acceptedExtra = record(accepted.extra ?? {});
  if (
    acceptedExtra.assetTransferMethod !== undefined &&
    acceptedExtra.assetTransferMethod !== "tip3009" &&
    acceptedExtra.assetTransferMethod !== "permit2"
  )
    throw new Error("invalid_exact_tron_asset_transfer_method");
  if (
    accepted.amount !== requirements.amount ||
    accepted.maxTimeoutSeconds !== requirements.maxTimeoutSeconds ||
    stableJSON(accepted.extra ?? {}) !== stableJSON(requirements.extra ?? {})
  )
    throw new Error("invalid_payment_requirements");
  const payload = record(payment.payload);
  const signature = normalizeSignature(payload.signature, false);
  if ("authorization" in payload === "permit2Authorization" in payload)
    throw new Error("invalid_payload");
  if ((method === "permit2") !== "permit2Authorization" in payload)
    throw new Error("invalid_exact_tron_asset_transfer_method");
  const auth = record(method === "permit2" ? payload.permit2Authorization : payload.authorization);
  // Signed fields must already be 20-byte hex. Base58 belongs only at public boundaries.
  const signedAddress = (value: unknown) => {
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value))
      throw new Error("invalid_payload");
    return normalizeAddress(value);
  };
  signedAddress(auth.from);
  if (method === "tip3009") {
    signedAddress(auth.to);
    uint256(auth.value);
    uint256(auth.validAfter);
    uint256(auth.validBefore);
    if (typeof auth.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(auth.nonce))
      throw new Error("invalid_payload");
    if (normalizeAddress(auth.to) !== normalizeAddress(requirements.payTo))
      throw new Error("invalid_exact_tron_payload_recipient_mismatch");
    if (uint256(auth.value) !== uint256(requirements.amount))
      throw new Error("invalid_exact_tron_payload_authorization_value_mismatch");
    return { signature, authorization: auth as unknown as Authorization };
  }
  const permitted = record(auth.permitted);
  const witness = record(auth.witness);
  signedAddress(permitted.token);
  signedAddress(auth.spender);
  signedAddress(witness.to);
  uint256(permitted.amount);
  uint256(auth.nonce, true);
  uint256(auth.deadline);
  uint256(witness.validAfter);
  if (normalizeAddress(permitted.token) !== normalizeAddress(requirements.asset))
    throw new Error("permit2_token_mismatch");
  if (uint256(permitted.amount) !== uint256(requirements.amount))
    throw new Error("permit2_amount_mismatch");
  if (normalizeAddress(auth.spender) !== normalizeAddress(NETWORKS[requirements.network].proxy))
    throw new Error("invalid_permit2_spender");
  if (normalizeAddress(witness.to) !== normalizeAddress(requirements.payTo))
    throw new Error("invalid_exact_tron_payload_recipient_mismatch");
  return { signature, permit2Authorization: auth as unknown as PermitAuthorization };
}

const verificationReasons = new Set([
  "invalid_exact_tron_scheme",
  "invalid_exact_tron_network_mismatch",
  "invalid_exact_tron_asset_transfer_method",
  "invalid_exact_tron_unsupported_asset_transfer_method",
  "invalid_payload",
  "invalid_payment_requirements",
  "missing_tip712_domain",
  "invalid_exact_tron_payload_signature",
  "invalid_exact_tron_payload_recipient_mismatch",
  "invalid_exact_tron_payload_authorization_value_mismatch",
  "permit2_amount_mismatch",
  "invalid_exact_tron_payload_asset_mismatch",
  "permit2_token_mismatch",
  "invalid_permit2_spender",
  "invalid_exact_tron_payload_authorization_valid_before",
  "permit2_deadline_expired",
  "invalid_exact_tron_payload_authorization_valid_after",
  "permit2_not_yet_valid",
  "authorization_window_insufficient",
  "invalid_transaction_state",
  "insufficient_funds",
  "permit2_allowance_required",
  "chain_read_failed",
  "chain_time_unavailable",
  "simulation_reverted",
  "facilitator_unavailable",
  "invalid_x402_version",
  "unexpected_verify_error",
  "unexpected_settle_error",
]);

/** Keep implementation exceptions outside the protocol's stable reason vocabulary.
 *
 * @param error - Validation or adapter exception.
 * @param fallback - Stage-specific reason for an unclassified failure.
 * @returns A defined protocol reason, without exception details.
 */
export function verificationReason(
  error: unknown,
  fallback: "unexpected_verify_error" | "unexpected_settle_error" = "unexpected_verify_error",
): string {
  return error instanceof Error && verificationReasons.has(error.message)
    ? error.message
    : fallback;
}
