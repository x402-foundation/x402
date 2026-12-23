import type { PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { getAddress, recoverTypedDataAddress } from "viem";
import { BATCH_SETTLEMENT_SCHEME, voucherTypes } from "../constants";
import type { BatchSettlementClientContext } from "./storage";
import {
  computeChannelId,
  getBatchSettlementEip712Domain,
  isContractRecoverableSignature,
} from "../utils";
import { getEvmChainId } from "../../utils";
import {
  type BatchSettlementClientDeps,
  buildChannelConfig,
  readChannelBalanceAndTotalClaimed,
} from "./channel";
import * as Errors from "../errors";
import type { BatchSettlementChannelStateExtra, BatchSettlementVoucherStateExtra } from "../types";

/**
 * Handles a corrective 402 response from the server when the client's
 * cumulative base is out of sync.
 *
 * Validates the server-provided state (chargedCumulativeAmount,
 * signedMaxClaimable, signature) against onchain data and the client's own
 * signing key, then updates the local channel state if everything checks out.
 *
 * @param deps - Signer + storage + identity inputs.
 * @param paymentRequired - The decoded 402 response body.
 * @returns `true` if the channel state was successfully resynced and the request can be retried.
 */
export async function processCorrectivePaymentRequired(
  deps: BatchSettlementClientDeps,
  paymentRequired: PaymentRequired,
): Promise<boolean> {
  if (!isCorrectiveMismatchReason(paymentRequired.error)) {
    return false;
  }

  const accept = paymentRequired.accepts.find(a => a.scheme === BATCH_SETTLEMENT_SCHEME);
  if (!accept) {
    return false;
  }

  return recoverFromCorrectiveExtras(deps, accept, accept.extra);
}

/**
 * Outcome of handling a failed settle response on the client.
 *
 * - `retry`: pre-handler cumulative mismatch was resynced; transport may retry once with a fresh payment.
 * - `resynced`: post-handler non-revertible cancel was resynced locally; transport MUST NOT retry.
 * - `unhandled`: failure was not resyncable or resync did not apply.
 */
export type SettleFailureOutcome = { kind: "retry" } | { kind: "resynced" } | { kind: "unhandled" };

/**
 * Handles a failed settle response: resyncs and signals retry for pre-handler cumulative
 * mismatches, or resyncs local state without retry for a non-revertible `upfront` cancel.
 *
 * @param deps - Signer + storage + identity inputs.
 * @param requirements - Payment requirements the failed payment was built against.
 * @param settleResponse - The failed settle response.
 * @returns Discriminated {@link SettleFailureOutcome}.
 */
export async function handleFailedSettleResponse(
  deps: BatchSettlementClientDeps,
  requirements: PaymentRequirements,
  settleResponse: SettleResponse,
): Promise<SettleFailureOutcome> {
  if (settleResponse.success) {
    return { kind: "unhandled" };
  }
  if (isCorrectiveMismatchReason(settleResponse.errorReason)) {
    const recovered = await recoverFromCorrectiveExtras(deps, requirements, settleResponse.extra);
    return recovered ? { kind: "retry" } : { kind: "unhandled" };
  }
  if (settleResponse.errorReason === Errors.ErrChargeNotRevertible) {
    const resynced = await recoverFromCorrectiveExtras(deps, requirements, settleResponse.extra);
    return resynced ? { kind: "resynced" } : { kind: "unhandled" };
  }
  return { kind: "unhandled" };
}

/**
 * Handles a failed settle whose reason is a cumulative-base mismatch, as an `upfront`
 * before-handler `/settle` reports it. Corrective `channelState` / `voucherState` ride on
 * the settle response `extra`, in the same shape as a corrective 402.
 *
 * @param deps - Signer + storage + identity inputs.
 * @param requirements - Payment requirements the failed payment was built against.
 * @param settleResponse - The failed settle response.
 * @returns `true` if the channel state was resynced and the request can be retried.
 */
export async function processCorrectiveSettleFailure(
  deps: BatchSettlementClientDeps,
  requirements: PaymentRequirements,
  settleResponse: SettleResponse,
): Promise<boolean> {
  if (settleResponse.success || !isCorrectiveMismatchReason(settleResponse.errorReason)) {
    return false;
  }

  return recoverFromCorrectiveExtras(deps, requirements, settleResponse.extra);
}

/**
 * Whether a server rejection carries a resyncable cumulative baseline.
 *
 * @param reason - 402 `error` or settle `errorReason`, when present.
 * @returns True for a cumulative mismatch or below-claimed rejection.
 */
function isCorrectiveMismatchReason(reason: string | undefined): boolean {
  return (
    reason === Errors.ErrCumulativeAmountMismatch ||
    reason === Errors.ErrCumulativeAmountBelowClaimed
  );
}

/**
 * Resyncs from corrective extras: verified against the server's voucher signature when
 * present, otherwise from onchain state.
 *
 * @param deps - Signer + storage + identity inputs.
 * @param accept - Batch settlement payment requirements identifying the channel.
 * @param extra - Record that may carry `channelState` and `voucherState`.
 * @returns `true` when local channel state was updated.
 */
async function recoverFromCorrectiveExtras(
  deps: BatchSettlementClientDeps,
  accept: PaymentRequirements,
  extra: Record<string, unknown> | undefined,
): Promise<boolean> {
  const channelState = extra?.channelState as BatchSettlementChannelStateExtra | undefined;
  const voucherState = extra?.voucherState as BatchSettlementVoucherStateExtra | undefined;
  const hasSig =
    channelState?.chargedCumulativeAmount !== undefined &&
    voucherState?.signedMaxClaimable !== undefined &&
    voucherState.signature !== undefined;

  if (!hasSig) {
    return recoverFromOnChainState(deps, accept);
  }

  return recoverFromSignature(deps, accept, channelState, voucherState);
}

/**
 * Recovers channel state from a corrective 402 that includes a server-provided
 * voucher signature. Verifies the signature matches the client's own signing
 * key before accepting.
 *
 * @param deps - Signer + storage + identity inputs.
 * @param accept - Batch settlement payment requirements from the corrective 402.
 * @param channelState - Server channel snapshot from `accept.extra.channelState`.
 * @param voucherState - Latest signed voucher proof from `accept.extra.voucherState`.
 * @returns `true` when local channel state was updated successfully.
 */
export async function recoverFromSignature(
  deps: BatchSettlementClientDeps,
  accept: PaymentRequirements,
  channelState: BatchSettlementChannelStateExtra,
  voucherState: BatchSettlementVoucherStateExtra,
): Promise<boolean> {
  const chargedRaw = channelState.chargedCumulativeAmount;
  const signedRaw = voucherState.signedMaxClaimable;
  const sig = voucherState.signature as `0x${string}`;

  const charged = BigInt(String(chargedRaw));
  const signed = BigInt(String(signedRaw));

  if (charged > signed) {
    return false;
  }

  const config = buildChannelConfig(deps, accept);
  const channelId = computeChannelId(config, accept.network);

  if (!deps.signer.readContract) {
    return false;
  }

  const [chBalance, chTotalClaimed] = await readChannelBalanceAndTotalClaimed(
    deps.signer,
    channelId,
  );

  if (charged < chTotalClaimed) {
    return false;
  }

  const chainId = getEvmChainId(accept.network);
  if (!isContractRecoverableSignature(sig)) {
    return false;
  }
  const recovered = await recoverTypedDataAddress({
    domain: getBatchSettlementEip712Domain(chainId),
    types: voucherTypes,
    primaryType: "Voucher",
    message: {
      channelId,
      maxClaimableAmount: signed,
    },
    signature: sig,
  });

  const expectedSigner = getAddress(
    deps.payerAuthorizer ?? deps.voucherSigner?.address ?? deps.signer.address,
  );
  if (recovered.toLowerCase() !== expectedSigner.toLowerCase()) {
    return false;
  }

  const ctx: BatchSettlementClientContext = {
    chargedCumulativeAmount: charged.toString(),
    signedMaxClaimable: signed.toString(),
    signature: sig,
    balance: chBalance.toString(),
    totalClaimed: chTotalClaimed.toString(),
  };

  await deps.storage.set(channelId.toLowerCase(), ctx);
  return true;
}

/**
 * Recovers channel state purely from onchain state when the server has no stored
 * voucher (e.g. after a cooperative refund deleted the channel record). The onchain
 * `totalClaimed` becomes the new baseline — no signature verification is
 * needed because the contract is the source of truth when no outstanding
 * voucher exists.
 *
 * @param deps - Signer + storage + identity inputs.
 * @param accept - Batch settlement payment requirements from the corrective 402.
 * @returns `true` when local channel state was updated from onchain data.
 */
export async function recoverFromOnChainState(
  deps: BatchSettlementClientDeps,
  accept: PaymentRequirements,
): Promise<boolean> {
  if (!deps.signer.readContract) {
    return false;
  }

  const config = buildChannelConfig(deps, accept);
  const channelId = computeChannelId(config, accept.network);

  const [chBalance, chTotalClaimed] = await readChannelBalanceAndTotalClaimed(
    deps.signer,
    channelId,
  );

  const ctx: BatchSettlementClientContext = {
    chargedCumulativeAmount: chTotalClaimed.toString(),
    balance: chBalance.toString(),
    totalClaimed: chTotalClaimed.toString(),
  };

  await deps.storage.set(channelId.toLowerCase(), ctx);
  return true;
}
