import { buildDomain, CASPER_DOMAIN_TYPES, hashTypedData } from "@casper-ecosystem/casper-eip-712";
import type { UptoPermit2Authorization } from "./types";
import { CASPER_ADDRESS_REGEX } from "./utils";

/**
 * Typed data definitions signed by the payer for the upto scheme.
 * Field order must match the Go SDK exactly.
 */
export const UPTO_PERMIT2_TYPES = {
  PermitWitnessTransferFrom: [
    { name: "permitted", type: "TokenPermissions" },
    { name: "spender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "witness", type: "Witness" },
  ],
  TokenPermissions: [
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
  ],
  Witness: [
    { name: "to", type: "address" },
    { name: "facilitator", type: "address" },
    { name: "validAfter", type: "uint256" },
  ],
};

const CANONICAL_DECIMAL = /^(0|[1-9][0-9]*)$/;
const U64_MAX = 2n ** 64n - 1n;
const U256_MAX = 2n ** 256n - 1n;

/**
 * Parses a canonical decimal string (no sign, no leading zeros, no hex) that fits in a u64.
 *
 * @param s - Decimal string
 * @returns The parsed value
 */
export function parseCanonicalU64(s: string): bigint {
  if (!CANONICAL_DECIMAL.test(s)) {
    throw new Error(`${JSON.stringify(s)} is not a canonical decimal`);
  }
  const v = BigInt(s);
  if (v > U64_MAX) {
    throw new Error(`${JSON.stringify(s)} does not fit in u64`);
  }
  return v;
}

/**
 * Parses a canonical decimal string (no sign, no leading zeros, no hex) that fits in a u256.
 *
 * @param s - Decimal string
 * @returns The parsed value
 */
export function parseCanonicalU256(s: string): bigint {
  if (!CANONICAL_DECIMAL.test(s)) {
    throw new Error(`${JSON.stringify(s)} is not a canonical decimal`);
  }
  const v = BigInt(s);
  if (v > U256_MAX) {
    throw new Error(`${JSON.stringify(s)} does not fit in u256`);
  }
  return v;
}

/**
 * Validates a tagged 33-byte address and returns it as 0x-prefixed hex.
 *
 * @param value - 66-character hex address
 * @returns 0x-prefixed address
 */
function address(value: string): string {
  if (!CASPER_ADDRESS_REGEX.test(value)) {
    throw new Error("expected 33-byte tagged address hex");
  }
  return `0x${value}`;
}

/**
 * Runs a parser and rewraps failures as `invalid <field>: ...`.
 *
 * @param field - Field name for error messages
 * @param parse - Parser to run
 * @returns The parsed value
 */
function field<T>(field: string, parse: () => T): T {
  try {
    return parse();
  } catch (e) {
    throw new Error(`invalid ${field}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Computes the EIP-712 digest of a Permit2 PermitWitnessTransferFrom authorization
 * under the Permit2 domain. The `from` field is not part of the digest.
 *
 * @param network - CAIP-2 network identifier
 * @param permit2Package - Permit2 package hash, 64 hex characters without tag
 * @param auth - Permit2 authorization
 * @returns 32-byte digest
 */
export function buildUptoPermit2Digest(
  network: string,
  permit2Package: string,
  auth: UptoPermit2Authorization,
): Uint8Array {
  const amount = field("permitted.amount", () => parseCanonicalU256(auth.permitted.amount));
  const nonce = field("nonce", () => parseCanonicalU256(auth.nonce));
  const deadline = field("deadline", () => parseCanonicalU64(auth.deadline));
  const validAfter = field("witness.validAfter", () => parseCanonicalU64(auth.witness.validAfter));
  const token = field("permitted.token", () => address(auth.permitted.token));
  const spender = field("spender", () => address(auth.spender));
  const to = field("witness.to", () => address(auth.witness.to));
  const facilitator = field("witness.facilitator", () => address(auth.witness.facilitator));

  const message = {
    permitted: { token, amount },
    spender,
    nonce,
    deadline,
    witness: { to, facilitator, validAfter },
  };
  const domain = buildDomain("Permit2", "1", network, `0x${permit2Package}`);
  return hashTypedData(domain, UPTO_PERMIT2_TYPES, "PermitWitnessTransferFrom", message, {
    domainTypes: CASPER_DOMAIN_TYPES,
  });
}
