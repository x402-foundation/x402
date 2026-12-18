import { Args, CLTypeUInt8, CLValue, Key } from "casper-js-sdk";
import {
  ErrFacilitatorMismatch,
  ErrInsufficientFunds,
  ErrInvalidPayload,
  ErrInvalidTransactionState,
  ErrPermit2AllowanceRequired,
  ErrPermit2DeadlineExpired,
  ErrPermit2InvalidNonce,
  ErrPermit2InvalidSignature,
  ErrPermit2NotYetValid,
  ErrPermit2Paused,
  ErrSelfPayment,
  ErrSettlementExceedsAmount,
} from "./errors";
import type { Verified } from "./types";

/**
 * Builds the runtime args of x402UptoPermit2Proxy.settle, in the order and CL
 * types of the proxy's entry point. Tag 00 is Key::Account, tag 01 is Key::Hash.
 *
 * @param v - Verified payment.
 * @param settlementAmount - Amount to settle.
 * @returns Runtime args.
 */
export function buildSettleArgs(v: Verified, settlementAmount: bigint): Args {
  const key = (address: Uint8Array) => CLValue.newCLKey(Key.fromBytes(address).result);
  // Object insertion order is preserved for non-integer keys, which fixes the arg order.
  return Args.fromMap({
    token: key(v.token),
    amount: CLValue.newCLUInt256(v.permittedAmount),
    nonce: CLValue.newCLUInt256(v.nonce),
    deadline: CLValue.newCLUint64(v.deadline),
    owner: key(v.from),
    public_key: CLValue.newCLPublicKey(v.publicKey),
    signature: CLValue.newCLList(
      CLTypeUInt8,
      Array.from(v.signature).map(byte => CLValue.newCLUint8(byte)),
    ),
    settlement_amount: CLValue.newCLUInt256(settlementAmount),
    to: key(v.to),
    facilitator: key(v.facilitator),
    valid_after: CLValue.newCLUint64(v.validAfter),
  });
}

// Matches casper-types' Display of ApiError::User.
const USER_ERROR_PATTERN = /User error: (\d+)\b/;

// Proxy (4023x), Permit2 (4050x, 21001 paused) and CEP-18 (6000x) user errors,
// per spec §On-Chain Reverts.
const REVERT_REASONS: Record<string, string> = {
  "40230": ErrInvalidPayload,
  "40231": ErrSettlementExceedsAmount,
  "40232": ErrFacilitatorMismatch,
  "40233": ErrPermit2NotYetValid,
  "40500": ErrPermit2DeadlineExpired,
  "40501": ErrPermit2InvalidSignature,
  "40502": ErrPermit2InvalidSignature,
  "40503": ErrPermit2InvalidNonce,
  "40507": ErrSettlementExceedsAmount,
  "21001": ErrPermit2Paused,
  "60001": ErrInsufficientFunds,
  "60002": ErrPermit2AllowanceRequired,
  "60003": ErrSelfPayment,
};

/**
 * Returns the reason for a user error listed in spec §On-Chain Reverts.
 *
 * @param errorMessage - Execution error message.
 * @returns Reason, or undefined for any other failure.
 */
export function revertReason(errorMessage: string): string | undefined {
  const match = USER_ERROR_PATTERN.exec(errorMessage);
  if (!match) return undefined;
  return Object.hasOwn(REVERT_REASONS, match[1]) ? REVERT_REASONS[match[1]] : undefined;
}

/**
 * Maps an executed transaction's error message to an error reason; anything
 * other than a listed user error is invalid_transaction_state.
 *
 * @param errorMessage - Execution error message.
 * @returns Error reason.
 */
export function mapRevert(errorMessage: string): string {
  return revertReason(errorMessage) ?? ErrInvalidTransactionState;
}
