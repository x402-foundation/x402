import type { Network } from "@x402/core/types";
import type { Transaction } from "casper-js-sdk";
import { UPTO_CONTRACTS_BY_NETWORK, type NetworkConfig } from "./constants";

/**
 * Authorization fields for an exact Casper payment.
 */
export type ExactCasperAuthorization = {
  /** Payer account-hash address with "00" prefix. */
  from: string;
  /** Recipient account-hash or package-hash address with "00" or "01" prefix. */
  to: string;
  /** Atomic token amount as a decimal string. */
  value: string;
  /** Unix timestamp after which the authorization is valid. */
  validAfter: string;
  /** Unix timestamp before which the authorization must be used. */
  validBefore: string;
  /** 32-byte nonce as a hex string. */
  nonce: string;
};

/**
 * Payload for an exact Casper payment.
 */
export type ExactCasperPayload = {
  /** Signature with leading Casper algorithm byte. */
  signature: string;
  /** Payer public key with leading Casper algorithm byte. */
  publicKey: string;
  /** Signed authorization fields. */
  authorization: ExactCasperAuthorization;
};

export type RpcUrlConfig = Record<string, string>;

export type FacilitatorCasperSignerConfig = {
  rpcUrlConfig?: RpcUrlConfig;
  speculativeRpcUrlConfig?: RpcUrlConfig;
};

/**
 * Client-side signer for Casper x402 payments.
 */
export type ClientCasperSigner = {
  /** Get the payer account-hash address as a 66-character hex string prefixed with "00". */
  accountAddress(): string;
  /** Get the payer's public key hex, including the algorithm prefix byte. */
  publicKey(): string;
  /** Sign a 32-byte EIP-712 digest. */
  signEIP712(digest: Uint8Array): Promise<Uint8Array>;
};

/**
 * Facilitator-side signer for Casper x402 settlement and preflight checks.
 */
export type FacilitatorCasperSigner = {
  /** Resolve network configuration. */
  getNetworkConfig(network: Network): Promise<NetworkConfig>;
  /** Get signer addresses for the supported endpoint. */
  getAddresses(network: Network): string[];
  /** Get the facilitator public key for settlement transactions. */
  getPublicKeyHex(network: Network): string;
  /** Resolve an optional speculative execution RPC URL for the network. */
  getSpeculativeRpcUrl(network: Network): string | undefined;
  /** Sign a Casper transaction. */
  signTransaction(transaction: Transaction, network: Network): Promise<void>;
  /** Submit a Casper transaction and return its hash. */
  putTransaction(network: Network, transaction: Transaction): Promise<string>;
  /** Wait for a submitted transaction to execute successfully. */
  waitForTransaction(network: Network, transactionHash: string): Promise<void>;
};

/**
 * Canonical upto Permit2 and proxy contract package hashes for a network.
 */
export type UptoContracts = {
  /** Permit2 contract package hash (hex, no prefix). */
  permit2Package: string;
  /** Upto proxy contract package hash (hex, no prefix). */
  proxyPackage: string;
};

/**
 * Token and amount permitted by an upto Permit2 authorization.
 */
export type UptoTokenPermissions = {
  /** Token package hash. */
  token: string;
  /** Maximum amount, decimal string. */
  amount: string;
};

/**
 * Witness bound into an upto Permit2 authorization.
 */
export type UptoWitness = {
  /** Recipient address. */
  to: string;
  /** Facilitator address. */
  facilitator: string;
  /** Earliest valid time, decimal string. */
  validAfter: string;
};

/**
 * Permit2 authorization for an upto Casper payment.
 */
export type UptoPermit2Authorization = {
  /** Payer address. */
  from: string;
  /** Permitted token and amount. */
  permitted: UptoTokenPermissions;
  /** Spender address. */
  spender: string;
  /** Permit2 nonce, decimal string. */
  nonce: string;
  /** Deadline, decimal string. */
  deadline: string;
  /** Witness data. */
  witness: UptoWitness;
};

/**
 * Payload for an upto Casper payment.
 */
export type UptoCasperPayload = {
  /** Signed Permit2 authorization. */
  permit2Authorization: UptoPermit2Authorization;
  /** Payer public key hex. */
  publicKey: string;
  /** EIP-712 signature hex. */
  signature: string;
};

/**
 * Returns the canonical upto contracts for a network.
 *
 * @param network - CAIP-2 network identifier
 * @returns The Permit2 and proxy package hashes
 */
export function getUptoContracts(network: string): UptoContracts {
  if (!Object.hasOwn(UPTO_CONTRACTS_BY_NETWORK, network)) {
    throw new Error(`upto not deployed on network ${network}`);
  }
  return UPTO_CONTRACTS_BY_NETWORK[network];
}

/**
 * Parses an untrusted upto payload, requiring every field to be a non-empty string.
 *
 * @param value - Untrusted payload value
 * @returns The validated payload
 */
export function parseUptoPayload(value: unknown): UptoCasperPayload {
  const root = asRecord(value);
  const auth = asRecord(root.permit2Authorization);
  const permitted = asRecord(auth.permitted);
  const witness = asRecord(auth.witness);
  const str = (obj: Record<string, unknown>, key: string, name: string): string => {
    const v = obj[key];
    if (typeof v !== "string" || v === "") {
      throw new Error(`upto payload missing field ${name}`);
    }
    return v;
  };
  const p = "permit2Authorization";
  return {
    permit2Authorization: {
      from: str(auth, "from", `${p}.from`),
      permitted: {
        token: str(permitted, "token", `${p}.permitted.token`),
        amount: str(permitted, "amount", `${p}.permitted.amount`),
      },
      spender: str(auth, "spender", `${p}.spender`),
      nonce: str(auth, "nonce", `${p}.nonce`),
      deadline: str(auth, "deadline", `${p}.deadline`),
      witness: {
        to: str(witness, "to", `${p}.witness.to`),
        facilitator: str(witness, "facilitator", `${p}.witness.facilitator`),
        validAfter: str(witness, "validAfter", `${p}.witness.validAfter`),
      },
    },
    publicKey: str(root, "publicKey", "publicKey"),
    signature: str(root, "signature", "signature"),
  };
}

/**
 * Narrows a value to a plain record, treating anything else as empty.
 *
 * @param value - Value to narrow
 * @returns The record, or an empty object
 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
