import { SettleResponse, PaymentRequirements } from "@x402/core/types";
import { getAddress } from "viem";
import { FacilitatorEvmSigner } from "../../signer";
import type {
  AuthorizerSigner,
  BatchSettlementChannelStateExtra,
  BatchSettlementClaimPayload,
} from "../types";
import { batchSettlementABI } from "../abi";
import { BATCH_SETTLEMENT_ADDRESS } from "../constants";
import { signClaimBatch } from "../authorizerSigner";
import * as Errors from "../errors";
import { truncateErrorMessage } from "../../utils";
import { waitAndReturnSettleResponse } from "../../shared/settleReceipt";
import { computeChannelId } from "../utils";
import { readChannelState, toChannelStateExtra, toContractChannelConfig } from "./utils";

/**
 * Reads onchain state for a single-claim batch that failed simulation, so the
 * server can resync the row that cannot be claimed.
 *
 * @param signer - Facilitator signer for onchain reads.
 * @param payload - Claim payload that failed simulation.
 * @param network - CAIP-2 network used to compute the channel id.
 * @returns Wire channel state, or undefined for multi-claim batches and failed reads.
 */
async function readFailedClaimChannelState(
  signer: FacilitatorEvmSigner,
  payload: BatchSettlementClaimPayload,
  network: PaymentRequirements["network"],
): Promise<BatchSettlementChannelStateExtra | undefined> {
  if (payload.claims.length !== 1) {
    return undefined;
  }
  try {
    const channelId = computeChannelId(payload.claims[0].voucher.channel, network);
    return toChannelStateExtra(channelId, await readChannelState(signer, channelId));
  } catch {
    return undefined;
  }
}

/**
 * Converts an array of {@link BatchSettlementVoucherClaim} into the onchain tuple format
 * expected by the contract's `claimWithSignature()` function.
 *
 * @param claims - Typed voucher claims with channel config, amounts, and signatures.
 * @returns Contract-ready VoucherClaim argument array.
 */
export function buildVoucherClaimArgs(claims: BatchSettlementClaimPayload["claims"]) {
  return claims.map(c => ({
    voucher: {
      channel: toContractChannelConfig(c.voucher.channel),
      maxClaimableAmount: BigInt(c.voucher.maxClaimableAmount),
    },
    signature: c.signature,
    totalClaimed: BigInt(c.totalClaimed),
  }));
}

/**
 * Submits a batch claim via `claimWithSignature()`.
 *
 * When `claimAuthorizerSignature` is present in the payload it is used directly.
 * When absent the facilitator signs the `ClaimBatch` EIP-712 digest using
 * `authorizerSigner`, after verifying that every claim's `receiverAuthorizer`
 * matches `authorizerSigner.address`.
 *
 * @param signer - Facilitator signer used to submit the claim transaction.
 * @param payload - Claim payload containing voucher claims and optional authorizer signature.
 * @param requirements - Payment requirements for network identification.
 * @param authorizerSigner - Optional dedicated key for producing `ClaimBatch` EIP-712 signatures.
 *   When omitted, the payload must already carry a `claimAuthorizerSignature`.
 * @param dataSuffix - Optional hex suffix appended to the claim transaction.
 * @returns A {@link SettleResponse} with the transaction hash on success.
 */
export async function executeClaimWithSignature(
  signer: FacilitatorEvmSigner,
  payload: BatchSettlementClaimPayload,
  requirements: PaymentRequirements,
  authorizerSigner: AuthorizerSigner | undefined,
  dataSuffix?: `0x${string}`,
): Promise<SettleResponse> {
  const network = requirements.network;
  const claimArgs = buildVoucherClaimArgs(payload.claims);

  let sig = payload.claimAuthorizerSignature;

  if (!sig) {
    if (!authorizerSigner) {
      return {
        success: false,
        errorReason: Errors.ErrAuthorizerNotConfigured,
        transaction: "",
        network,
      };
    }
    for (const claim of payload.claims) {
      if (
        getAddress(claim.voucher.channel.receiverAuthorizer) !==
        getAddress(authorizerSigner.address)
      ) {
        return {
          success: false,
          errorReason: Errors.ErrAuthorizerAddressMismatch,
          transaction: "",
          network,
        };
      }
    }
    sig = await signClaimBatch(authorizerSigner, payload.claims, network);
  }

  try {
    await signer.readContract({
      address: getAddress(BATCH_SETTLEMENT_ADDRESS),
      abi: batchSettlementABI,
      functionName: "claimWithSignature",
      args: [claimArgs, sig],
    });
  } catch (e) {
    const channelState = await readFailedClaimChannelState(signer, payload, network);
    return {
      success: false,
      errorReason: Errors.ErrClaimSimulationFailed,
      errorMessage: e instanceof Error ? e.message : String(e),
      transaction: "",
      network,
      ...(channelState ? { extra: { channelState } } : {}),
    };
  }

  try {
    const tx = await signer.writeContract({
      address: getAddress(BATCH_SETTLEMENT_ADDRESS),
      abi: batchSettlementABI,
      functionName: "claimWithSignature",
      args: [claimArgs, sig],
      dataSuffix,
    });

    return await waitAndReturnSettleResponse(signer, tx, network, undefined, {
      failedStatusReason: Errors.ErrClaimTransactionFailed,
      revertedReason: Errors.ErrTransactionReverted,
    });
  } catch (e) {
    return {
      success: false,
      errorReason: Errors.ErrClaimTransactionFailed,
      errorMessage: truncateErrorMessage(e instanceof Error ? e.message : String(e)),
      transaction: "",
      network,
    };
  }
}
