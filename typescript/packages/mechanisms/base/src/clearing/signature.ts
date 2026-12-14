import {
  bytesToHex,
  concatBytes,
  getAddress,
  hashTypedData,
  hexToBytes,
  keccak256,
  recoverAddress,
  sha256,
} from "viem";
import {
  CLEARING_ACK_SUFFIX,
  CLEARING_CANONICAL_OPERATOR_URLS,
  CLEARING_DOMAIN_NAME,
  CLEARING_DOMAIN_VERSION,
  CLEARING_MAX_U64,
  CLEARING_STATE_PRIMARY_TYPE,
  CLEARING_STATE_TYPES,
  CLEARING_ZERO_BYTES32,
} from "./constants";
import { encodeState, encodeUvarint } from "./encoding";
import { encodeUint64BE } from "./tree";
import {
  type ClearingDeployment,
  type ClearingState,
  type ResolvedClearingDeployment,
  isZeroAddress,
  normalizeOperatorUrl,
  parseBytes32,
  parseCanonicalSignature,
  parseStrictAddress,
} from "./types";

const EIP155_STRICT_RE = /^eip155:([1-9]\d*)$/;
const ACK_SUFFIX_BYTES = new TextEncoder().encode(CLEARING_ACK_SUFFIX);

/**
 * Extracts and validates the positive EVM chain ID from a CAIP-2 `eip155:<chainId>` network.
 *
 * @param network - CAIP-2 network string
 * @returns Numeric chain ID as `bigint`
 */
export function deploymentChainId(network: string): bigint {
  const match = EIP155_STRICT_RE.exec(network);
  if (!match) {
    throw new Error("clearing: network is not a valid eip155 chain");
  }
  const chainId = BigInt(match[1]);
  if (chainId > CLEARING_MAX_U64) {
    throw new Error("clearing: chain id is out of u64 range");
  }
  return chainId;
}

/**
 * Validates and normalizes a `ClearingDeployment` (checksummed addresses, resolved operator URL).
 *
 * @param deployment - Raw caller-supplied deployment configuration
 * @returns Normalized `ResolvedClearingDeployment`
 */
export function validateDeployment(deployment: ClearingDeployment): ResolvedClearingDeployment {
  deploymentChainId(deployment.network);
  const rawUrl =
    deployment.operatorUrl !== undefined
      ? deployment.operatorUrl.trim()
      : (CLEARING_CANONICAL_OPERATOR_URLS[deployment.network] ?? "");
  const operatorUrl = normalizeOperatorUrl(rawUrl);
  if (!operatorUrl) {
    throw new Error("clearing: deployment has no operator URL");
  }
  const asset = parseStrictAddress(deployment.asset);
  const operator = parseStrictAddress(deployment.operator);
  const feeAccount = parseStrictAddress(deployment.feeAccount);
  const settlement = parseStrictAddress(deployment.settlement);
  const salt = parseBytes32(deployment.salt);

  if (isZeroAddress(asset)) {
    throw new Error("clearing: deployment has no asset");
  }
  if (isZeroAddress(operator)) {
    throw new Error("clearing: deployment has no operator");
  }
  if (isZeroAddress(feeAccount)) {
    throw new Error("clearing: deployment has no fee account");
  }
  if (isZeroAddress(settlement)) {
    throw new Error("clearing: deployment has no settlement contract");
  }
  if (salt === CLEARING_ZERO_BYTES32) {
    throw new Error("clearing: deployment has no salt");
  }
  if (
    deployment.epochSeconds !== undefined &&
    (!Number.isInteger(deployment.epochSeconds) || deployment.epochSeconds <= 0)
  ) {
    throw new Error("clearing: deployment has invalid epochSeconds");
  }

  return {
    network: deployment.network,
    asset,
    operator,
    feeAccount,
    operatorUrl,
    ...(deployment.epochSeconds !== undefined ? { epochSeconds: deployment.epochSeconds } : {}),
    settlement,
    salt,
  };
}

/**
 * Computes the 60-byte deployment namespace `uint64_be(chainId) || settlement_20 || salt_32`.
 *
 * @param deployment - Validated clearing deployment
 * @returns 60-byte namespace buffer
 */
export function deploymentNamespace(deployment: ClearingDeployment): Uint8Array {
  return concatBytes([
    encodeUint64BE(deploymentChainId(deployment.network)),
    hexToBytes(deployment.settlement),
    hexToBytes(deployment.salt),
  ]);
}

/**
 * Computes the deployment ID `SHA-256(namespace)`.
 *
 * @param deployment - Validated clearing deployment
 * @returns Lowercase 32-byte deployment ID hex string
 */
export function deploymentId(deployment: ClearingDeployment): `0x${string}` {
  return bytesToHex(sha256(deploymentNamespace(deployment), "bytes"));
}

/**
 * Builds the EIP-712 typed data payload for signing a clearing `State` through `ClientEvmSigner`.
 *
 * @param deployment - Validated clearing deployment
 * @param state - State to sign
 * @returns EIP-712 typed data object compatible with `ClientEvmSigner.signTypedData` and viem
 */
export function buildStateTypedData(
  deployment: ClearingDeployment,
  state: ClearingState,
): {
  domain: {
    name: string;
    version: string;
    chainId: number | bigint;
    verifyingContract: `0x${string}`;
    salt: `0x${string}`;
  };
  types: typeof CLEARING_STATE_TYPES;
  primaryType: typeof CLEARING_STATE_PRIMARY_TYPE;
  message: {
    epoch: bigint;
    account: `0x${string}`;
    payments: `0x${string}`;
    previous: `0x${string}`;
  };
} {
  const chainIdBig = deploymentChainId(deployment.network);
  const chainId = chainIdBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(chainIdBig) : chainIdBig;
  return {
    domain: {
      name: CLEARING_DOMAIN_NAME,
      version: CLEARING_DOMAIN_VERSION,
      chainId,
      verifyingContract: deployment.settlement,
      salt: deployment.salt,
    },
    types: CLEARING_STATE_TYPES,
    primaryType: CLEARING_STATE_PRIMARY_TYPE,
    message: {
      epoch: BigInt(state.epoch),
      account: state.account,
      payments: state.payments,
      previous: state.previous,
    },
  };
}

/**
 * Computes the EIP-712 signing digest for `state` under `deployment`.
 *
 * @param deployment - Validated clearing deployment
 * @param state - State to hash
 * @returns 32-byte EIP-712 digest hex string
 */
export function stateHash(deployment: ClearingDeployment, state: ClearingState): `0x${string}` {
  return hashTypedData(buildStateTypedData(deployment, state));
}

/**
 * Recovers the signer address for an EIP-712 `State` signature after strict canonical validation.
 *
 * @param deployment - Validated clearing deployment
 * @param state - Signed state
 * @param signature - 65-byte canonical ECDSA signature
 * @returns Checksummed recovered EVM address
 */
export async function recoverStateSigner(
  deployment: ClearingDeployment,
  state: ClearingState,
  signature: `0x${string}`,
): Promise<`0x${string}`> {
  const canonical = parseCanonicalSignature(signature);
  const digest = stateHash(deployment, state);
  const recovered = await recoverAddress({ hash: digest, signature: canonical });
  return getAddress(recovered);
}

/**
 * Frames `(namespace, msg)` as `uvarint(len(namespace)) || namespace || msg`.
 *
 * @param namespace - Domain separation prefix
 * @param msg - Framed payload bytes
 * @returns Length-prefixed concatenation
 */
function unionUnique(namespace: Uint8Array, msg: Uint8Array): Uint8Array {
  return concatBytes([encodeUvarint(namespace.length), namespace, msg]);
}

/**
 * Computes the operator acknowledgement digest `keccak256(unionUnique(ackNs, encodeState(state)))`.
 *
 * @param deployment - Validated clearing deployment
 * @param state - Countersigned state
 * @returns 32-byte digest hex string
 */
export function operatorAckDigest(
  deployment: ClearingDeployment,
  state: ClearingState,
): `0x${string}` {
  const ackNs = unionUnique(deploymentNamespace(deployment), ACK_SUFFIX_BYTES);
  return keccak256(unionUnique(ackNs, encodeState(state)));
}

/**
 * Recovers the operator address that countersigned `state`.
 *
 * @param deployment - Validated clearing deployment
 * @param state - Countersigned state
 * @param signature - 65-byte canonical operator signature
 * @returns Checksummed recovered EVM address
 */
export async function recoverOperatorAck(
  deployment: ClearingDeployment,
  state: ClearingState,
  signature: `0x${string}`,
): Promise<`0x${string}`> {
  const canonical = parseCanonicalSignature(signature);
  const digest = operatorAckDigest(deployment, state);
  const recovered = await recoverAddress({ hash: digest, signature: canonical });
  return getAddress(recovered);
}
