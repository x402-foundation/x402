import { bytesToHex, concatBytes, getAddress, hexToBytes, sha256 } from "viem";
import { CLEARING_MAX_ENTRY_RECEIPT_BYTES, CLEARING_MAX_SIBLINGS } from "./constants";
import { encodeAccount32, encodeUint64BE } from "./tree";
import {
  type ClearingEntryReceipt,
  type ClearingPayRequest,
  type ClearingState,
  validateSignatureBytes,
} from "./types";

export { concatBytes };

const ACCOUNT_SIZE = 32;
const ADDRESS_PAD = 12;
const STATE_SIZE = 8 + ACCOUNT_SIZE + 2 * 32; // 104 bytes
const SIGNATURE_SIZE = 65;

/**
 * Encodes an unsigned integer using unsigned LEB128 varint encoding.
 *
 * @param value - Non-negative integer
 * @returns LEB128 byte array
 */
export function encodeUvarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return new Uint8Array(bytes);
}

/**
 * Encodes a `ClearingState` into its canonical 104-byte binary form.
 *
 * @param state - State to encode
 * @returns 104-byte buffer
 */
export function encodeState(state: ClearingState): Uint8Array {
  return concatBytes([
    encodeUint64BE(BigInt(state.epoch)),
    encodeAccount32(state.account),
    hexToBytes(state.payments),
    hexToBytes(state.previous),
  ]);
}

/**
 * Encodes a `ClearingPayRequest` into its canonical binary form used for `requestDigest`.
 *
 * @param req - Signed payment request
 * @returns Canonical binary encoding
 */
export function encodePayRequest(req: ClearingPayRequest): Uint8Array {
  const parts: Uint8Array[] = [
    encodeUint64BE(BigInt(req.payerState.epoch)),
    encodeAccount32(req.payerState.account),
    encodeUvarint(req.credits.length),
  ];
  for (const credit of req.credits) {
    parts.push(encodeAccount32(credit.recipient), encodeUint64BE(BigInt(credit.amount)));
  }
  parts.push(
    hexToBytes(req.payerState.previous),
    hexToBytes(req.latest),
    hexToBytes(req.payerState.payments),
    hexToBytes(req.signature),
    hexToBytes(req.nextSignature),
  );
  return concatBytes(parts);
}

/**
 * Computes the canonical `requestDigest` (`SHA-256(encodePayRequest(req))`).
 *
 * @param req - Signed payment request
 * @returns Lowercase 32-byte hex digest
 */
export function payRequestDigest(req: ClearingPayRequest): `0x${string}` {
  return bytesToHex(sha256(encodePayRequest(req), "bytes"));
}

/**
 * Decodes a 32-byte padded account key into a checksummed EVM address, rejecting nonzero padding.
 *
 * @param bytes - Buffer containing the account key
 * @param offset - Starting byte index
 * @returns Checksummed EVM address
 */
function decodeAccount32(bytes: Uint8Array, offset: number): `0x${string}` {
  for (let i = 0; i < ADDRESS_PAD; i++) {
    if (bytes[offset + i] !== 0) {
      throw new Error("clearing: entry receipt has nonzero account padding");
    }
  }
  const addrBytes = bytes.subarray(offset + ADDRESS_PAD, offset + ACCOUNT_SIZE);
  return getAddress(bytesToHex(addrBytes));
}

/**
 * Decodes a 104-byte binary state starting at byte 0 of `bytes`.
 *
 * @param bytes - Buffer holding the encoded state
 * @returns Decoded `ClearingState`
 */
function decodeState(bytes: Uint8Array): ClearingState {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const epoch = view.getBigUint64(0, false).toString();
  const account = decodeAccount32(bytes, 8);
  const payments = bytesToHex(bytes.subarray(8 + ACCOUNT_SIZE, 8 + ACCOUNT_SIZE + 32));
  const previous = bytesToHex(bytes.subarray(8 + ACCOUNT_SIZE + 32, STATE_SIZE));
  return { epoch, account, payments, previous };
}

/**
 * Decodes a binary `entryReceipt` hex string into its state, signatures, entry, and Merkle opening.
 *
 * @param entryReceiptHex - `0x`-prefixed hex bytes
 * @returns Decoded `ClearingEntryReceipt`
 */
export function decodeEntryReceipt(entryReceiptHex: `0x${string}`): ClearingEntryReceipt {
  if (entryReceiptHex.length > 2 + CLEARING_MAX_ENTRY_RECEIPT_BYTES * 2) {
    throw new Error("clearing: entry receipt exceeds maximum size");
  }
  const b = hexToBytes(entryReceiptHex);
  const head = STATE_SIZE + 2 * SIGNATURE_SIZE + ACCOUNT_SIZE + 8 + 4 + 4;
  if (b.length <= head) {
    throw new Error("clearing: entry receipt is too short");
  }

  const state = decodeState(b);
  let off = STATE_SIZE;

  const sigBytes = b.subarray(off, off + SIGNATURE_SIZE);
  const ackBytes = b.subarray(off + SIGNATURE_SIZE, off + 2 * SIGNATURE_SIZE);
  validateSignatureBytes(sigBytes);
  validateSignatureBytes(ackBytes);
  const signature = bytesToHex(sigBytes);
  const acknowledgement = bytesToHex(ackBytes);
  off += 2 * SIGNATURE_SIZE;

  const recipient = decodeAccount32(b, off);
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const cumulative = view.getBigUint64(off + ACCOUNT_SIZE, false).toString();
  off += ACCOUNT_SIZE + 8;

  const position = view.getUint32(off, false);
  const leafCount = view.getUint32(off + 4, false);
  // Single-byte LEB128 count suffices because an opening has at most 32 siblings.
  const siblingCount = b[off + 8];
  off += 9;

  if (siblingCount > CLEARING_MAX_SIBLINGS || b.length - off !== 32 * siblingCount) {
    throw new Error("clearing: entry receipt has the wrong sibling count");
  }

  const siblings: `0x${string}`[] = [];
  for (let i = 0; i < siblingCount; i++) {
    siblings.push(bytesToHex(b.subarray(off + 32 * i, off + 32 * (i + 1))));
  }

  return {
    state,
    signature,
    acknowledgement,
    entry: { recipient, cumulative },
    opening: { position, leafCount, siblings },
  };
}
