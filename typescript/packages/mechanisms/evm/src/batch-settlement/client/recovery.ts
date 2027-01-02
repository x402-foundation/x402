import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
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
 * @param accepted - Original payment requirements when recovering a specific channel.
 * @returns `true` if the channel state was successfully resynced and the request can be retried.
 */
export async function processCorrectivePaymentRequired(
  deps: BatchSettlementClientDeps,
  paymentRequired: PaymentRequired,
  accepted?: PaymentRequirements,
): Promise<boolean> {
  if (
    paymentRequired.error !== Errors.ErrCumulativeAmountMismatch &&
    paymentRequired.error !== Errors.ErrCumulativeAmountBelowClaimed
  ) {
    return false;
  }

  const channelId =
    accepted && computeChannelId(buildChannelConfig(deps, accepted), accepted.network);
  const accept = paymentRequired.accepts.find(candidate => {
    if (candidate.scheme !== BATCH_SETTLEMENT_SCHEME) return false;
    if (!accepted) return true;
    if (candidate.network !== accepted.network) return false;
    try {
      return computeChannelId(buildChannelConfig(deps, candidate), candidate.network) === channelId;
    } catch {
      // A malformed alternative shouldn't prevent matching the paid channel.
      return false;
    }
  });
  if (!accept) {
    return false;
  }

  const channelState = accept.extra.channelState as BatchSettlementChannelStateExtra | undefined;
  const voucherState = accept.extra.voucherState as BatchSettlementVoucherStateExtra | undefined;
  const hasSig =
    channelState?.chargedCumulativeAmount !== undefined &&
    voucherState?.signedMaxClaimable !== undefined &&
    voucherState.signature !== undefined;

  if (!hasSig) {
    // Older servers only enriched the first option on the network. A misplaced
    // snapshot isn't evidence that this channel has no outstanding voucher.
    if (
      !channelState &&
      channelId &&
      paymentRequired.accepts.some(
        other =>
          other.scheme === BATCH_SETTLEMENT_SCHEME &&
          other.network === accept.network &&
          (other.extra?.channelState as BatchSettlementChannelStateExtra | undefined)?.channelId ===
            channelId,
      )
    ) {
      return false;
    }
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
