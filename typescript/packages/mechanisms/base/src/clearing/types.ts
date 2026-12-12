import type { Network } from "@x402/core/types";
import { getAddress, hexToBytes } from "viem";
import {
  CLEARING_MAX_ENTRY_RECEIPT_BYTES,
  CLEARING_MAX_SIBLINGS,
  CLEARING_MAX_U32,
  CLEARING_MAX_U64,
  CLEARING_ZERO_ADDRESS,
} from "./constants";

const U64_DECIMAL_RE = /^(?:0|[1-9]\d*)$/;
const ADDRESS_HEX_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_HEX_RE = /^0x[0-9a-fA-F]{64}$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_N_HALF = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** Operator deployment parameters pinned by a clearing client or server. */
export interface ClearingDeployment {
  network: Network;
  asset: `0x${string}`;
  operator: `0x${string}`;
  feeAccount: `0x${string}`;
  /** Optional operator base URL override; defaults to `CLEARING_CANONICAL_OPERATOR_URLS[network]`. */
  operatorUrl?: string;
  settlement: `0x${string}`;
  salt: `0x${string}`;
}

/** Validated clearing deployment with a resolved, normalized `operatorUrl`. */
export interface ResolvedClearingDeployment extends ClearingDeployment {
  operatorUrl: string;
}

/** Payer commitment to its payment map in one epoch. */
export interface ClearingState {
  epoch: string;
  account: `0x${string}`;
  payments: `0x${string}`;
  previous: `0x${string}`;
}

/** Single payment credit to one recipient. */
export interface ClearingCredit {
  recipient: `0x${string}`;
  amount: string;
}

/** Cumulative running total paid to one recipient in an epoch. */
export interface ClearingEntry {
  recipient: `0x${string}`;
  cumulative: string;
}

/** Signed dual-epoch payment body sent to the clearing operator. */
export interface ClearingPayRequest {
  payerState: ClearingState;
  signature: `0x${string}`;
  credits: ClearingCredit[];
  nextSignature: `0x${string}`;
  latest: `0x${string}`;
}

/** Wire payload carried in `PaymentPayload.payload` for the `clearing` scheme. */
export interface ClearingPayload {
  payRequest: ClearingPayRequest;
}

/** Operator countersigned acknowledgement for one state. */
export interface ClearingAck {
  epoch: string;
  account: `0x${string}`;
  cumulativeDebit: string;
  payments: `0x${string}`;
  previous: `0x${string}`;
  payerSignature: `0x${string}`;
  operatorSignature: `0x${string}`;
}

/** Merkle opening proving an entry under a state's payments root. */
export interface ClearingOpening {
  position: number;
  leafCount: number;
  siblings: `0x${string}`[];
}

/** Recipient receipt returned by the operator and forwarded in settlement extra. */
export interface ClearingReceipt {
  recipient: `0x${string}`;
  cumulative: string;
  opening: ClearingOpening;
  entryReceipt: `0x${string}`;
}

/** Decoded binary entry receipt. */
export interface ClearingEntryReceipt {
  state: ClearingState;
  signature: `0x${string}`;
  acknowledgement: `0x${string}`;
  entry: ClearingEntry;
  opening: ClearingOpening;
}

/** Operator answer to a signed payment request. */
export interface ClearingPayResponse {
  requestDigest: `0x${string}`;
  ack: ClearingAck;
  receipts: ClearingReceipt[];
}

/** Single EIP-712 field entry returned by prepare. */
export interface PrepareTypedField {
  name: string;
  type: string;
}

/** EIP-712 domain object returned by prepare. */
export interface PrepareTypedDomain {
  name: string;
  version: string;
  chainId: string;
  verifyingContract: `0x${string}`;
  salt: `0x${string}`;
}

/** EIP-712 typed data returned by prepare. */
export interface PrepareTypedData {
  types: Record<string, PrepareTypedField[]>;
  primaryType: string;
  domain: PrepareTypedDomain;
  message: ClearingState;
}

/** Protocol fee credit quoted by prepare. */
export interface FeeQuote {
  account: `0x${string}`;
  amount: string;
}

/** Payer's latest countersigned state in the current epoch. */
export interface PreviousState {
  cumulativeDebit: string;
  payments: `0x${string}` | null;
  payerSignature: `0x${string}` | null;
  entries: ClearingEntry[];
}

/** Operator response to `POST /v1/payments:prepare`. */
export interface PrepareResponse {
  typedData: PrepareTypedData;
  next: {
    typedData: PrepareTypedData;
  };
  credits: ClearingCredit[];
  fee: FeeQuote | null;
  previous: PreviousState;
  entries: ClearingEntry[];
  spendable: string;
}

/**
 * Checks whether a value is a non-null plain JSON object.
 *
 * @param value - Value to inspect
 * @returns True when `value` is a non-array object
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Asserts that an object contains no keys outside `allowed`.
 *
 * @param obj - Object to check
 * @param allowed - Permitted property names
 * @param context - Context label for error messages
 * @returns Nothing; throws on unknown keys
 */
export function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`clearing: unexpected field in ${context}`);
    }
  }
}

/**
 * Parses a canonical decimal string representing an unsigned 64-bit integer.
 * Refuses JSON numbers, signs, and leading zeros.
 *
 * @param value - Raw JSON value
 * @returns Parsed `bigint` in `[0, 2^64 - 1]`
 */
export function parseU64String(value: unknown): bigint {
  if (typeof value !== "string" || !U64_DECIMAL_RE.test(value)) {
    throw new Error("clearing: expected a decimal u64 string without leading zeros");
  }
  const parsed = BigInt(value);
  if (parsed > CLEARING_MAX_U64) {
    throw new Error("clearing: decimal string exceeds u64");
  }
  return parsed;
}

/**
 * Parses an unsigned 32-bit JSON integer number.
 *
 * @param value - Raw JSON value
 * @returns Non-negative integer in `[0, 2^32 - 1]`
 */
export function parseU32Number(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > CLEARING_MAX_U32
  ) {
    throw new Error("clearing: expected an unsigned 32-bit integer");
  }
  return value;
}

/**
 * Parses a strict EVM address (`0x` + 40 hex chars, all-lower, all-upper, or valid EIP-55).
 * Returns the EIP-55 checksummed form.
 *
 * @param value - Raw JSON value
 * @returns Checksummed EVM address
 */
export function parseStrictAddress(value: unknown): `0x${string}` {
  if (typeof value !== "string" || !ADDRESS_HEX_RE.test(value)) {
    throw new Error("clearing: invalid EVM address");
  }
  const digits = value.slice(2);
  const checksummed = getAddress(value);
  if (digits !== digits.toLowerCase() && digits !== digits.toUpperCase() && checksummed !== value) {
    throw new Error("clearing: address has an invalid EIP-55 checksum");
  }
  return checksummed;
}

/**
 * Parses a 32-byte `0x`-prefixed hex value and normalizes it to lowercase.
 *
 * @param value - Raw JSON value
 * @returns Lowercase 32-byte hex string
 */
export function parseBytes32(value: unknown): `0x${string}` {
  if (typeof value !== "string" || !BYTES32_HEX_RE.test(value)) {
    throw new Error("clearing: expected a 32-byte 0x-prefixed hex value");
  }
  return value.toLowerCase() as `0x${string}`;
}

/**
 * Parses arbitrary even-length `0x`-prefixed hex bytes.
 *
 * @param value - Raw JSON value
 * @returns Lowercase hex string
 */
export function parseHexBytes(value: unknown): `0x${string}` {
  if (typeof value !== "string" || !HEX_BYTES_RE.test(value)) {
    throw new Error("clearing: expected even-length 0x-prefixed hex bytes");
  }
  return value.toLowerCase() as `0x${string}`;
}

/**
 * Validates that a 65-byte ECDSA signature satisfies `v in {27, 28}`, `1 <= r < N`, and `1 <= s <= N/2`.
 *
 * @param signature - Candidate signature hex string
 * @returns Lowercase canonical signature hex string
 */
export function parseCanonicalSignature(signature: unknown): `0x${string}` {
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw new Error("clearing: expected a 65-byte 0x-prefixed signature");
  }
  const bytes = hexToBytes(signature as `0x${string}`);
  validateSignatureBytes(bytes);
  return signature.toLowerCase() as `0x${string}`;
}

/**
 * Validates raw 65-byte ECDSA signature bounds (`v in {27, 28}`, `1 <= r < N`, `1 <= s <= N/2`).
 *
 * @param bytes - 65-byte signature array
 * @returns Nothing; throws on invalid bounds
 */
export function validateSignatureBytes(bytes: Uint8Array): void {
  if (bytes.length !== 65) {
    throw new Error("clearing: signature must be 65 bytes");
  }
  const v = bytes[64];
  if (v !== 27 && v !== 28) {
    throw new Error("clearing: signature v must be 27 or 28");
  }
  let r = 0n;
  let s = 0n;
  for (let i = 0; i < 32; i++) {
    r = (r << 8n) | BigInt(bytes[i]);
    s = (s << 8n) | BigInt(bytes[32 + i]);
  }
  if (r === 0n || r >= SECP256K1_N) {
    throw new Error("clearing: signature r is out of range");
  }
  if (s === 0n || s > SECP256K1_N_HALF) {
    throw new Error("clearing: signature s is out of range or high-s");
  }
}

/**
 * Compares two EVM addresses in raw 20-byte ascending order (lowercase hex order).
 *
 * @param a - First address
 * @param b - Second address
 * @returns Negative if `a < b`, 0 if equal, positive if `a > b`
 */
export function compareAddress(a: `0x${string}`, b: `0x${string}`): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  return al < bl ? -1 : al > bl ? 1 : 0;
}

/**
 * Checks whether an address equals the zero address.
 *
 * @param address - Address to test
 * @returns True when `address` is all zero bytes
 */
export function isZeroAddress(address: `0x${string}`): boolean {
  return address.toLowerCase() === CLEARING_ZERO_ADDRESS;
}

/**
 * Validates and normalizes an operator base URL without trailing slashes, credentials,
 * query parameters, or fragments. Requires `https:` for remote hosts and allows `http:`
 * only for local loopback (`localhost`, `127.0.0.1`, `[::1]`). Returns `""` if invalid.
 *
 * @param url - Raw operator base URL
 * @returns Normalized base URL, or `""` when invalid
 */
export function normalizeOperatorUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.includes("?") || trimmed.includes("#")) {
    return "";
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  const isLoopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  const protocolOk = parsed.protocol === "https:" || (parsed.protocol === "http:" && isLoopback);
  if (!protocolOk || parsed.username !== "" || parsed.password !== "") {
    return "";
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

const STATE_KEYS = new Set(["epoch", "account", "payments", "previous"]);
const CREDIT_KEYS = new Set(["recipient", "amount"]);
const PAY_REQUEST_KEYS = new Set(["payerState", "signature", "credits", "nextSignature", "latest"]);
const PAYLOAD_KEYS = new Set(["payRequest"]);

/**
 * Decodes a strict `ClearingState` object, rejecting unknown fields.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `ClearingState`
 */
export function parseState(raw: unknown): ClearingState {
  if (!isRecord(raw)) {
    throw new Error("clearing: state must be an object");
  }
  assertNoUnknownKeys(raw, STATE_KEYS, "state");
  return {
    epoch: parseU64String(raw.epoch).toString(),
    account: parseStrictAddress(raw.account),
    payments: parseBytes32(raw.payments),
    previous: parseBytes32(raw.previous),
  };
}

/**
 * Decodes a strict `ClearingCredit` object, rejecting unknown fields.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `ClearingCredit`
 */
export function parseCredit(raw: unknown): ClearingCredit {
  if (!isRecord(raw)) {
    throw new Error("clearing: credit must be an object");
  }
  assertNoUnknownKeys(raw, CREDIT_KEYS, "credit");
  return {
    recipient: parseStrictAddress(raw.recipient),
    amount: parseU64String(raw.amount).toString(),
  };
}

/**
 * Decodes a `ClearingEntry` object (`{ recipient, cumulative }`).
 *
 * @param raw - Unknown JSON value
 * @returns Validated `ClearingEntry`
 */
export function parseEntry(raw: unknown): ClearingEntry {
  if (!isRecord(raw)) {
    throw new Error("clearing: entry must be an object");
  }
  return {
    recipient: parseStrictAddress(raw.recipient),
    cumulative: parseU64String(raw.cumulative).toString(),
  };
}

/**
 * Strictly decodes `PaymentPayload.payload` into a `ClearingPayRequest`, rejecting unknown fields.
 *
 * @param raw - `PaymentPayload.payload` object
 * @returns Validated `ClearingPayRequest`
 */
export function decodePayRequestPayload(raw: unknown): ClearingPayRequest {
  if (!isRecord(raw)) {
    throw new Error("clearing: payload must be an object");
  }
  assertNoUnknownKeys(raw, PAYLOAD_KEYS, "payload");
  const req = raw.payRequest;
  if (!isRecord(req)) {
    throw new Error("clearing: payRequest must be an object");
  }
  assertNoUnknownKeys(req, PAY_REQUEST_KEYS, "payRequest");
  if (!Array.isArray(req.credits)) {
    throw new Error("clearing: credits must be an array");
  }
  return {
    payerState: parseState(req.payerState),
    signature: parseCanonicalSignature(req.signature),
    credits: req.credits.map(parseCredit),
    nextSignature: parseCanonicalSignature(req.nextSignature),
    latest: parseBytes32(req.latest),
  };
}

/**
 * Parses a `ClearingOpening` object from JSON.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `ClearingOpening`
 */
export function parseOpening(raw: unknown): ClearingOpening {
  if (!isRecord(raw) || !Array.isArray(raw.siblings)) {
    throw new Error("clearing: opening must be an object with siblings");
  }
  if (raw.siblings.length > CLEARING_MAX_SIBLINGS) {
    throw new Error("clearing: opening has too many siblings");
  }
  return {
    position: parseU32Number(raw.position),
    leafCount: parseU32Number(raw.leafCount),
    siblings: raw.siblings.map(parseBytes32),
  };
}

/**
 * Parses a `ClearingReceipt` object from JSON.
 *
 * @param raw - Unknown JSON value
 * @returns Validated `ClearingReceipt`
 */
export function parseReceipt(raw: unknown): ClearingReceipt {
  if (!isRecord(raw)) {
    throw new Error("clearing: receipt must be an object");
  }
  const entryReceipt = parseHexBytes(raw.entryReceipt);
  if (entryReceipt.length > 2 + CLEARING_MAX_ENTRY_RECEIPT_BYTES * 2) {
    throw new Error("clearing: entry receipt exceeds maximum size");
  }
  return {
    recipient: parseStrictAddress(raw.recipient),
    cumulative: parseU64String(raw.cumulative).toString(),
    opening: parseOpening(raw.opening),
    entryReceipt,
  };
}
