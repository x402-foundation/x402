import { bytesToHex, hexToBytes, sha256 } from "viem";
import { CLEARING_MAX_SIBLINGS, CLEARING_MAX_U64 } from "./constants";
import type { ClearingCredit, ClearingEntry, ClearingOpening } from "./types";

const ACCOUNT_SIZE = 32;
const ADDRESS_PAD = 12;

/**
 * Encodes a 20-byte EVM address into a 32-byte left-zero-padded account key.
 *
 * @param address - EVM address hex string
 * @returns 32-byte account key
 */
export function encodeAccount32(address: `0x${string}`): Uint8Array {
  const out = new Uint8Array(ACCOUNT_SIZE);
  out.set(hexToBytes(address), ADDRESS_PAD);
  return out;
}

/**
 * Writes an unsigned 64-bit integer as 8 big-endian bytes.
 *
 * @param value - BigInt in `[0, 2^64 - 1]`
 * @returns 8-byte big-endian buffer
 */
export function encodeUint64BE(value: bigint): Uint8Array {
  if (value < 0n || value > CLEARING_MAX_U64) {
    throw new RangeError("clearing: uint64 value is out of range");
  }
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, false);
  return out;
}

/**
 * Writes an unsigned 32-bit integer as 4 big-endian bytes.
 *
 * @param value - Integer in `[0, 2^32 - 1]`
 * @returns 4-byte big-endian buffer
 */
export function encodeUint32BE(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

/**
 * Computes the leaf hash `SHA-256(encodeAccount32(recipient) || uint64_be(cumulative))`.
 *
 * @param entry - Recipient and cumulative amount
 * @returns 32-byte leaf digest
 */
function hashLeaf(entry: ClearingEntry): Uint8Array {
  const buf = new Uint8Array(ACCOUNT_SIZE + 8);
  buf.set(encodeAccount32(entry.recipient), 0);
  buf.set(encodeUint64BE(BigInt(entry.cumulative)), ACCOUNT_SIZE);
  return sha256(buf, "bytes");
}

/**
 * Computes the positioned leaf hash `SHA-256(uint32_be(position) || leaf)`.
 *
 * @param position - 0-based leaf index
 * @param leaf - 32-byte leaf digest
 * @returns 32-byte positioned digest
 */
function hashPositioned(position: number, leaf: Uint8Array): Uint8Array {
  const buf = new Uint8Array(4 + 32);
  buf.set(encodeUint32BE(position), 0);
  buf.set(leaf, 4);
  return sha256(buf, "bytes");
}

/**
 * Computes the internal parent hash `SHA-256(left || right)`.
 *
 * @param left - Left child digest (32 bytes)
 * @param right - Right child digest (32 bytes)
 * @returns 32-byte parent digest
 */
function hashPair(left: Uint8Array, right: Uint8Array): Uint8Array {
  const buf = new Uint8Array(64);
  buf.set(left, 0);
  buf.set(right, 32);
  return sha256(buf, "bytes");
}

/**
 * Binds the leaf count to the top Merkle node: `SHA-256(uint32_be(n) || top)`.
 *
 * @param count - Total entry count
 * @param top - Top Merkle node (32 bytes)
 * @returns 32-byte root hex string
 */
function bindRoot(count: number, top: Uint8Array): `0x${string}` {
  const buf = new Uint8Array(4 + 32);
  buf.set(encodeUint32BE(count), 0);
  buf.set(top, 4);
  return bytesToHex(sha256(buf, "bytes"));
}

/**
 * Computes the binary Merkle root of a payment map whose entries are sorted by recipient.
 *
 * @param entries - Sorted payment map entries
 * @returns 32-byte Merkle root hex string
 */
export function paymentsRoot(entries: readonly ClearingEntry[]): `0x${string}` {
  const count = entries.length;
  let level: Uint8Array[] = entries.map((entry, i) => hashPositioned(i, hashLeaf(entry)));
  if (level.length === 0) {
    level = [sha256(new Uint8Array(0), "bytes")];
  }
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[Math.min(i + 1, level.length - 1)];
      next.push(hashPair(left, right));
    }
    level = next;
  }
  return bindRoot(count, level[0]);
}

/**
 * Computes the Merkle root of a map containing only `credits` (used for the fallback next state).
 *
 * @param credits - Sorted payment credits
 * @returns 32-byte Merkle root hex string
 */
export function creditsRoot(credits: readonly ClearingCredit[]): `0x${string}` {
  return paymentsRoot(credits.map(c => ({ recipient: c.recipient, cumulative: c.amount })));
}

/**
 * Verifies that `opening` proves `entry` under `root`.
 *
 * @param entry - Claimed recipient and cumulative amount
 * @param opening - Merkle opening path
 * @param root - Expected 32-byte Merkle root
 * @returns Nothing; throws if the opening is malformed or does not match `root`
 */
export function verifyOpening(
  entry: ClearingEntry,
  opening: ClearingOpening,
  root: `0x${string}`,
): void {
  if (opening.position >= opening.leafCount || opening.siblings.length > CLEARING_MAX_SIBLINGS) {
    throw new Error("clearing: opening has an invalid shape");
  }
  let node = hashPositioned(opening.position, hashLeaf(entry));
  let index = opening.position;
  let size = opening.leafCount;
  let sibIdx = 0;

  while (size > 1) {
    if (index % 2 === 0 && index + 1 === size) {
      node = hashPair(node, node);
    } else {
      if (sibIdx >= opening.siblings.length) {
        throw new Error("clearing: opening has too few siblings");
      }
      const sibling = hexToBytes(opening.siblings[sibIdx]);
      sibIdx += 1;
      node = index % 2 === 0 ? hashPair(node, sibling) : hashPair(sibling, node);
    }
    index = Math.floor(index / 2);
    size = Math.floor((size + 1) / 2);
  }

  if (sibIdx !== opening.siblings.length) {
    throw new Error("clearing: opening has unused siblings");
  }
  if (bindRoot(opening.leafCount, node).toLowerCase() !== root.toLowerCase()) {
    throw new Error("clearing: opening does not prove the entry under the root");
  }
}
