import { PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { FacilitatorEvmSigner } from "../../signer";
import {
  BatchSettlementRefundPayload,
  BatchSettlementVoucherPayload,
  ChannelConfig,
  ChannelState,
} from "../types";
import { CHANNEL_STATE_REREAD_DELAYS_MS } from "../constants";
import { getEvmChainId } from "../../utils";
import * as Errors from "../errors";
import {
  parseRequirementsAmount,
  validateChannelConfig,
  verifyBatchSettlementVoucherTypedData,
  readChannelState,
  toChannelStateExtra,
} from "./utils";

/**
 * Re-reads channel state until the balance covers `minBalance`.
 *
 * @param signer - Facilitator signer for onchain reads.
 * @param channelId - The `bytes32` channel id.
 * @param minBalance - Balance the channel must cover.
 * @returns The first covering read, or the last read.
 */
async function readChannelStateCovering(
  signer: FacilitatorEvmSigner,
  channelId: `0x${string}`,
  minBalance: bigint,
): Promise<ChannelState> {
  const floor = minBalance > 0n ? minBalance : 1n;
  let state = await readChannelState(signer, channelId);
  for (const delayMs of CHANNEL_STATE_REREAD_DELAYS_MS) {
    if (state.balance >= floor) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, delayMs));
    state = await readChannelState(signer, channelId);
  }
  return state;
}

/**
 * Verifies a cumulative voucher payload against onchain channel state.
 *
 * @param signer - Facilitator signer used for onchain reads and signature verification.
 * @param payload - Voucher or refund payload with signed voucher fields.
 * @param requirements - Server payment requirements (asset, network, amount).
 * @param channelConfig - Reconstructed channel configuration for the payer/receiver pair.
 * @returns A {@link VerifyResponse} indicating validity and returning channel state in `extra`.
 */
export async function verifyVoucher(
  signer: FacilitatorEvmSigner,
  payload: BatchSettlementVoucherPayload | BatchSettlementRefundPayload,
  requirements: PaymentRequirements,
  channelConfig: ChannelConfig,
): Promise<VerifyResponse> {
  const { voucher } = payload;
  const channelId = voucher.channelId;
  const chainId = getEvmChainId(requirements.network);

  const configErr = validateChannelConfig(channelConfig, channelId, requirements);
  if (configErr) {
    return { isValid: false, invalidReason: configErr, payer: channelConfig.payer };
  }

  // Refunds are zero-charge and never consult the price; every other payload is floored by it.
  const isRefund = payload.type === "refund";
  const price = isRefund ? 0n : parseRequirementsAmount(requirements.amount);
  if (price === undefined) {
    return {
      isValid: false,
      invalidReason: Errors.ErrInvalidVoucherPayload,
      invalidMessage: "invalid requirements amount",
      payer: channelConfig.payer,
    };
  }

  const voucherOk = await verifyBatchSettlementVoucherTypedData(
    signer,
    {
      channelId,
      maxClaimableAmount: voucher.maxClaimableAmount,
      payerAuthorizer: channelConfig.payerAuthorizer,
      payer: channelConfig.payer,
      signature: voucher.signature,
    },
    chainId,
  );
  if (!voucherOk) {
    return {
      isValid: false,
      invalidReason: Errors.ErrInvalidVoucherSignature,
      payer: channelConfig.payer,
    };
  }

  const maxClaimableAmount = BigInt(voucher.maxClaimableAmount);
  const state = await readChannelStateCovering(signer, channelId, maxClaimableAmount);

  if (state.balance === 0n) {
    return { isValid: false, invalidReason: Errors.ErrChannelNotFound, payer: channelConfig.payer };
  }

  if (!isRefund && state.withdrawRequestedAt !== 0) {
    return withdrawalPendingResponse(channelId, channelConfig.payer, state);
  }

  if (maxClaimableAmount > state.balance) {
    return {
      isValid: false,
      invalidReason: Errors.ErrCumulativeExceedsBalance,
      payer: channelConfig.payer,
    };
  }

  // Refunds are zero-charge, so the ceiling only has to cover what is already claimed; any other
  // payload must advance the claimed total by at least the price of this request.
  const belowClaimed = isRefund
    ? maxClaimableAmount < state.totalClaimed
    : maxClaimableAmount < state.totalClaimed + price || maxClaimableAmount <= state.totalClaimed;
  if (belowClaimed) {
    return {
      isValid: false,
      invalidReason: Errors.ErrCumulativeAmountBelowClaimed,
      payer: channelConfig.payer,
    };
  }

  return {
    isValid: true,
    payer: channelConfig.payer,
    extra: toChannelStateExtra(channelId, state),
  };
}

/**
 * Builds the rejection for a voucher or deposit against a channel with a pending withdrawal.
 *
 * @param channelId - The `bytes32` channel id.
 * @param payer - Channel payer.
 * @param state - Onchain channel state with a non-zero `withdrawRequestedAt`.
 * @returns An invalid {@link VerifyResponse} carrying the channel snapshot in `extra`.
 */
export function withdrawalPendingResponse(
  channelId: `0x${string}`,
  payer: `0x${string}`,
  state: ChannelState,
): VerifyResponse {
  return {
    isValid: false,
    invalidReason: Errors.ErrWithdrawalPending,
    invalidMessage: `channel ${channelId} has a pending withdrawal (withdrawRequestedAt=${state.withdrawRequestedAt})`,
    payer,
    extra: toChannelStateExtra(channelId, state),
  };
}
