import type { AuthorizerSigner, BatchSettlementVoucherClaim } from "./types";
import { cancelChargeTypes, claimBatchTypes, refundTypes } from "./constants";
import { computeChannelId, getBatchSettlementEip712Domain } from "./utils";
import { getEvmChainId } from "../utils";

/**
 * Signs a `ClaimBatch` EIP-712 digest for `claimWithSignature()`.
 *
 * @param signer - Authorizer signer holding the `receiverAuthorizer` key.
 * @param claims - Voucher claims to include in the batch.
 * @param network - CAIP-2 network identifier (e.g. `"eip155:84532"`).
 * @returns EIP-712 signature over `ClaimBatch(ClaimEntry[] claims)`.
 */
export async function signClaimBatch(
  signer: AuthorizerSigner,
  claims: BatchSettlementVoucherClaim[],
  network: string,
): Promise<`0x${string}`> {
  const chainId = getEvmChainId(network);

  const claimEntries = claims.map(c => ({
    channelId: computeChannelId(c.voucher.channel, chainId),
    maxClaimableAmount: BigInt(c.voucher.maxClaimableAmount),
    totalClaimed: BigInt(c.totalClaimed),
  }));

  return signer.signTypedData({
    domain: getBatchSettlementEip712Domain(chainId),
    types: claimBatchTypes,
    primaryType: "ClaimBatch",
    message: {
      claims: claimEntries,
    },
  });
}

/**
 * Signs a `Refund` EIP-712 digest for `refundWithSignature()`.
 *
 * @param signer - Authorizer signer holding the `receiverAuthorizer` key.
 * @param channelId - Channel to authorize refund for.
 * @param amount - Refund amount (capped to unclaimed escrow onchain).
 * @param nonce - Must match onchain `refundNonce(channelId)`.
 * @param network - CAIP-2 network identifier (e.g. `"eip155:84532"`).
 * @returns EIP-712 signature over `Refund(channelId, nonce, amount)`.
 */
export async function signRefund(
  signer: AuthorizerSigner,
  channelId: `0x${string}`,
  amount: string,
  nonce: string,
  network: string,
): Promise<`0x${string}`> {
  const chainId = getEvmChainId(network);

  return signer.signTypedData({
    domain: getBatchSettlementEip712Domain(chainId),
    types: refundTypes,
    primaryType: "Refund",
    message: {
      channelId,
      nonce: BigInt(nonce),
      amount: BigInt(amount),
    },
  });
}

/**
 * Signs a `CancelCharge` EIP-712 digest: the server's consent to roll back an `upfront`
 * charge on a facilitator-managed channel. Offchain-only; never a valid `Refund`.
 *
 * @param signer - Authorizer signer holding the `refundAuthorizer` key.
 * @param channelId - Channel whose tail charge is rolled back.
 * @param maxClaimableAmount - Signed cumulative ceiling of the voucher that committed the charge.
 * @param amount - Charge decrement (the fixed price the client accepted).
 * @param commitStamp - `extra.commitStamp` of the before-handler commit being rolled back.
 * @param network - CAIP-2 network identifier (e.g. `"eip155:84532"`).
 * @returns EIP-712 signature over `CancelCharge(channelId, maxClaimableAmount, amount, commitStamp)`.
 */
export async function signCancelCharge(
  signer: AuthorizerSigner,
  channelId: `0x${string}`,
  maxClaimableAmount: string,
  amount: string,
  commitStamp: string,
  network: string,
): Promise<`0x${string}`> {
  const chainId = getEvmChainId(network);

  return signer.signTypedData({
    domain: getBatchSettlementEip712Domain(chainId),
    types: cancelChargeTypes,
    primaryType: "CancelCharge",
    message: {
      channelId,
      maxClaimableAmount: BigInt(maxClaimableAmount),
      amount: BigInt(amount),
      commitStamp: BigInt(commitStamp),
    },
  });
}
