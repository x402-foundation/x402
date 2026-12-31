import { blake2b } from "@noble/hashes/blake2b";
import { concatBytes } from "@noble/hashes/utils";
import { readHex, toHex } from "./block";
import { ATTO_NETWORKS } from "./constants";
import type { AttoNetwork, AttoWorkRequest } from "./types";

const INITIAL_INSTANT_MS = 1_704_067_200_000n;
const INITIAL_LIVE_THRESHOLD = 8_589_934_591n;
const MAX_DATE_MS = 8_640_000_000_000_000n;

/**
 * Computes the integer square root by iterating down from an upper bound.
 *
 * @param value - Radicand.
 * @param upperBound - Initial estimate at or above the root.
 * @returns Floor of the square root.
 */
function integerSquareRoot(value: bigint, upperBound: bigint): bigint {
  let root = upperBound;
  let next = (root + value / root) >> 1n;
  while (next < root) {
    root = next;
    next = (root + value / root) >> 1n;
  }
  return root;
}

/**
 * Computes the native threshold using the block timestamp's UTC year.
 *
 * @param network - Atto network.
 * @param timestamp - Block timestamp in milliseconds.
 * @returns Inclusive threshold, or undefined for a timestamp before the work schedule.
 */
export function workThreshold(network: AttoNetwork, timestamp: bigint): bigint | undefined {
  if (timestamp < INITIAL_INSTANT_MS) return undefined;
  if (timestamp > MAX_DATE_MS) return 0n;
  const years = new Date(Number(timestamp)).getUTCFullYear() - 2024;
  const initial = INITIAL_LIVE_THRESHOLD * ATTO_NETWORKS[network].thresholdFactor;
  const lowerBound = 1n << BigInt(Math.floor(years / 2));
  if (lowerBound > initial) return 0n;
  const decreaseFactor =
    years % 2 === 0 ? lowerBound : integerSquareRoot(2n * lowerBound ** 2n, 2n * lowerBound);
  return initial / decreaseFactor;
}

/**
 * Calculates the little-endian difficulty for an 8-byte nonce and 32-byte target.
 *
 * @param input - Work followed by the previous block hash.
 * @returns Native difficulty.
 */
export function workDifficulty(input: Uint8Array): bigint {
  const digest = blake2b(input, { dkLen: 8 });
  return new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getBigUint64(0, true);
}

/**
 * Checks proof-of-work for the transaction's native target.
 *
 * @param request - Network, timestamp, and previous hash.
 * @param work - Raw work bytes.
 * @returns Whether the work is valid.
 */
export function verifyWork(request: AttoWorkRequest, work: Uint8Array): boolean {
  const threshold = workThreshold(request.network, request.timestamp);
  return (
    threshold !== undefined &&
    workDifficulty(concatBytes(work, readHex(request.previous, 32))) <= threshold
  );
}

/**
 * Searches for work with bounded CPU effort. Intended for local networks.
 *
 * @param request - Network, timestamp, and previous hash.
 * @returns Hexadecimal work nonce.
 */
export async function generateAttoWork(request: AttoWorkRequest): Promise<string> {
  const threshold = workThreshold(request.network, request.timestamp);
  if (threshold === undefined) throw new Error("Timestamp is outside the Atto work schedule");

  const input = new Uint8Array(40);
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  input.set(readHex(request.previous, 32), 8);
  for (let nonce = 0; nonce < 1_000_000; nonce++) {
    view.setBigUint64(0, BigInt(nonce), true);
    if (workDifficulty(input) <= threshold) return toHex(input.subarray(0, 8));
    if (nonce % 4096 === 4095) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  throw new Error("Atto CPU work search exhausted. Configure a work generator or worker URL");
}
