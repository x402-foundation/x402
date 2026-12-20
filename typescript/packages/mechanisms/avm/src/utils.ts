/**
 * AVM (Algorand) Utilities for x402 Payment Protocol
 *
 * Provides utility functions for Algod client creation, transaction encoding/decoding,
 * address validation, and network identification.
 */

import {
  decodeTransaction as decodeUnsignedTxn,
  decodeSignedTransaction as decodeSignedTxn,
} from "@algorandfoundation/algokit-utils/transact";
import { decodeMsgpack, isValidAddress } from "@algorandfoundation/algokit-utils/common";
import type { Network } from "@x402/core/types";
import { ALGORAND_MAINNET_CAIP2, ALGORAND_TESTNET_CAIP2 } from "./constants";

/**
 * Validates and returns a supported Algorand CAIP-2 network identifier.
 *
 * @param network - CAIP-2 network identifier
 * @returns The validated CAIP-2 network identifier
 */
export function normalizeAlgorandNetwork(network: string): Network {
  if (network === ALGORAND_MAINNET_CAIP2 || network === ALGORAND_TESTNET_CAIP2) {
    return network as Network;
  }

  throw new Error(`Unsupported Algorand network: ${network}`);
}

/**
 * Encodes transaction bytes to base64 string
 *
 * @param txn - Transaction bytes (Uint8Array)
 * @returns Base64 encoded string
 */
export function encodeTransaction(txn: Uint8Array): string {
  return Buffer.from(txn).toString("base64");
}

/**
 * Decodes a base64 encoded transaction to bytes
 *
 * @param encoded - Base64 encoded transaction string
 * @returns Transaction bytes (Uint8Array)
 */
export function decodeTransaction(encoded: string): Uint8Array {
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

/**
 * Decodes a signed transaction from base64 msgpack
 *
 * @param encoded - Base64 encoded signed transaction
 * @returns Decoded signed transaction object
 */
export function decodeSignedTransaction(encoded: string) {
  const bytes = decodeTransaction(encoded);
  return decodeSignedTxn(bytes);
}

/**
 * Decodes an unsigned transaction from base64 msgpack
 *
 * @param encoded - Base64 encoded unsigned transaction
 * @returns Decoded transaction object
 */
export function decodeUnsignedTransaction(encoded: string) {
  const bytes = decodeTransaction(encoded);
  return decodeUnsignedTxn(bytes);
}

/**
 * Validates an Algorand address
 *
 * Uses isValidAddress from algokit-utils which performs full checksum validation.
 *
 * @param address - The address to validate
 * @returns True if the address is valid
 */
export function isValidAlgorandAddress(address: string): boolean {
  return isValidAddress(address);
}

/**
 * Gets the sender address from a transaction (signed or unsigned)
 *
 * @param txnBytes - Transaction bytes
 * @param isSigned - Whether the transaction is signed (default: true)
 * @returns Sender address string
 */
export function getSenderFromTransaction(txnBytes: Uint8Array, isSigned: boolean = true): string {
  if (isSigned) {
    const signedTxn = decodeSignedTxn(txnBytes);
    return signedTxn.txn.sender.toString();
  }
  const txn = decodeUnsignedTxn(txnBytes);
  return txn.sender.toString();
}

// Re-export from core for backward compatibility
export { convertToTokenAmount, numberToDecimalString } from "@x402/core/utils";

/**
 * Converts atomic units to decimal amount
 *
 * @param atomicAmount - Amount in atomic units (string or bigint)
 * @param decimals - Number of decimal places
 * @returns Decimal amount as a string
 */
export function convertFromTokenAmount(atomicAmount: string | bigint, decimals: number): string {
  const amount = BigInt(atomicAmount);
  const divisor = BigInt(10 ** decimals);
  const intPart = amount / divisor;
  const decPart = amount % divisor;

  if (decPart === BigInt(0)) {
    return intPart.toString();
  }

  const decStr = decPart.toString().padStart(decimals, "0");
  // Remove trailing zeros
  const trimmedDec = decStr.replace(/0+$/, "");
  return `${intPart}.${trimmedDec}`;
}

/**
 * Gets the network type from a CAIP-2 identifier
 *
 * @param caip2 - CAIP-2 network identifier
 * @returns Network type ("mainnet" | "testnet") or null if unknown
 */
export function getNetworkFromCaip2(caip2: string): "mainnet" | "testnet" | null {
  if (!caip2.startsWith("algorand:")) {
    return null;
  }

  try {
    const normalized = normalizeAlgorandNetwork(caip2);
    if (normalized === ALGORAND_MAINNET_CAIP2) {
      return "mainnet";
    }
    if (normalized === ALGORAND_TESTNET_CAIP2) {
      return "testnet";
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Checks if a network identifier is an Algorand network
 *
 * @param network - Network identifier (CAIP-2 format)
 * @returns True if the network is an Algorand network
 */
export function isAlgorandNetwork(network: string): boolean {
  return network === ALGORAND_MAINNET_CAIP2 || network === ALGORAND_TESTNET_CAIP2;
}

/**
 * Checks if a network identifier is a testnet
 *
 * @param network - Network identifier (CAIP-2 format)
 * @returns True if the network is a testnet
 */
export function isTestnetNetwork(network: string): boolean {
  if (!network.startsWith("algorand:")) {
    return false;
  }

  try {
    return normalizeAlgorandNetwork(network) === ALGORAND_TESTNET_CAIP2;
  } catch {
    return false;
  }
}

/**
 * Gets the genesis hash from a transaction
 *
 * @param txn - The transaction object
 * @param txn.genesisHash - The genesis hash bytes
 * @returns Base64 encoded genesis hash
 */
export function getGenesisHashFromTransaction(txn: { genesisHash?: Uint8Array }): string {
  if (!txn.genesisHash) {
    throw new Error("Transaction does not have a genesis hash");
  }
  return Buffer.from(txn.genesisHash).toString("base64");
}

/**
 * Validates that all transactions in a group have the same group ID
 *
 * @param txns - Array of transaction bytes
 * @returns True if all transactions have matching group IDs
 */
export function validateGroupId(txns: Uint8Array[]): boolean {
  if (txns.length <= 1) {
    return true;
  }

  let expectedGroupId: string | null = null;

  for (const txnBytes of txns) {
    const txn = decodeUnsignedTxn(txnBytes);
    const groupId = txn.group ? Buffer.from(txn.group).toString("base64") : null;

    if (expectedGroupId === null) {
      expectedGroupId = groupId;
    } else if (groupId !== expectedGroupId) {
      return false;
    }
  }

  return true;
}

/**
 * Extracts the transaction ID from signed transaction bytes
 *
 * @param signedTxnBytes - Signed transaction bytes
 * @returns Transaction ID string
 */
export function getTransactionId(signedTxnBytes: Uint8Array): string {
  const signedTxn = decodeSignedTxn(signedTxnBytes);
  return signedTxn.txn.txId();
}

const utf8Decoder = new TextDecoder();

/**
 * Checks if a signed transaction carries a post-quantum signature (`pqsig`, a native Falcon-1024 account).
 *
 * The algokit-utils SignedTransaction model has no `pqsig` field yet, so its decoder drops it. This reads the
 * top-level keys of the raw msgpack map instead. Like `lsig` and `msig`, the signature itself is not checked here:
 * algod checks it when the facilitator simulates and submits the payer's original bytes. A signer that simulates
 * through the algokit-utils models (as `toFacilitatorAvmSigner` does today) loses `pqsig` and fails simulation.
 *
 * @param signedTxnBytes - Signed transaction bytes
 * @returns True if the transaction has a `pqsig` field
 */
export function hasPostQuantumSignature(signedTxnBytes: Uint8Array): boolean {
  let decoded: Map<number | bigint | Uint8Array, unknown>;
  try {
    decoded = decodeMsgpack(signedTxnBytes);
  } catch {
    return false;
  }
  if (!(decoded instanceof Map)) return false;
  for (const key of decoded.keys()) {
    if (key instanceof Uint8Array && utf8Decoder.decode(key) === "pqsig") return true;
  }
  return false;
}

/**
 * Checks if a signed transaction has a valid signature
 *
 * @param signedTxnBytes - Signed transaction bytes
 * @returns True if the transaction has a signature (ed25519, logic sig, multisig or post-quantum)
 */
export function hasSignature(signedTxnBytes: Uint8Array): boolean {
  const signedTxn = decodeSignedTxn(signedTxnBytes);
  return (
    signedTxn.sig !== undefined ||
    signedTxn.lsig !== undefined ||
    signedTxn.msig !== undefined ||
    hasPostQuantumSignature(signedTxnBytes)
  );
}

// Re-export algokit-utils types that consumers may need
export { Address, encodeAddress, decodeAddress } from "@algorandfoundation/algokit-utils/common";
