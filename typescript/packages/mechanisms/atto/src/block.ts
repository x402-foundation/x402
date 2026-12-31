import { blake2b } from "@noble/hashes/blake2b";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import {
  ATTO_MAX_AMOUNT,
  ATTO_NETWORKS,
  MAX_HEIGHT,
  MAX_TIMESTAMP,
  MIN_TIMESTAMP,
} from "./constants";
import type { AttoNetwork, AttoSendBlock, AttoTransaction } from "./types";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const UINT = /^(?:0|[1-9][0-9]*)$/;
export const INT = /^(?:0|-?[1-9][0-9]*)$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isAttoNetwork = (network: unknown): network is AttoNetwork =>
  typeof network === "string" && Object.prototype.hasOwnProperty.call(ATTO_NETWORKS, network);

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

export const toHex = (value: Uint8Array): string => bytesToHex(value).toUpperCase();

/**
 * Reads canonical fixed-length hexadecimal.
 *
 * @param value - Unprefixed hex.
 * @param bytes - Expected byte length.
 * @returns Decoded bytes.
 */
export function readHex(value: unknown, bytes: number): Uint8Array {
  if (typeof value !== "string" || value.length !== bytes * 2 || !/^[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`Expected ${bytes} bytes of Atto hex`);
  }
  return hexToBytes(value);
}

/**
 * Parses an integer before narrowing it to a native field's range.
 *
 * @param value - Canonical decimal string.
 * @param minimum - Inclusive minimum.
 * @param maximum - Inclusive maximum.
 * @returns Exact integer.
 */
export function readInteger(value: unknown, minimum: bigint, maximum: bigint): bigint {
  const pattern = minimum < 0n ? INT : UINT;
  if (typeof value !== "string" || value.length > 20 || !pattern.test(value)) {
    throw new Error("Expected a canonical Atto decimal integer");
  }
  const integer = BigInt(value);
  if (integer < minimum || integer > maximum) {
    throw new Error("Atto integer out of range");
  }
  return integer;
}

/**
 * Encodes a V1 public key with its algorithm byte and checksum.
 *
 * @param publicKey - Raw Ed25519 public key.
 * @returns Canonical Atto address.
 */
export function encodeAttoAddress(publicKey: Uint8Array): string {
  if (publicKey.length !== 32) throw new Error("An Atto V1 public key must have 32 bytes");
  const data = new Uint8Array(38);
  data.set(publicKey, 1);
  data.set(blake2b(data.subarray(0, 33), { dkLen: 5 }), 33);

  let address = "atto://";
  let bits = 0;
  let buffer = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      address += BASE32[(buffer >>> bits) & 31];
    }
  }
  return address + BASE32[(buffer << (5 - bits)) & 31];
}

/**
 * Decodes the key and checks the address checksum, algorithm, and pad bit.
 *
 * @param address - Canonical Atto address.
 * @returns Raw Ed25519 public key.
 */
export function decodeAttoAddress(address: unknown): Uint8Array {
  if (typeof address !== "string" || !/^atto:\/\/[a-z2-7]{61}$/.test(address)) {
    throw new Error("Invalid Atto address");
  }
  const data = new Uint8Array(38);
  let bits = 0;
  let buffer = 0;
  let i = 0;
  for (const character of address.slice(7)) {
    buffer = (buffer << 5) | BASE32.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      data[i++] = (buffer >>> bits) & 255;
    }
  }
  const key = data.subarray(1, 33);
  if (data[0] !== 0 || encodeAttoAddress(key) !== address) throw new Error("Invalid Atto address");
  return key;
}

interface DecodedSendBlock {
  block: AttoSendBlock;
  blockHash: Uint8Array;
  publicKey: Uint8Array;
  receiverPublicKey: Uint8Array;
  height: bigint;
  balance: bigint;
  timestamp: bigint;
  amount: bigint;
}

export interface DecodedAttoPayment extends Omit<DecodedSendBlock, "block"> {
  transaction: AttoTransaction;
  signature: Uint8Array;
  work: Uint8Array;
}

/**
 * Validates and hashes a SEND block's native fields.
 *
 * @param block - Untrusted address-based block.
 * @param network - Selected Atto network.
 * @returns Normalized block, hash, and native values.
 */
export function decodeSendBlock(block: unknown, network: AttoNetwork): DecodedSendBlock {
  if (!isRecord(block)) throw new Error("Missing Atto transaction block");
  const { native, byte } = ATTO_NETWORKS[network];
  if (
    block.type !== "SEND" ||
    block.network !== native ||
    block.version !== 0 ||
    block.algorithm !== "V1"
  ) {
    throw new Error("Invalid Atto SEND block tag, network, version, or algorithm");
  }

  const publicKey = decodeAttoAddress(block.address);
  const receiverPublicKey = decodeAttoAddress(block.receiverAddress);
  if (
    bytesEqual(publicKey, receiverPublicKey) ||
    (block.publicKey !== undefined && !bytesEqual(publicKey, readHex(block.publicKey, 32))) ||
    (block.receiverAlgorithm !== undefined && block.receiverAlgorithm !== "V1") ||
    (block.receiverPublicKey !== undefined &&
      !bytesEqual(receiverPublicKey, readHex(block.receiverPublicKey, 32)))
  ) {
    throw new Error("Invalid Atto sender or recipient fields");
  }

  const height = readInteger(block.height, 2n, MAX_HEIGHT);
  const balance = readInteger(block.balance, 0n, ATTO_MAX_AMOUNT);
  const timestamp = readInteger(block.timestamp, MIN_TIMESTAMP, MAX_TIMESTAMP);
  const amount = readInteger(block.amount, 1n, ATTO_MAX_AMOUNT);
  const previous = readHex(block.previous, 32);

  const bytes = new Uint8Array(134);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  bytes[0] = 2; // SEND
  bytes[1] = byte;
  // Version and both V1 algorithm tags are zero.
  bytes.set(publicKey, 5);
  view.setBigUint64(37, height, true);
  view.setBigUint64(45, balance, true);
  view.setBigInt64(53, timestamp, true);
  bytes.set(previous, 61);
  bytes.set(receiverPublicKey, 94);
  view.setBigUint64(126, amount, true);

  const normalized: AttoSendBlock = {
    type: "SEND",
    network: native,
    version: 0,
    algorithm: "V1",
    address: block.address as string,
    height: height.toString(),
    balance: balance.toString(),
    timestamp: timestamp.toString(),
    previous: toHex(previous),
    receiverAddress: block.receiverAddress as string,
    amount: amount.toString(),
  };
  return {
    block: normalized,
    blockHash: blake2b(bytes, { dkLen: 32 }),
    publicKey,
    receiverPublicKey,
    height,
    balance,
    timestamp,
    amount,
  };
}

/**
 * Validates the address-based transaction profile.
 *
 * @param transaction - Untrusted x402 transaction.
 * @param network - Selected Atto network.
 * @returns Normalized transaction and native values.
 */
export function decodeTransaction(transaction: unknown, network: AttoNetwork): DecodedAttoPayment {
  if (!isRecord(transaction)) throw new Error("Missing Atto transaction");
  const { block, ...values } = decodeSendBlock(transaction.block, network);
  const signature = readHex(transaction.signature, 64);
  const work = readHex(transaction.work, 8);
  return {
    ...values,
    transaction: { block, signature: toHex(signature), work: toHex(work) },
    signature,
    work,
  };
}
