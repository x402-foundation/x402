import type { Network, PaymentRequirements } from "@x402/core/types";
import {
  CLEARING_DOMAIN_NAME,
  CLEARING_DOMAIN_TYPE_FIELDS,
  CLEARING_DOMAIN_VERSION,
  CLEARING_EMPTY_ROOT,
  CLEARING_MAX_EPOCH_RECIPIENTS,
  CLEARING_MAX_U64,
  CLEARING_SCHEME,
  CLEARING_STATE_PRIMARY_TYPE,
  CLEARING_STATE_TYPES,
} from "../constants";
import { verifySettlementExtra as verifyReceiptExtra } from "../receipt";
import { deploymentChainId, recoverStateSigner } from "../signature";
import { creditsRoot, paymentsRoot } from "../tree";
import {
  type ClearingCredit,
  type ClearingDeployment,
  type ClearingEntry,
  type ClearingPayRequest,
  type ClearingState,
  type PrepareResponse,
  type PrepareTypedData,
  type PreviousState,
  type ResolvedClearingDeployment,
  compareAddress,
  isRecord,
  isZeroAddress,
  parseStrictAddress,
  parseU64String,
} from "../types";

/** Last countersigned state held in memory for one deployment. */
export interface CountersignedState {
  state: ClearingState;
  signature: `0x${string}`;
  entries: ClearingEntry[];
}

/** Validated payment target and amount extracted from a `PaymentRequirements` object. */
export interface ParsedClearingPayment {
  payTo: `0x${string}`;
  amount: bigint;
}

/**
 * Checks whether `prev` from a prepare response matches a locally held `CountersignedState`.
 *
 * @param c - Locally held countersigned state
 * @param prev - Operator-reported previous state
 * @returns True when payments root, signature, and entries are identical
 */
export function countersignedMatchesPrevious(c: CountersignedState, prev: PreviousState): boolean {
  if (
    prev.payments === null ||
    prev.payerSignature === null ||
    prev.payments.toLowerCase() !== c.state.payments.toLowerCase() ||
    prev.payerSignature.toLowerCase() !== c.signature.toLowerCase() ||
    prev.entries.length !== c.entries.length
  ) {
    return false;
  }
  return prev.entries.every(
    (entry, idx) =>
      entry.recipient.toLowerCase() === c.entries[idx].recipient.toLowerCase() &&
      entry.cumulative === c.entries[idx].cumulative,
  );
}

/**
 * Validates `PaymentRequirements` against the client's pinned deployments.
 *
 * @param requirements - Server-advertised payment requirements
 * @param deployments - Map of pinned deployments keyed by network
 * @param payer - Checksummed client payer address
 * @returns Matching deployment and parsed payment target/amount
 */
export function parseRequirements(
  requirements: PaymentRequirements,
  deployments: ReadonlyMap<Network, ResolvedClearingDeployment>,
  payer: `0x${string}`,
): { deployment: ResolvedClearingDeployment; payment: ParsedClearingPayment } {
  if (requirements.scheme !== CLEARING_SCHEME) {
    throw new Error("clearing client: requirement is not the clearing scheme");
  }
  const deployment = deployments.get(requirements.network);
  if (!deployment) {
    throw new Error("clearing client: network is not a pinned deployment's");
  }
  let asset: `0x${string}`;
  try {
    asset = parseStrictAddress(requirements.asset);
  } catch {
    throw new Error("clearing client: asset is not the deployment's USDC");
  }
  if (asset.toLowerCase() !== deployment.asset.toLowerCase()) {
    throw new Error("clearing client: asset is not the deployment's USDC");
  }

  const extra = requirements.extra;
  if (!isRecord(extra)) {
    throw new Error("clearing client: extra differs from the pinned deployment");
  }

  let operator: `0x${string}`;
  let feeAccount: `0x${string}`;
  try {
    operator = parseStrictAddress(extra.operator);
    feeAccount = parseStrictAddress(extra.feeAccount);
  } catch {
    throw new Error("clearing client: extra differs from the pinned deployment");
  }

  if (operator.toLowerCase() !== deployment.operator.toLowerCase()) {
    throw new Error("clearing client: extra.operator differs from the pinned deployment");
  }
  if (feeAccount.toLowerCase() !== deployment.feeAccount.toLowerCase()) {
    throw new Error("clearing client: extra.feeAccount differs from the pinned deployment");
  }
  if (extra.paymentFlow !== "upfront") {
    throw new Error("clearing client: extra.paymentFlow must be upfront");
  }
  if (extra.assetTransferMethod !== undefined) {
    throw new Error("clearing client: extra.assetTransferMethod must not be set");
  }

  let payTo: `0x${string}`;
  try {
    payTo = parseStrictAddress(requirements.payTo);
  } catch {
    throw new Error("clearing client: payTo is not an account the payer can pay");
  }
  if (
    isZeroAddress(payTo) ||
    payTo.toLowerCase() === payer.toLowerCase() ||
    payTo.toLowerCase() === deployment.feeAccount.toLowerCase()
  ) {
    throw new Error("clearing client: payTo is not an account the payer can pay");
  }

  let amount: bigint;
  try {
    amount = parseU64String(requirements.amount);
  } catch {
    throw new Error("clearing client: amount is not a positive whole number of base units");
  }
  if (amount === 0n) {
    throw new Error("clearing client: amount is not a positive whole number of base units");
  }

  return { deployment, payment: { payTo, amount } };
}

/**
 * Verifies that `td` declares the exact clearing `State` EIP-712 schema and pinned domain.
 *
 * @param td - Typed data returned by prepare
 * @param deployment - Pinned clearing deployment
 * @returns True when domain and type definitions match exactly
 */
function isStateTypedData(td: PrepareTypedData, deployment: ClearingDeployment): boolean {
  const chainId = deploymentChainId(deployment.network);
  if (
    td.primaryType !== CLEARING_STATE_PRIMARY_TYPE ||
    td.domain.name !== CLEARING_DOMAIN_NAME ||
    td.domain.version !== CLEARING_DOMAIN_VERSION ||
    BigInt(td.domain.chainId) !== chainId ||
    td.domain.verifyingContract.toLowerCase() !== deployment.settlement.toLowerCase() ||
    td.domain.salt.toLowerCase() !== deployment.salt.toLowerCase()
  ) {
    return false;
  }

  const typeNames = Object.keys(td.types);
  if (typeNames.length !== 2) {
    return false;
  }

  const expectedTypes: Record<string, readonly { readonly name: string; readonly type: string }[]> =
    {
      EIP712Domain: CLEARING_DOMAIN_TYPE_FIELDS,
      State: CLEARING_STATE_TYPES.State,
    };

  for (const [name, expectedFields] of Object.entries(expectedTypes)) {
    const got = td.types[name];
    if (!got || got.length !== expectedFields.length) {
      return false;
    }
    for (let i = 0; i < expectedFields.length; i++) {
      if (got[i].name !== expectedFields[i].name || got[i].type !== expectedFields[i].type) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Applies sorted `credits` onto sorted `entries`, returning the new sorted map or null on invalid order/overflow.
 *
 * @param entries - Previous sorted cumulative entries
 * @param credits - New credits to add
 * @returns Updated sorted entries, or null if input order or u64 bounds fail
 */
function advanceEntries(
  entries: readonly ClearingEntry[],
  credits: readonly ClearingCredit[],
): ClearingEntry[] | null {
  for (let i = 1; i < entries.length; i++) {
    if (compareAddress(entries[i - 1].recipient, entries[i].recipient) >= 0) {
      return null;
    }
  }
  const out = entries.map(e => ({ recipient: e.recipient, cumulative: BigInt(e.cumulative) }));
  for (const credit of credits) {
    const add = BigInt(credit.amount);
    let inserted = false;
    for (let i = 0; i < out.length; i++) {
      const cmp = compareAddress(out[i].recipient, credit.recipient);
      if (cmp === 0) {
        if (out[i].cumulative > CLEARING_MAX_U64 - add) {
          return null;
        }
        out[i].cumulative += add;
        inserted = true;
        break;
      }
      if (cmp > 0) {
        out.splice(i, 0, { recipient: credit.recipient, cumulative: add });
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      out.push({ recipient: credit.recipient, cumulative: add });
    }
  }
  return out.map(e => ({ recipient: e.recipient, cumulative: e.cumulative.toString() }));
}

/**
 * Sums all cumulative entries in a map, returning null on u64 overflow.
 *
 * @param entries - Payment map entries
 * @returns Sum as `bigint`, or null on overflow
 */
function sumDebit(entries: readonly ClearingEntry[]): bigint | null {
  let total = 0n;
  for (const entry of entries) {
    const val = BigInt(entry.cumulative);
    if (total > CLEARING_MAX_U64 - val) {
      return null;
    }
    total += val;
  }
  return total;
}

/**
 * Verifies the operator's `previous` state against local memory or the payer's own signature,
 * including adjacent-epoch (`E -> E + 1`) parent root continuity when `expectedPreviousRoot` is known.
 *
 * @param deployment - Pinned clearing deployment
 * @param msg - Prepared current-epoch state
 * @param prev - Operator-reported previous state
 * @param last - Locally held latest countersigned state, or null
 * @param expectedPreviousRoot - Expected `msg.previous` root from epoch `E` when transitioning to `E + 1`, or null
 * @returns Nothing; throws on epoch regression, parent-root mismatch, or forged previous state
 */
async function checkPrevious(
  deployment: ClearingDeployment,
  msg: ClearingState,
  prev: PreviousState,
  last: CountersignedState | null,
  expectedPreviousRoot: `0x${string}` | null,
): Promise<void> {
  const msgEpoch = BigInt(msg.epoch);
  if (last !== null) {
    const lastEpoch = BigInt(last.state.epoch);
    if (msgEpoch < lastEpoch) {
      throw new Error("clearing client: prepared epoch is before the last countersigned one");
    }
    if (msgEpoch === lastEpoch) {
      if (msg.previous.toLowerCase() !== last.state.previous.toLowerCase()) {
        throw new Error("clearing client: previous state is not the last countersigned one");
      }
      if (countersignedMatchesPrevious(last, prev)) {
        return;
      }
      // Allow another device with the same key to advance state monotonically in the same epoch,
      // provided every recipient in last.entries stays present with non-decreasing cumulative and
      // the payer's own EIP-712 signature verifies below.
      if (prev.entries.length === 0) {
        throw new Error("clearing client: previous state is not the last countersigned one");
      }
      const prevMap = new Map(
        prev.entries.map(e => [e.recipient.toLowerCase(), BigInt(e.cumulative)]),
      );
      for (const entry of last.entries) {
        const nextCum = prevMap.get(entry.recipient.toLowerCase());
        if (nextCum === undefined || nextCum < BigInt(entry.cumulative)) {
          throw new Error("clearing client: previous state is not the last countersigned one");
        }
      }
    }
  }

  if (
    expectedPreviousRoot !== null &&
    msg.previous.toLowerCase() !== expectedPreviousRoot.toLowerCase()
  ) {
    throw new Error("clearing client: prepared previous epoch root does not match last state");
  }

  if (
    prev.payments === null &&
    prev.payerSignature === null &&
    prev.entries.length === 0 &&
    BigInt(prev.cumulativeDebit) === 0n
  ) {
    return;
  }

  const totalDebit = sumDebit(prev.entries);
  if (
    prev.payments === null ||
    prev.payerSignature === null ||
    paymentsRoot(prev.entries).toLowerCase() !== prev.payments.toLowerCase() ||
    totalDebit === null ||
    totalDebit !== BigInt(prev.cumulativeDebit)
  ) {
    throw new Error("clearing client: previous state is not the last countersigned one");
  }

  const signedPrev: ClearingState = {
    epoch: msg.epoch,
    account: msg.account,
    payments: prev.payments,
    previous: msg.previous,
  };
  let signer: `0x${string}`;
  try {
    signer = await recoverStateSigner(deployment, signedPrev, prev.payerSignature);
  } catch {
    throw new Error("clearing client: previous state is not the last countersigned one");
  }
  if (signer.toLowerCase() !== msg.account.toLowerCase()) {
    throw new Error("clearing client: previous state is not the last countersigned one");
  }
}

/**
 * Validates the EIP-712 schema, pinned deployment domain, payer identity, and epoch monotonicity
 * of a `prepare` response before computing candidate unresolved-payment reconciliation.
 *
 * @param prepare - Operator prepare response
 * @param deployment - Pinned clearing deployment
 * @param payer - Expected payer address
 * @param last - Last verified countersigned state for this account, if any
 */
export function checkPrepareEnvelope(
  prepare: PrepareResponse,
  deployment: ClearingDeployment,
  payer: `0x${string}`,
  last: CountersignedState | null,
): void {
  if (
    !isStateTypedData(prepare.typedData, deployment) ||
    !isStateTypedData(prepare.next.typedData, deployment)
  ) {
    throw new Error("clearing client: prepared typed data is not the deployment's State");
  }

  const msg = prepare.typedData.message;
  const nextMsg = prepare.next.typedData.message;
  if (
    msg.account.toLowerCase() !== payer.toLowerCase() ||
    nextMsg.account.toLowerCase() !== payer.toLowerCase()
  ) {
    throw new Error("clearing client: prepared state is another payer's");
  }

  if (last !== null && BigInt(msg.epoch) < BigInt(last.state.epoch)) {
    throw new Error("clearing client: prepared epoch regressed below last countersigned epoch");
  }
}

/**
 * Verifies every field of an operator `prepare` response before the client signs either state.
 * Returns the validated total spend (`amount + fee`).
 *
 * @param prepare - Operator prepare response
 * @param deployment - Pinned clearing deployment
 * @param payer - Expected payer address
 * @param payment - Validated payment target and amount
 * @param effectiveCap - Optional cap on `amount + fee` from core spend controls
 * @param last - Last verified countersigned state for this account, if any
 * @param expectedPreviousRoot - Expected parent root when transitioning `E -> E + 1`, or null
 * @returns Validated total spend (`amount + fee`)
 */
export async function checkPrepare(
  prepare: PrepareResponse,
  deployment: ClearingDeployment,
  payer: `0x${string}`,
  payment: ParsedClearingPayment,
  effectiveCap: bigint | undefined,
  last: CountersignedState | null,
  expectedPreviousRoot: `0x${string}` | null = null,
): Promise<bigint> {
  checkPrepareEnvelope(prepare, deployment, payer, last);

  const msg = prepare.typedData.message;
  const nextMsg = prepare.next.typedData.message;
  await checkPrevious(deployment, msg, prepare.previous, last, expectedPreviousRoot);

  const expectedCredits: ClearingCredit[] = [
    { recipient: payment.payTo, amount: payment.amount.toString() },
  ];
  let fee = 0n;
  if (prepare.fee !== null) {
    if (prepare.fee.account.toLowerCase() !== deployment.feeAccount.toLowerCase()) {
      throw new Error("clearing client: fee is not a credit to the deployment's fee account");
    }
    fee = BigInt(prepare.fee.amount);
  }
  if (fee > 0n) {
    expectedCredits.push({ recipient: deployment.feeAccount, amount: fee.toString() });
    expectedCredits.sort((a, b) => compareAddress(a.recipient, b.recipient));
  }

  const creditsMatch =
    prepare.credits.length === expectedCredits.length &&
    prepare.credits.every(
      (c, idx) =>
        c.recipient.toLowerCase() === expectedCredits[idx].recipient.toLowerCase() &&
        c.amount === expectedCredits[idx].amount,
    );
  if (!creditsMatch) {
    throw new Error("clearing client: prepared credits are not payTo's and the fee");
  }

  if (
    fee > CLEARING_MAX_U64 - payment.amount ||
    (effectiveCap !== undefined && payment.amount + fee > effectiveCap)
  ) {
    throw new Error("clearing client: amount and fee exceed maxAmountPerPayment");
  }
  const totalSpend = payment.amount + fee;
  if (BigInt(prepare.spendable) < totalSpend) {
    throw new Error("clearing client: spendable balance does not cover amount and fee");
  }

  const expectedEntries = advanceEntries(prepare.previous.entries, expectedCredits);
  const entriesMatch =
    expectedEntries !== null &&
    prepare.entries.length === expectedEntries.length &&
    prepare.entries.every(
      (e, idx) =>
        e.recipient.toLowerCase() === expectedEntries[idx].recipient.toLowerCase() &&
        e.cumulative === expectedEntries[idx].cumulative,
    );
  if (!entriesMatch) {
    throw new Error("clearing client: prepared entries are not the previous ones plus the credits");
  }
  assertEpochEntryLimits(prepare.entries);

  if (paymentsRoot(prepare.entries).toLowerCase() !== msg.payments.toLowerCase()) {
    throw new Error("clearing client: prepared payments root is not the entries' root");
  }

  const latest = prepare.previous.payments ?? CLEARING_EMPTY_ROOT;
  const msgEpoch = BigInt(msg.epoch);
  const expectedNextPayments = creditsRoot(expectedCredits);
  if (
    msgEpoch === CLEARING_MAX_U64 ||
    BigInt(nextMsg.epoch) !== msgEpoch + 1n ||
    nextMsg.account.toLowerCase() !== payer.toLowerCase() ||
    nextMsg.payments.toLowerCase() !== expectedNextPayments.toLowerCase() ||
    nextMsg.previous.toLowerCase() !== latest.toLowerCase()
  ) {
    throw new Error(
      "clearing client: prepared next state does not pay the credits on the previous map",
    );
  }
  return totalSpend;
}

/**
 * Enforces per-epoch recipient count and aggregate `uint64` debit limits shared by both
 * `prepare` and local signing paths before any state is signed.
 *
 * @param entries - Candidate epoch payment map entries
 */
function assertEpochEntryLimits(entries: readonly ClearingEntry[]): void {
  if (entries.length > CLEARING_MAX_EPOCH_RECIPIENTS) {
    throw new Error("clearing client: epoch recipient limit exceeded");
  }
  if (sumDebit(entries) === null) {
    throw new Error("clearing client: total epoch debit overflows u64");
  }
}

/**
 * Applies `credits` onto sorted `entries` when the resulting map stays within protocol limits,
 * returning `null` if recipient count or `uint64` bounds would be exceeded so local signing can
 * refresh from the operator before rejecting.
 *
 * @param entries - Existing sorted cumulative entries in the epoch
 * @param credits - New credits to add (sorted by recipient)
 * @returns Updated sorted entries, or `null` if limits are exceeded
 */
export function tryAdvanceLocalEntries(
  entries: readonly ClearingEntry[],
  credits: readonly ClearingCredit[],
): ClearingEntry[] | null {
  const next = advanceEntries(entries, credits);
  if (next === null || next.length > CLEARING_MAX_EPOCH_RECIPIENTS || sumDebit(next) === null) {
    return null;
  }
  return next;
}

/**
 * Verifies the operator receipt carried in a successful `SettleResponse.extra`.
 * Returns the countersigned state (either the payment's own epoch state or its next-epoch state).
 *
 * @param deployment - Pinned clearing deployment
 * @param req - Signed payment request
 * @param payment - Validated payment target and amount
 * @param transaction - `SettleResponse.transaction` carrying `requestDigest`
 * @param extra - `SettleResponse.extra` object
 * @returns Verified countersigned `ClearingState`
 */
export async function verifySettlementExtra(
  deployment: ClearingDeployment,
  req: ClearingPayRequest,
  payment: ParsedClearingPayment,
  transaction: string | undefined,
  extra: Record<string, unknown> | undefined,
): Promise<ClearingState> {
  return verifyReceiptExtra(deployment, req, payment.payTo, payment.amount, transaction, extra);
}
