import { CLEARING_MAX_U64 } from "./constants";
import { decodeEntryReceipt, payRequestDigest } from "./encoding";
import { recoverOperatorAck } from "./signature";
import { creditsRoot, verifyOpening } from "./tree";
import {
  type ClearingAck,
  type ClearingDeployment,
  type ClearingPayRequest,
  type ClearingPayResponse,
  type ClearingReceipt,
  type ClearingState,
  isRecord,
  parseBytes32,
  parseReceipt,
} from "./types";

/**
 * Computes the fallback next-epoch state signed by `req.nextSignature`.
 *
 * @param req - Signed payment request
 * @returns Fallback next-epoch state
 */
export function nextStateForRequest(req: ClearingPayRequest): ClearingState {
  const epoch = BigInt(req.payerState.epoch);
  if (epoch >= CLEARING_MAX_U64) {
    throw new Error("clearing: payerState epoch overflows u64");
  }
  return {
    epoch: (epoch + 1n).toString(),
    account: req.payerState.account,
    payments: creditsRoot(req.credits),
    previous: req.latest,
  };
}

/**
 * Checks whether two `ClearingState` values are field-for-field equal.
 *
 * @param a - First state
 * @param b - Second state
 * @returns True when all four state fields match
 */
export function statesEqual(a: ClearingState, b: ClearingState): boolean {
  return (
    a.epoch === b.epoch &&
    a.account.toLowerCase() === b.account.toLowerCase() &&
    a.payments.toLowerCase() === b.payments.toLowerCase() &&
    a.previous.toLowerCase() === b.previous.toLowerCase()
  );
}

/**
 * Extracts the `ClearingState` fields from an operator `ClearingAck`.
 *
 * @param ack - Operator acknowledgement
 * @returns State committed by `ack`
 */
export function ackState(ack: ClearingAck): ClearingState {
  return {
    epoch: ack.epoch,
    account: ack.account,
    payments: ack.payments,
    previous: ack.previous,
  };
}

/**
 * Validates that `state` matches one of `req`'s two signed states, checks the payer and operator
 * signatures, verifies the JSON receipt matches the decoded `entryReceipt`, checks `cumulative >= amount`,
 * and verifies the Merkle opening under `state.payments`.
 *
 * @param deployment - Pinned clearing deployment
 * @param req - Signed payment request
 * @param state - Countersigned state to check against
 * @param payerSignature - Payer signature carried by the ack or entry receipt
 * @param operatorSignature - Operator acknowledgement signature
 * @param receipt - JSON recipient receipt
 * @param payTo - Expected recipient address
 * @param amount - Expected minimum cumulative payment amount
 * @param decodedEntry - Pre-decoded binary `entryReceipt`
 * @returns Verified countersigned `ClearingState`
 */
async function verifyReceiptAgainstState(
  deployment: ClearingDeployment,
  req: ClearingPayRequest,
  state: ClearingState,
  payerSignature: `0x${string}`,
  operatorSignature: `0x${string}`,
  receipt: ClearingReceipt,
  payTo: `0x${string}`,
  amount: bigint,
  decodedEntry: ReturnType<typeof decodeEntryReceipt>,
): Promise<ClearingState> {
  let wantSig: `0x${string}`;
  if (statesEqual(state, req.payerState)) {
    wantSig = req.signature;
  } else if (statesEqual(state, nextStateForRequest(req))) {
    wantSig = req.nextSignature;
  } else {
    throw new Error("clearing: invalid receipt: state is neither of the request's states");
  }

  if (payerSignature.toLowerCase() !== wantSig.toLowerCase()) {
    throw new Error("clearing: invalid receipt: payer signature differs from the request's");
  }

  let recoveredOperator: `0x${string}`;
  try {
    recoveredOperator = await recoverOperatorAck(deployment, state, operatorSignature);
  } catch {
    throw new Error("clearing: invalid receipt: operator signature");
  }
  if (recoveredOperator.toLowerCase() !== deployment.operator.toLowerCase()) {
    throw new Error("clearing: invalid receipt: operator signature");
  }

  if (
    !statesEqual(decodedEntry.state, state) ||
    decodedEntry.signature.toLowerCase() !== payerSignature.toLowerCase() ||
    decodedEntry.acknowledgement.toLowerCase() !== operatorSignature.toLowerCase()
  ) {
    throw new Error("clearing: invalid receipt: entry receipt state differs from the ack");
  }

  const o = decodedEntry.opening;
  const p = receipt.opening;
  const siblingsMatch =
    o.siblings.length === p.siblings.length &&
    o.siblings.every((s, idx) => s.toLowerCase() === p.siblings[idx].toLowerCase());

  if (
    decodedEntry.entry.recipient.toLowerCase() !== payTo.toLowerCase() ||
    decodedEntry.entry.cumulative !== receipt.cumulative ||
    o.position !== p.position ||
    o.leafCount !== p.leafCount ||
    !siblingsMatch
  ) {
    throw new Error("clearing: invalid receipt: receipt fields differ from the entry receipt");
  }

  if (BigInt(receipt.cumulative) < amount) {
    throw new Error("clearing: invalid receipt: entry does not cover the amount");
  }

  verifyOpening(decodedEntry.entry, decodedEntry.opening, state.payments);
  return state;
}

/**
 * Verifies an operator response against `req`, `deployment`, `payTo`, and `amount`.
 * Returns `payTo`'s verified receipt on success, or throws on any mismatch.
 *
 * @param deployment - Pinned clearing deployment
 * @param req - Signed payment request
 * @param resp - Operator pay response (or reconstructed settlement extra)
 * @param payTo - Expected recipient address
 * @param amount - Expected minimum cumulative payment amount
 * @returns Verified recipient `ClearingReceipt`
 */
export async function verifyReceipt(
  deployment: ClearingDeployment,
  req: ClearingPayRequest,
  resp: ClearingPayResponse,
  payTo: `0x${string}`,
  amount: bigint,
): Promise<ClearingReceipt> {
  if (resp.requestDigest.toLowerCase() !== payRequestDigest(req).toLowerCase()) {
    throw new Error("clearing: invalid receipt: requestDigest is not the request's digest");
  }

  const matching = resp.receipts.filter(r => r.recipient.toLowerCase() === payTo.toLowerCase());
  if (matching.length !== 1) {
    throw new Error("clearing: invalid receipt: no single receipt for payTo");
  }
  const receipt = matching[0];
  const decoded = decodeEntryReceipt(receipt.entryReceipt);
  await verifyReceiptAgainstState(
    deployment,
    req,
    ackState(resp.ack),
    resp.ack.payerSignature,
    resp.ack.operatorSignature,
    receipt,
    payTo,
    amount,
    decoded,
  );
  return receipt;
}

/**
 * Verifies a single settlement `ClearingReceipt` directly against `req`, `requestDigest`,
 * `deployment`, `payTo`, and `amount`, returning the verified countersigned `ClearingState`.
 *
 * @param deployment - Pinned clearing deployment
 * @param req - Signed payment request
 * @param requestDigest - Declared 32-byte request digest
 * @param receipt - Recipient receipt carried in `SettleResponse.extra`
 * @param payTo - Expected recipient address
 * @param amount - Expected minimum cumulative payment amount
 * @returns Verified countersigned `ClearingState`
 */
export async function verifyEntryReceipt(
  deployment: ClearingDeployment,
  req: ClearingPayRequest,
  requestDigest: `0x${string}`,
  receipt: ClearingReceipt,
  payTo: `0x${string}`,
  amount: bigint,
): Promise<ClearingState> {
  if (requestDigest.toLowerCase() !== payRequestDigest(req).toLowerCase()) {
    throw new Error("clearing: invalid receipt: requestDigest is not the request's digest");
  }
  if (receipt.recipient.toLowerCase() !== payTo.toLowerCase()) {
    throw new Error("clearing: invalid receipt: no single receipt for payTo");
  }

  const decoded = decodeEntryReceipt(receipt.entryReceipt);
  return verifyReceiptAgainstState(
    deployment,
    req,
    decoded.state,
    decoded.signature,
    decoded.acknowledgement,
    receipt,
    payTo,
    amount,
    decoded,
  );
}

/**
 * Verifies the operator receipt carried in a successful `SettleResponse.extra` against
 * `transaction` (the canonical `requestDigest`). If `extra.requestDigest` is also present,
 * verifies it matches `transaction`. Returns the verified countersigned state.
 *
 * @param deployment - Pinned clearing deployment
 * @param req - Signed payment request
 * @param payTo - Expected recipient address
 * @param amount - Expected minimum cumulative payment amount
 * @param transaction - `SettleResponse.transaction` carrying the 32-byte `requestDigest`
 * @param extra - `SettleResponse.extra` object
 * @returns Verified countersigned `ClearingState`
 */
export async function verifySettlementExtra(
  deployment: ClearingDeployment,
  req: ClearingPayRequest,
  payTo: `0x${string}`,
  amount: bigint,
  transaction: string | undefined,
  extra: Record<string, unknown> | undefined,
): Promise<ClearingState> {
  if (!isRecord(extra)) {
    throw new Error("clearing: invalid receipt: extra has no receipt");
  }
  let receipt: ClearingReceipt;
  let requestDigest: `0x${string}`;
  try {
    receipt = parseReceipt(extra.receipt);
    requestDigest = parseBytes32(transaction);
    if (
      extra.requestDigest !== undefined &&
      parseBytes32(extra.requestDigest).toLowerCase() !== requestDigest.toLowerCase()
    ) {
      throw new Error("extra.requestDigest does not match transaction");
    }
  } catch {
    throw new Error("clearing: invalid receipt: extra has no receipt");
  }

  return verifyEntryReceipt(deployment, req, requestDigest, receipt, payTo, amount);
}
