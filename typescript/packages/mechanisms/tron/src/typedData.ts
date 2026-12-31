import type { PaymentRequirements } from "@x402/core/types";
import {
  authorizationTypes,
  NETWORKS,
  permit2WitnessTypes,
  transferWithAuthorizationABI,
  x402ExactPermit2ProxyABI,
} from "./constants";
import type { ContractCall, ExactTronPayload, TypedData } from "./types";
import { normalizeAddress, uint256 } from "./utils";

/**
 * Reconstruct signing material using trusted terms and configured deployments.
 *
 * @param payload - Validated authorization.
 * @param requirements - Trusted server terms.
 * @returns Typed data with canonical addresses and integers.
 */
export function buildTypedData(
  payload: ExactTronPayload,
  requirements: PaymentRequirements,
): TypedData {
  const network = NETWORKS[requirements.network];
  if ("authorization" in payload) {
    const a = payload.authorization;
    return {
      domain: {
        name: requirements.extra.name,
        version: requirements.extra.version,
        chainId: network.chainId,
        verifyingContract: normalizeAddress(requirements.asset),
      },
      types: authorizationTypes,
      primaryType: "TransferWithAuthorization",
      message: {
        from: normalizeAddress(a.from),
        to: normalizeAddress(a.to),
        value: a.value,
        validAfter: a.validAfter,
        validBefore: a.validBefore,
        nonce: a.nonce,
      },
    };
  }
  const a = payload.permit2Authorization;
  return {
    domain: {
      name: "Permit2",
      chainId: network.chainId,
      verifyingContract: normalizeAddress(network.permit2),
    },
    types: permit2WitnessTypes,
    primaryType: "PermitWitnessTransferFrom",
    message: {
      permitted: { token: normalizeAddress(a.permitted.token), amount: a.permitted.amount },
      spender: normalizeAddress(a.spender),
      nonce: uint256(a.nonce, true).toString(),
      deadline: a.deadline,
      witness: { to: normalizeAddress(a.witness.to), validAfter: a.witness.validAfter },
    },
  };
}
/**
 * Build only the configured settlement call, never arbitrary client calls.
 *
 * @param payload - Validated authorization.
 * @param requirements - Trusted server terms.
 * @returns Canonical call and exact ABI tuple.
 */
export function buildSettlementCall(
  payload: ExactTronPayload,
  requirements: PaymentRequirements,
): ContractCall {
  if ("authorization" in payload) {
    const a = payload.authorization;
    const sig = payload.signature;
    return {
      address: requirements.asset,
      abi: transferWithAuthorizationABI,
      functionName: "transferWithAuthorization",
      args: [
        a.from,
        a.to,
        a.value,
        a.validAfter,
        a.validBefore,
        a.nonce,
        parseInt(sig.slice(130), 16),
        sig.slice(0, 66),
        "0x" + sig.slice(66, 130),
      ],
    };
  }
  const a = payload.permit2Authorization;
  return {
    address: NETWORKS[requirements.network].proxy,
    abi: x402ExactPermit2ProxyABI,
    functionName: "settle",
    args: [
      [[a.permitted.token, a.permitted.amount], uint256(a.nonce, true).toString(), a.deadline],
      a.from,
      [a.witness.to, a.witness.validAfter],
      payload.signature,
    ],
  };
}

/** Scope a nonce to the original network, authorizing contract and payer.
 *
 * @param payload - Validated signed authorization.
 * @param requirements - Trusted terms.
 * @returns Shared replay identity for settlement and resource delivery stores.
 */
export function authorizationKey(
  payload: ExactTronPayload,
  requirements: PaymentRequirements,
): string {
  return JSON.stringify([
    requirements.network,
    "authorization" in payload ? "tip3009" : "permit2",
    normalizeAddress(
      "authorization" in payload ? requirements.asset : NETWORKS[requirements.network].permit2,
    ),
    normalizeAddress(
      "authorization" in payload ? payload.authorization.from : payload.permit2Authorization.from,
    ),
    "authorization" in payload
      ? payload.authorization.nonce.toLowerCase()
      : uint256(payload.permit2Authorization.nonce, true).toString(),
  ]);
}
