import { TronWeb } from "tronweb";
import { CURVE_ORDER } from "./constants";

/**
 * Validate a Base58Check boundary address or exact 20-byte signed address.
 *
 * @param address - Address to validate.
 * @param base58Only - Require the external Base58Check representation.
 * @returns Canonical lowercase 20-byte hex address.
 */
export function normalizeAddress(address: unknown, base58Only = false): `0x${string}` {
  if (typeof address !== "string") throw new Error("invalid_payload");
  if (!base58Only && /^0x[0-9a-fA-F]{40}$/.test(address))
    return address.toLowerCase() as `0x${string}`;
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address) || !TronWeb.isAddress(address))
    throw new Error("invalid_payload");
  const hex = TronWeb.address.toHex(address);
  if (!/^41[0-9a-fA-F]{40}$/.test(hex)) throw new Error("invalid_payload");
  return `0x${hex.slice(2).toLowerCase()}`;
}
/**
 * Convert a validated signed address to the public TRON representation.
 *
 * @param address - Base58Check or 20-byte signed address.
 * @returns Base58Check address.
 */
export function publicAddress(address: string): string {
  return TronWeb.address.fromHex("41" + normalizeAddress(address).slice(2));
}
/**
 * Parse an exact uint256 without coercion, rounding or truncation.
 *
 * @param value - Wire integer string.
 * @param hex - Permit a hexadecimal nonce.
 * @returns Unsigned integer.
 */
export function uint256(value: unknown, hex = false): bigint {
  if (
    typeof value !== "string" ||
    value.length > (hex && value.startsWith("0x") ? 66 : 78) ||
    !(/^[0-9]+$/.test(value) || (hex && /^0x[0-9a-fA-F]+$/.test(value)))
  )
    throw new Error("invalid_payload");
  const n = BigInt(value);
  if (n >= 1n << 256n) throw new Error("invalid_payload");
  return n;
}
/**
 * Validate canonical low-s signatures; only wallet adapters may normalize 0/1.
 *
 * @param signature - 65-byte hexadecimal signature.
 * @param wallet - Allow recovery-bit normalization at the signing boundary.
 * @returns Canonical signature with v=27/28.
 */
export function normalizeSignature(signature: unknown, wallet = true): `0x${string}` {
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature))
    throw new Error("invalid_exact_tron_payload_signature");
  const r = BigInt("0x" + signature.slice(2, 66));
  const s = BigInt("0x" + signature.slice(66, 130));
  let v = parseInt(signature.slice(130), 16);
  if (wallet && (v === 0 || v === 1)) v += 27;
  if (r < 1n || r >= CURVE_ORDER || s < 1n || s > CURVE_ORDER / 2n || (v !== 27 && v !== 28))
    throw new Error("invalid_exact_tron_payload_signature");
  return (signature.slice(0, 130) + v.toString(16)).toLowerCase() as `0x${string}`;
}
/**
 * Normalize a node's display txID without accepting malformed identities.
 *
 * @param value - Original transaction ID.
 * @returns Lowercase, unprefixed 32-byte txID.
 */
export function normalizeTxID(value: string): string {
  const id = value.replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Invalid transaction ID");
  return id;
}
/**
 * Stable representation used to bind stored settlements to their original terms.
 *
 * @param value - JSON-compatible material.
 * @returns Deterministic JSON string.
 */
export function stableJSON(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(stableJSON).join(",") + "]";
  if (value && typeof value === "object")
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map(k => JSON.stringify(k) + ":" + stableJSON((value as Record<string, unknown>)[k]))
        .join(",") +
      "}"
    );
  return JSON.stringify(typeof value === "bigint" ? value.toString() : value);
}

/** Bound an RPC wait without losing the original transaction when the transport hangs.
 *
 * @param operation - Already-started operation.
 * @param timeoutMs - Remaining local waiting budget in milliseconds.
 * @returns Operation result, or a timeout rejection.
 */
export async function withinTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("TRON RPC waiting budget exhausted")),
          Math.max(1, timeoutMs),
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Parse a decoded chain uint256 without accepting rounded numbers or coercible objects.
 *
 * @param value - Decoded contract result.
 * @returns Exact unsigned chain value.
 */
export function chainUint256(value: unknown): bigint {
  if (typeof value === "bigint") return uint256(value.toString());
  if (typeof value === "string") return uint256(value);
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return uint256(String(value));
  throw new Error("chain_read_failed");
}
