/**
 * Signing utilities for x402 Offer/Receipt Extension
 *
 * This module provides:
 * - JCS (JSON Canonicalization Scheme) per RFC 8785
 * - JWS (JSON Web Signature) signing and extraction
 * - EIP-712 typed data signing
 * - Offer/Receipt creation utilities
 * - Signature verification utilities
 *
 * Based on: x402/specs/extensions/extension-offer-and-receipt.md (v1.0) §3
 */

import * as jose from "jose";
import {
  bytesToHex,
  hashTypedData,
  recoverTypedDataAddress,
  type Hex,
  type TypedDataDomain,
} from "viem";
import type {
  JWSSigner,
  OfferPayload,
  ReceiptPayload,
  ResponseHashEncoding,
  ResponseDigestInput,
  SignedOffer,
  SignedReceipt,
  OfferInput,
  ReceiptInput,
} from "./types";
import {
  isJWSSignedOffer,
  isEIP712SignedOffer,
  isJWSSignedReceipt,
  isEIP712SignedReceipt,
  type JWSSignedOffer,
  type EIP712SignedOffer,
  type JWSSignedReceipt,
  type EIP712SignedReceipt,
} from "./types";
import { extractPublicKeyFromKid, importAsymmetricJWK } from "./did";

// ============================================================================
// JCS Canonicalization (RFC 8785)
// ============================================================================

/**
 * Canonicalize a JSON object using JCS (RFC 8785)
 *
 * Produces the same text as ECMAScript `JSON.stringify` with object keys
 * sorted, which is what RFC 8785 specifies:
 * 1. Object keys are sorted by UTF-16 code units
 * 2. No whitespace between tokens
 * 3. Numbers use ECMAScript Number-to-String (e.g. `1e+21`, `-0` → `0`); NaN/Infinity are rejected
 * 4. Strings use `JSON.stringify` escaping (`\b \t \n \f \r \" \\`, other controls as `\u00xx`);
 *    lone surrogates are rejected
 * 5. null, true, false are lowercase literals
 *
 * Like `JSON.stringify`, `toJSON` is honored, boxed primitives are unwrapped,
 * undefined object members are omitted, and undefined or missing array
 * elements become `null`. Values with no JSON representation (top-level
 * undefined, functions, symbols, BigInt) are rejected.
 *
 * @param value - The object to canonicalize
 * @returns The canonicalized JSON string
 */
export function canonicalize(value: unknown): string {
  const result = serializeValue(value, "");
  if (result === undefined) throw new Error("Cannot canonicalize undefined");
  return result;
}

/**
 * Serialize a value to canonical JSON
 *
 * @param value - The value to serialize
 * @param key - The property key or array index holding the value (passed to `toJSON`)
 * @returns The serialized string, or undefined when the value is undefined
 */
function serializeValue(value: unknown, key: string): string | undefined {
  if (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { toJSON?: unknown }).toJSON === "function"
  ) {
    value = (value as { toJSON: (key: string) => unknown }).toJSON(key);
  }
  if (value instanceof Number || value instanceof String || value instanceof Boolean) {
    value = value.valueOf();
  }

  if (value === undefined) return undefined;
  if (value === null) return "null";

  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "number") return serializeNumber(value as number);
  if (type === "string") return serializeString(value as string);
  if (Array.isArray(value)) return serializeArray(value);
  if (type === "object" && !(value instanceof BigInt)) {
    return serializeObject(value as Record<string, unknown>);
  }

  throw new Error(`Cannot canonicalize value of type ${type}`);
}

/**
 * Serialize a number to canonical JSON
 *
 * @param num - The number to serialize
 * @returns The serialized string
 */
function serializeNumber(num: number): string {
  if (!Number.isFinite(num)) throw new Error("Cannot canonicalize Infinity or NaN");
  if (Object.is(num, -0)) return "0";
  return String(num);
}

/**
 * Serialize a string to canonical JSON
 *
 * @param str - The string to serialize
 * @returns The serialized string with proper escaping
 */
function serializeString(str: string): string {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      throw new Error(`Cannot canonicalize lone surrogate at index ${i}`);
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`Cannot canonicalize lone surrogate at index ${i}`);
    }
  }
  return JSON.stringify(str);
}

/**
 * Serialize an array to canonical JSON
 *
 * @param arr - The array to serialize
 * @returns The serialized string
 */
function serializeArray(arr: unknown[]): string {
  const items: string[] = [];
  for (let i = 0; i < arr.length; i++) {
    items.push(serializeValue(arr[i], String(i)) ?? "null");
  }
  return "[" + items.join(",") + "]";
}

/**
 * Serialize an object to canonical JSON with sorted keys
 *
 * @param obj - The object to serialize
 * @returns The serialized string with sorted keys
 */
function serializeObject(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    const value = serializeValue(obj[key], key);
    if (value !== undefined) {
      pairs.push(serializeString(key) + ":" + value);
    }
  }
  return "{" + pairs.join(",") + "}";
}

/**
 * Hash a canonicalized object using SHA-256
 *
 * @param obj - The object to hash
 * @returns The SHA-256 hash as Uint8Array
 */
export async function hashCanonical(obj: unknown): Promise<Uint8Array> {
  const canonical = canonicalize(obj);
  const data = new TextEncoder().encode(canonical);
  const hashBuffer = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  return new Uint8Array(hashBuffer);
}

/**
 * Get canonical bytes of an object (UTF-8 encoded)
 *
 * @param obj - The object to encode
 * @returns The UTF-8 encoded canonical JSON
 */
export function getCanonicalBytes(obj: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalize(obj));
}

// ============================================================================
// JWS Signing (§3.3)
// ============================================================================

/**
 * Create a JWS Compact Serialization from a payload
 *
 * Assembles the full JWS structure (header.payload.signature) using the
 * signer's algorithm and kid. The signer only needs to sign bytes and
 * return the base64url-encoded signature.
 *
 * @param payload - The payload object to sign
 * @param signer - The JWS signer
 * @returns The JWS compact serialization string
 */
export async function createJWS<T extends object>(payload: T, signer: JWSSigner): Promise<string> {
  if (signer.jwk) assertPublicJWK(signer.jwk);
  const headerObj = signer.jwk
    ? { alg: signer.algorithm, kid: signer.kid, jwk: signer.jwk }
    : { alg: signer.algorithm, kid: signer.kid };
  const headerB64 = jose.base64url.encode(new TextEncoder().encode(JSON.stringify(headerObj)));
  const canonical = canonicalize(payload);
  const payloadB64 = jose.base64url.encode(new TextEncoder().encode(canonical));
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signatureB64 = await signer.sign(signingInput);
  return `${headerB64}.${payloadB64}.${signatureB64}`;
}

/**
 * Extract JWS header without verification
 *
 * @param jws - The JWS compact serialization string
 * @returns The decoded header object
 */
export function extractJWSHeader(jws: string): { alg: string; kid?: string; jwk?: jose.JWK } {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWS format");
  const headerJson = jose.base64url.decode(parts[0]);
  return JSON.parse(new TextDecoder().decode(headerJson));
}

/**
 * Extract JWS payload
 *
 * Note: This extracts the payload without verifying the signature or
 * checking signer authorization. Signature verification requires resolving
 * key bindings (did:web documents, attestations, etc.) which is outside
 * the scope of x402 client utilities.
 *
 * @param jws - The JWS compact serialization string
 * @returns The decoded payload
 */
export function extractJWSPayload<T>(jws: string): T {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWS format");
  const payloadJson = jose.base64url.decode(parts[1]);
  return JSON.parse(new TextDecoder().decode(payloadJson));
}

// ============================================================================
// EIP-712 Domain Configuration (§3.2)
// ============================================================================

/**
 * Create EIP-712 domain for offer signing
 *
 * @returns The EIP-712 domain object
 */
export function createOfferDomain(): TypedDataDomain {
  return { name: "x402 offer", version: "1", chainId: 1 };
}

/**
 * Create EIP-712 domain for receipt signing
 *
 * @param version - Receipt payload version
 * @returns The EIP-712 domain object
 */
export function createReceiptDomain(version = 1): TypedDataDomain {
  if (version !== 1 && version !== 2) throw new Error("Unsupported receipt version");
  return { name: "x402 receipt", version: String(version), chainId: 1 };
}

/**
 * EIP-712 types for Offer (§4.3)
 */
export const OFFER_TYPES = {
  Offer: [
    { name: "version", type: "uint256" },
    { name: "resourceUrl", type: "string" },
    { name: "scheme", type: "string" },
    { name: "network", type: "string" },
    { name: "asset", type: "string" },
    { name: "payTo", type: "string" },
    { name: "amount", type: "string" },
    { name: "validUntil", type: "uint256" },
  ],
};

/**
 * EIP-712 types for Receipt payload version 1 (§5.3)
 */
export const RECEIPT_TYPES = {
  Receipt: [
    { name: "version", type: "uint256" },
    { name: "network", type: "string" },
    { name: "resourceUrl", type: "string" },
    { name: "payer", type: "string" },
    { name: "issuedAt", type: "uint256" },
    { name: "transaction", type: "string" },
  ],
};

/**
 * EIP-712 types for Receipt payload version 2 (§5.3)
 *
 * Adds the optional delivery-binding fields. Unused fields are the empty
 * string, mirroring the `transaction` convention (§5.3).
 */
export const RECEIPT_TYPES_V2 = {
  Receipt: [
    ...RECEIPT_TYPES.Receipt,
    { name: "contentHash", type: "string" },
    { name: "contentHashAlg", type: "string" },
    { name: "contentHashEncoding", type: "string" },
    { name: "requestHash", type: "string" },
    { name: "amount", type: "string" },
  ],
};

/**
 * Select the canonical EIP-712 Receipt types for a payload version (§5.5).
 *
 * @param version - The receipt payload version
 * @returns The EIP-712 types for that version
 */
export function receiptTypesForVersion(version: number): typeof RECEIPT_TYPES {
  if (version === 1) return RECEIPT_TYPES;
  if (version === 2) return RECEIPT_TYPES_V2;
  throw new Error("Unsupported receipt version");
}

// ============================================================================
// Response Digest (Delivery Binding, §5.6)
// ============================================================================

/**
 * Compute the SHA-256 of some bytes as a 0x-prefixed hex string.
 *
 * @param data - The bytes to hash
 * @returns The 0x-prefixed lowercase hex digest
 */
async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Hash a delivered response body for a delivery receipt (§5.6).
 *
 * - "raw" hashes the exact bytes (strings are UTF-8 encoded).
 * - "jcs" hashes the RFC 8785 canonical form of a JSON value, so the receipt
 *   stays verifiable even after the raw bytes are parsed and re-serialized.
 *
 * @param body - The response body (string/bytes for "raw", JSON value for "jcs")
 * @param encoding - The hash encoding; defaults to "jcs" for JSON values, else "raw"
 * @returns The 0x-prefixed sha256 digest and the encoding actually used
 */
export async function hashResponseBody(
  body: ResponseDigestInput["body"],
  encoding?: ResponseHashEncoding,
): Promise<{ hash: string; encoding: ResponseHashEncoding }> {
  const isBytes = body instanceof Uint8Array;
  const isString = typeof body === "string";
  const enc: ResponseHashEncoding = encoding ?? (isBytes || isString ? "raw" : "jcs");
  if (enc !== "raw" && enc !== "jcs") {
    throw new TypeError("Unsupported response hash encoding");
  }

  let bytes: Uint8Array;
  if (enc === "jcs") {
    assertJsonValue(body);
    bytes = getCanonicalBytes(body);
  } else if (isBytes) {
    bytes = body;
  } else if (isString) {
    bytes = new TextEncoder().encode(body);
  } else {
    throw new TypeError("raw response hashing requires a string or Uint8Array");
  }
  return { hash: await sha256Hex(bytes), encoding: enc };
}

/**
 * Reject values that JSON serialization could omit, coerce or silently round.
 *
 * @param value - Parsed response data
 */
function assertJsonValue(value: unknown): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new TypeError("Represent large response integers as JSON strings, or use raw bytes");
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item);
    return;
  }
  if (
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) {
    for (const item of Object.values(value)) assertJsonValue(item);
    return;
  }
  throw new TypeError("JCS response hashing requires parsed JSON values");
}

const digestPattern = /^0x[0-9a-f]{64}$/;
const amountPattern = /^(0|[1-9][0-9]*)$/;

/**
 * Check the signed field set before interpreting optional bindings (§5.2.1).
 *
 * @param payload - Receipt to validate
 * @param format - Optional fields use empty strings only in EIP-712
 */
function validateReceiptBindings(
  payload: Omit<ReceiptPayload, "transaction">,
  format: "jws" | "eip712",
): void {
  if (payload.version === 1) {
    if (
      ["contentHash", "contentHashAlg", "contentHashEncoding", "requestHash", "amount"].some(
        key => key in payload,
      )
    ) {
      throw new Error("Unexpected v2 fields on v1 receipt");
    }
    return;
  }
  if (payload.version !== 2) throw new Error("Unsupported receipt version");
  const { contentHash, contentHashAlg, contentHashEncoding, requestHash, amount } = payload;
  if (
    typeof contentHash !== "string" ||
    !digestPattern.test(contentHash) ||
    contentHashAlg !== "sha256" ||
    (contentHashEncoding !== "raw" && contentHashEncoding !== "jcs")
  ) {
    throw new Error("Invalid receipt content binding");
  }
  const absent = format === "jws" ? undefined : "";
  if (
    requestHash !== absent &&
    (typeof requestHash !== "string" || !digestPattern.test(requestHash))
  ) {
    throw new Error("Invalid receipt request hash");
  }
  if (amount !== absent && (typeof amount !== "string" || !amountPattern.test(amount))) {
    throw new Error("Invalid receipt amount");
  }
}

// ============================================================================
// EIP-712 Payload Preparation
// ============================================================================

/**
 * Prepare offer payload for EIP-712 signing
 *
 * @param payload - The offer payload
 * @returns The prepared message object for EIP-712
 */
export function prepareOfferForEIP712(payload: OfferPayload): {
  version: bigint;
  resourceUrl: string;
  scheme: string;
  network: string;
  asset: string;
  payTo: string;
  amount: string;
  validUntil: bigint;
} {
  return {
    version: BigInt(payload.version),
    resourceUrl: payload.resourceUrl,
    scheme: payload.scheme,
    network: payload.network,
    asset: payload.asset,
    payTo: payload.payTo,
    amount: payload.amount,
    validUntil: BigInt(payload.validUntil),
  };
}

/**
 * Prepare receipt payload for EIP-712 signing
 *
 * @param payload - The receipt payload
 * @returns The prepared message object for EIP-712
 */
export function prepareReceiptForEIP712(payload: ReceiptPayload) {
  validateReceiptBindings(payload, "eip712");
  const message = {
    version: BigInt(payload.version),
    network: payload.network,
    resourceUrl: payload.resourceUrl,
    payer: payload.payer,
    issuedAt: BigInt(payload.issuedAt),
    transaction: payload.transaction,
  };
  if (payload.version === 1) return message;
  const { contentHash, contentHashAlg, contentHashEncoding, requestHash, amount } = payload;
  return { ...message, contentHash, contentHashAlg, contentHashEncoding, requestHash, amount };
}

// ============================================================================
// EIP-712 Hashing
// ============================================================================

/**
 * Hash offer typed data for EIP-712
 *
 * @param payload - The offer payload
 * @returns The EIP-712 hash
 */
export function hashOfferTypedData(payload: OfferPayload): Hex {
  return hashTypedData({
    domain: createOfferDomain(),
    types: OFFER_TYPES,
    primaryType: "Offer",
    message: prepareOfferForEIP712(payload),
  });
}

/**
 * Use one version selection for hashing, signing and signer recovery.
 *
 * @param payload - Receipt fields exactly as signed
 * @returns EIP-712 typed data for the receipt version
 */
function receiptTypedData(payload: ReceiptPayload) {
  return {
    domain: createReceiptDomain(payload.version),
    types: receiptTypesForVersion(payload.version),
    primaryType: "Receipt" as const,
    message: prepareReceiptForEIP712(payload),
  };
}

/**
 * Hash receipt typed data for EIP-712
 *
 * @param payload - The receipt payload
 * @returns The EIP-712 hash
 */
export function hashReceiptTypedData(payload: ReceiptPayload): Hex {
  return hashTypedData(receiptTypedData(payload));
}

// ============================================================================
// EIP-712 Signing
// ============================================================================

/**
 * Function type for signing EIP-712 typed data
 */
export type SignTypedDataFn = (params: {
  domain: TypedDataDomain;
  types: Record<string, Array<{ name: string; type: string }>>;
  primaryType: string;
  message: Record<string, unknown>;
}) => Promise<Hex>;

/**
 * Sign an offer using EIP-712
 *
 * @param payload - The offer payload
 * @param signTypedData - The signing function
 * @returns The signature hex string
 */
export async function signOfferEIP712(
  payload: OfferPayload,
  signTypedData: SignTypedDataFn,
): Promise<Hex> {
  return signTypedData({
    domain: createOfferDomain(),
    types: OFFER_TYPES,
    primaryType: "Offer",
    message: prepareOfferForEIP712(payload) as unknown as Record<string, unknown>,
  });
}

/**
 * Sign a receipt using EIP-712
 *
 * @param payload - The receipt payload
 * @param signTypedData - The signing function
 * @returns The signature hex string
 */
export async function signReceiptEIP712(
  payload: ReceiptPayload,
  signTypedData: SignTypedDataFn,
): Promise<Hex> {
  return signTypedData(receiptTypedData(payload));
}

// ============================================================================
// Network Utilities
// ============================================================================

/**
 * Extract chain ID from an EIP-155 network string (strict format)
 *
 * @param network - The network string in "eip155:<chainId>" format
 * @returns The chain ID number
 * @throws Error if network is not in "eip155:<chainId>" format
 */
export function extractEIP155ChainId(network: string): number {
  const match = network.match(/^eip155:(\d+)$/);
  if (!match) {
    throw new Error(`Invalid network format: ${network}. Expected "eip155:<chainId>"`);
  }
  return parseInt(match[1], 10);
}

/**
 * V1 EVM network name to chain ID mapping
 * Based on x402 v1 protocol network identifiers
 */
const V1_EVM_NETWORK_CHAIN_IDS: Record<string, number> = {
  ethereum: 1,
  sepolia: 11155111,
  abstract: 2741,
  "abstract-testnet": 11124,
  "base-sepolia": 84532,
  base: 8453,
  "avalanche-fuji": 43113,
  avalanche: 43114,
  iotex: 4689,
  sei: 1329,
  "sei-testnet": 1328,
  polygon: 137,
  "polygon-amoy": 80002,
  peaq: 3338,
  story: 1514,
  educhain: 41923,
  "skale-base-sepolia": 324705682,
};

/**
 * V1 Solana network name to CAIP-2 mapping
 */
const V1_SOLANA_NETWORKS: Record<string, string> = {
  solana: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "solana-devnet": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  "solana-testnet": "solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z",
};

/**
 * Convert a network string to CAIP-2 format
 *
 * Handles both CAIP-2 format and legacy x402 v1 network strings:
 * - CAIP-2: "eip155:8453" → "eip155:8453" (passed through)
 * - V1 EVM: "base" → "eip155:8453", "base-sepolia" → "eip155:84532"
 * - V1 Solana: "solana" → "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
 *
 * @param network - The network string to convert
 * @returns The CAIP-2 formatted network string
 * @throws Error if network is not a recognized v1 identifier or CAIP-2 format
 */
export function convertNetworkStringToCAIP2(network: string): string {
  // Already CAIP-2 format
  if (network.includes(":")) return network;

  // Check V1 EVM networks
  const chainId = V1_EVM_NETWORK_CHAIN_IDS[network.toLowerCase()];
  if (chainId !== undefined) {
    return `eip155:${chainId}`;
  }

  // Check V1 Solana networks
  const solanaNetwork = V1_SOLANA_NETWORKS[network.toLowerCase()];
  if (solanaNetwork) {
    return solanaNetwork;
  }

  throw new Error(
    `Unknown network identifier: "${network}". Expected CAIP-2 format (e.g., "eip155:8453") or v1 name (e.g., "base", "solana").`,
  );
}

/**
 * Extract chain ID from a CAIP-2 network string (EVM only)
 *
 * @param network - The CAIP-2 network string
 * @returns Chain ID number, or undefined for non-EVM networks
 */
export function extractChainIdFromCAIP2(network: string): number | undefined {
  const [namespace, reference] = network.split(":");
  if (namespace === "eip155" && reference) {
    const chainId = parseInt(reference, 10);
    return isNaN(chainId) ? undefined : chainId;
  }
  return undefined;
}

// ============================================================================
// Offer Creation (§4)
// ============================================================================

/** Default offer validity in seconds (matches x402ResourceServer.ts) */
const DEFAULT_MAX_TIMEOUT_SECONDS = 300;

/** Current extension version */
const EXTENSION_VERSION = 1;

/**
 * Create an offer payload from input
 *
 * @param resourceUrl - The resource URL being paid for
 * @param input - The offer input parameters
 * @returns The offer payload
 */
function createOfferPayload(resourceUrl: string, input: OfferInput): OfferPayload {
  const now = Math.floor(Date.now() / 1000);
  const offerValiditySeconds = input.offerValiditySeconds ?? DEFAULT_MAX_TIMEOUT_SECONDS;

  return {
    version: EXTENSION_VERSION,
    resourceUrl,
    scheme: input.scheme,
    network: input.network,
    asset: input.asset,
    payTo: input.payTo,
    amount: input.amount,
    validUntil: now + offerValiditySeconds,
  };
}

/**
 * Create a signed offer using JWS
 *
 * @param resourceUrl - The resource URL being paid for
 * @param input - The offer input parameters
 * @param signer - The JWS signer
 * @returns The signed offer with JWS format
 */
export async function createOfferJWS(
  resourceUrl: string,
  input: OfferInput,
  signer: JWSSigner,
): Promise<JWSSignedOffer> {
  const payload = createOfferPayload(resourceUrl, input);
  const jws = await createJWS(payload, signer);
  return {
    format: "jws",
    acceptIndex: input.acceptIndex,
    signature: jws,
  };
}

/**
 * Create a signed offer using EIP-712
 *
 * @param resourceUrl - The resource URL being paid for
 * @param input - The offer input parameters
 * @param signTypedData - The signing function
 * @returns The signed offer with EIP-712 format
 */
export async function createOfferEIP712(
  resourceUrl: string,
  input: OfferInput,
  signTypedData: SignTypedDataFn,
): Promise<EIP712SignedOffer> {
  const payload = createOfferPayload(resourceUrl, input);
  const signature = await signOfferEIP712(payload, signTypedData);
  return {
    format: "eip712",
    acceptIndex: input.acceptIndex,
    payload,
    signature,
  };
}

/**
 * Extract offer payload
 *
 * Note: This extracts the payload without verifying the signature or
 * checking signer authorization. Signer authorization requires resolving
 * key bindings (did:web documents, attestations, etc.) which is outside
 * the scope of x402 client utilities. See spec §4.5.1.
 *
 * @param offer - The signed offer
 * @returns The offer payload
 */
export function extractOfferPayload(offer: SignedOffer): OfferPayload {
  if (isJWSSignedOffer(offer)) {
    return extractJWSPayload<OfferPayload>(offer.signature);
  } else if (isEIP712SignedOffer(offer)) {
    return offer.payload;
  }
  throw new Error(`Unknown offer format: ${(offer as SignedOffer).format}`);
}

// ============================================================================
// Receipt Creation (§5)
// ============================================================================

/**
 * Build the common receipt fields. EIP-712 requires placeholders for optional strings.
 *
 * @param input - Receipt data from the issuer
 * @returns A v1 receipt unless the issuer supplied response content
 */
async function createReceiptPayload(input: ReceiptInput): Promise<ReceiptPayload> {
  const payload: ReceiptPayload = {
    version: EXTENSION_VERSION,
    network: input.network,
    resourceUrl: input.resourceUrl,
    payer: input.payer,
    issuedAt: Math.floor(Date.now() / 1000),
    transaction: input.transaction ?? "",
  };
  if (!input.response) return payload;

  const { body, encoding, requestBody, amount } = input.response;
  if (requestBody !== undefined && !(requestBody instanceof Uint8Array)) {
    throw new TypeError("Request binding requires original bytes");
  }
  const [content, requestHash] = await Promise.all([
    hashResponseBody(body, encoding),
    requestBody === undefined ? "" : sha256Hex(requestBody),
  ]);
  return {
    ...payload,
    version: 2,
    contentHash: content.hash,
    contentHashAlg: "sha256",
    contentHashEncoding: content.encoding,
    requestHash,
    amount: amount ?? "",
  };
}

/**
 * Create a signed receipt using JWS
 *
 * @param input - The receipt input parameters
 * @param signer - The JWS signer
 * @returns The signed receipt with JWS format
 */
export async function createReceiptJWS(
  input: ReceiptInput,
  signer: JWSSigner,
): Promise<JWSSignedReceipt> {
  const { transaction, requestHash, amount, ...fields } = await createReceiptPayload(input);
  const payload = {
    ...fields,
    ...(transaction && { transaction }),
    ...(requestHash && { requestHash }),
    ...(amount && { amount }),
  };
  validateReceiptBindings(payload, "jws");
  const jws = await createJWS(payload, signer);
  return { format: "jws", signature: jws };
}

/**
 * Create a signed receipt using EIP-712
 *
 * @param input - The receipt input parameters
 * @param signTypedData - The signing function
 * @returns The signed receipt with EIP-712 format
 */
export async function createReceiptEIP712(
  input: ReceiptInput,
  signTypedData: SignTypedDataFn,
): Promise<EIP712SignedReceipt> {
  const payload = await createReceiptPayload(input);
  const signature = await signReceiptEIP712(payload, signTypedData);
  return { format: "eip712", payload, signature };
}

/**
 * Extract receipt payload
 *
 * Note: This extracts the payload without verifying the signature or
 * checking signer authorization. Signer authorization requires resolving
 * key bindings (did:web documents, attestations, etc.) which is outside
 * the scope of x402 client utilities. See spec §5.5.
 *
 * @param receipt - The signed receipt
 * @returns The receipt payload
 */
export function extractReceiptPayload(receipt: SignedReceipt): ReceiptPayload {
  if (isJWSSignedReceipt(receipt)) {
    return extractJWSPayload<ReceiptPayload>(receipt.signature);
  } else if (isEIP712SignedReceipt(receipt)) {
    return receipt.payload;
  }
  throw new Error(`Unknown receipt format: ${(receipt as SignedReceipt).format}`);
}

// ============================================================================
// Signature Verification
// ============================================================================

/**
 * Result of EIP-712 signature verification
 */
export interface EIP712VerificationResult<T> {
  signer: Hex;
  payload: T;
}

/**
 * Verify an EIP-712 signed offer and recover the signer address.
 * Does NOT verify signer authorization for the resourceUrl - see spec §4.5.1.
 *
 * @param offer - The EIP-712 signed offer
 * @returns The recovered signer address and payload
 */
export async function verifyOfferSignatureEIP712(
  offer: EIP712SignedOffer,
): Promise<EIP712VerificationResult<OfferPayload>> {
  if (offer.format !== "eip712") {
    throw new Error(`Expected eip712 format, got ${offer.format}`);
  }
  if (!offer.payload || !("scheme" in offer.payload)) {
    throw new Error("Invalid offer: missing or malformed payload");
  }

  const signer = await recoverTypedDataAddress({
    domain: createOfferDomain(),
    types: OFFER_TYPES,
    primaryType: "Offer",
    message: prepareOfferForEIP712(offer.payload),
    signature: offer.signature as Hex,
  });

  return { signer, payload: offer.payload };
}

/**
 * Verify an EIP-712 signed receipt and recover the signer address.
 * Does NOT verify signer authorization for the resourceUrl - see spec §4.5.1.
 *
 * @param receipt - The EIP-712 signed receipt
 * @returns The recovered signer address and payload
 */
export async function verifyReceiptSignatureEIP712(
  receipt: EIP712SignedReceipt,
): Promise<EIP712VerificationResult<ReceiptPayload>> {
  if (receipt.format !== "eip712") {
    throw new Error(`Expected eip712 format, got ${receipt.format}`);
  }
  if (!receipt.payload || !("payer" in receipt.payload)) {
    throw new Error("Invalid receipt: missing or malformed payload");
  }

  const signer = await recoverTypedDataAddress({
    ...receiptTypedData(receipt.payload),
    signature: receipt.signature as Hex,
  });

  return { signer, payload: receipt.payload };
}

/**
 * Result of JWS verification that may use the header `jwk`
 */
export interface JWSVerificationResult<T> {
  payload: T;
  /**
   * RFC 7638 thumbprint (SHA-256, base64url) of the key that verified the signature.
   * Establish signer authorization (§4.5.1) for this key, never for the `kid` string.
   */
  keyThumbprint: string;
}

/**
 * Verify a JWS signed offer.
 * Does NOT verify signer authorization for the resourceUrl - see spec §4.5.1.
 * If no publicKey provided, extracts from kid (supports did:key, did:jwk, did:web).
 * A header `jwk` must match the key used, by RFC 7638 thumbprint (§4.5 step 4).
 *
 * @param offer - The JWS signed offer
 * @param publicKey - Optional public key (JWK or KeyLike). If not provided, extracted from kid.
 *   A CryptoKey must be extractable when the header has a `jwk`, to compute its thumbprint.
 * @returns The verified payload
 */
export async function verifyOfferSignatureJWS(
  offer: JWSSignedOffer,
  publicKey?: jose.KeyLike | jose.JWK,
): Promise<OfferPayload> {
  if (offer.format !== "jws") {
    throw new Error(`Expected jws format, got ${offer.format}`);
  }
  const { payload } = await verifyJWS<OfferPayload>(offer.signature, publicKey, false);
  return payload;
}

/**
 * Verify a JWS signed receipt.
 * Does NOT verify signer authorization for the resourceUrl - see spec §4.5.1.
 * If no publicKey provided, extracts from kid (supports did:key, did:jwk, did:web).
 * A header `jwk` must match the key used, by RFC 7638 thumbprint (§5.5 step 4).
 *
 * @param receipt - The JWS signed receipt
 * @param publicKey - Optional public key (JWK or KeyLike). If not provided, extracted from kid.
 *   A CryptoKey must be extractable when the header has a `jwk`, to compute its thumbprint.
 * @returns The verified payload
 */
export async function verifyReceiptSignatureJWS(
  receipt: JWSSignedReceipt,
  publicKey?: jose.KeyLike | jose.JWK,
): Promise<ReceiptPayload> {
  if (receipt.format !== "jws") {
    throw new Error(`Expected jws format, got ${receipt.format}`);
  }
  const { payload } = await verifyJWS<ReceiptPayload>(receipt.signature, publicKey, false);
  validateReceiptBindings(payload, "jws");
  return payload;
}

/**
 * Verify a JWS signed offer with the header `jwk` when present, without resolving `kid`
 * (§4.5 step 4). Without a header `jwk`, the key is extracted from kid.
 * Does NOT verify signer authorization: `kid` may not have been resolved, so establish
 * authorization for the returned keyThumbprint, never for the `kid` string - see spec §4.5.1.
 *
 * @param offer - The JWS signed offer
 * @returns The verified payload and the thumbprint of the key that verified it
 */
export async function verifyOfferSignatureJWSWithHeaderJwk(
  offer: JWSSignedOffer,
): Promise<JWSVerificationResult<OfferPayload>> {
  if (offer.format !== "jws") {
    throw new Error(`Expected jws format, got ${offer.format}`);
  }
  return verifyJWS<OfferPayload>(offer.signature, undefined, true);
}

/**
 * Verify a JWS signed receipt with the header `jwk` when present, without resolving `kid`
 * (§5.5 step 4). Without a header `jwk`, the key is extracted from kid.
 * Does NOT verify signer authorization: `kid` may not have been resolved, so establish
 * authorization for the returned keyThumbprint, never for the `kid` string - see spec §4.5.1.
 *
 * @param receipt - The JWS signed receipt
 * @returns The verified payload and the thumbprint of the key that verified it
 */
export async function verifyReceiptSignatureJWSWithHeaderJwk(
  receipt: JWSSignedReceipt,
): Promise<JWSVerificationResult<ReceiptPayload>> {
  if (receipt.format !== "jws") {
    throw new Error(`Expected jws format, got ${receipt.format}`);
  }
  const result = await verifyJWS<ReceiptPayload>(receipt.signature, undefined, true);
  validateReceiptBindings(result.payload, "jws");
  return result;
}

/**
 * Verify a JWS and report the thumbprint of the key that verified it
 *
 * Key selection: a provided key, else the header `jwk` when useHeaderJwk is set, else the key
 * extracted from kid. A header `jwk` is rejected if it carries private key material, and must
 * match a provided or kid-extracted key by RFC 7638 thumbprint.
 *
 * @param jws - The JWS compact serialization string
 * @param providedKey - Optional explicit public key
 * @param useHeaderJwk - Use the header `jwk` instead of resolving kid
 * @returns The verified payload and key thumbprint
 */
async function verifyJWS<T>(
  jws: string,
  providedKey: jose.KeyLike | jose.JWK | undefined,
  useHeaderJwk: boolean,
): Promise<JWSVerificationResult<T>> {
  const header = extractJWSHeader(jws);
  if (header.jwk !== undefined) assertPublicJWK(header.jwk);

  const headerThumbprint = header.jwk ? await jose.calculateJwkThumbprint(header.jwk) : undefined;

  let key: jose.KeyLike;
  let keyThumbprint = "";
  if (!providedKey && useHeaderJwk && header.jwk && headerThumbprint) {
    key = await importAsymmetricJWK(header.jwk, header.alg);
    keyThumbprint = headerThumbprint;
  } else {
    if (providedKey) {
      key = "kty" in providedKey ? await importAsymmetricJWK(providedKey) : providedKey;
    } else if (header.kid) {
      key = await extractPublicKeyFromKid(header.kid);
    } else {
      throw new Error("No public key provided and JWS header missing kid");
    }
    if (headerThumbprint || useHeaderJwk) {
      if ("extractable" in key && !key.extractable) {
        throw new Error("publicKey must be extractable to compare it with the JWS header jwk");
      }
      keyThumbprint = await jose.calculateJwkThumbprint(await jose.exportJWK(key));
    }
    if (headerThumbprint && headerThumbprint !== keyThumbprint) {
      throw new Error("JWS header jwk does not match the verification key");
    }
  }

  const { payload } = await jose.compactVerify(jws, key);
  return { payload: JSON.parse(new TextDecoder().decode(payload)) as T, keyThumbprint };
}

/**
 * Reject a JWK that carries private (`d`) or symmetric (`k`) key material
 *
 * @param jwk - The JWK to check
 */
function assertPublicJWK(jwk: jose.JWK): void {
  if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
    throw new Error("jwk must be a JSON object");
  }
  if ("d" in jwk || "k" in jwk) {
    throw new Error("jwk must not contain private or symmetric key material");
  }
}
