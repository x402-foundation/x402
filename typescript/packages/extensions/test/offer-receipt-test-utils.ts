/**
 * Test utilities for x402 Offer/Receipt Extension
 *
 * These are convenience functions for testing only.
 * Production implementations should use HSM, TPM, or secure key management.
 */

import * as jose from "jose";
import { secp256k1 } from "@noble/curves/secp256k1";
import { base58 } from "@scure/base";
import type { JWSSigner } from "../src/offer-receipt/types";

// ============================================================================
// P-256 (ES256) Utilities - Clean Web Crypto implementation
// ============================================================================

/**
 * Create an ES256 (P-256) JWS signer from a CryptoKey (FOR TESTING ONLY)
 *
 * The signer's sign() function returns ONLY the raw base64url-encoded signature.
 * The library's createJWS function is responsible for assembling the
 * full JWS compact serialization (header.payload.signature).
 *
 * @param privateKey - The CryptoKey private key (P-256)
 * @param kid - The key identifier
 * @returns A JWS signer
 */
export function createES256Signer(privateKey: CryptoKey, kid: string): JWSSigner {
  return {
    kid,
    algorithm: "ES256",
    format: "jws",
    sign: async (signingInput: Uint8Array): Promise<string> => {
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        privateKey,
        signingInput,
      );
      return jose.base64url.encode(new Uint8Array(signature));
    },
  };
}

/**
 * Generate a P-256 (ES256) key pair for testing
 *
 * Returns both the CryptoKey (for signing) and JWK (for verification).
 *
 * @returns Promise resolving to privateKey CryptoKey and publicKey JWK
 */
export async function generateES256KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyJWK: jose.JWK;
}> {
  const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);

  const publicKeyJWK = await crypto.subtle.exportKey("jwk", keyPair.publicKey);

  return {
    privateKey: keyPair.privateKey,
    publicKeyJWK,
  };
}

// ============================================================================
// secp256k1 (ES256K) Utilities - For EVM-compatible testing
// ============================================================================

/**
 * SHA-256 hash using Web Crypto API
 *
 * @param data - The data to hash
 * @returns The SHA-256 hash as Uint8Array
 */
async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(hashBuffer);
}

/**
 * Create an ES256K (secp256k1) JWS signer from a JWK (FOR TESTING ONLY)
 *
 * @param jwk - The JWK private key
 * @param kid - The key identifier
 * @returns A JWS signer
 */
export async function createES256KSigner(jwk: jose.JWK, kid: string): Promise<JWSSigner> {
  if (jwk.crv !== "secp256k1") {
    throw new Error(`Unsupported curve: ${jwk.crv}. Use createJWSSigner for P-256.`);
  }
  if (!jwk.d) {
    throw new Error("JWK must contain private key (d parameter)");
  }

  const privateKeyBytes = jose.base64url.decode(jwk.d);

  return {
    kid,
    algorithm: "ES256K",
    format: "jws",
    sign: async (signingInput: Uint8Array): Promise<string> => {
      const hash = await sha256(signingInput);
      const signature = secp256k1.sign(hash, privateKeyBytes);

      // JWS uses concatenated r || s format (not DER)
      const r = signature.r.toString(16).padStart(64, "0");
      const s = signature.s.toString(16).padStart(64, "0");
      const sigBytes = new Uint8Array(64);
      for (let i = 0; i < 32; i++) {
        sigBytes[i] = parseInt(r.slice(i * 2, i * 2 + 2), 16);
        sigBytes[i + 32] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
      }

      return jose.base64url.encode(sigBytes);
    },
  };
}

/**
 * Generate an ES256K (secp256k1) key pair (FOR TESTING ONLY)
 *
 * @returns Promise resolving to an object with privateKey and publicKey JWKs
 */
export async function generateES256KKeyPair(): Promise<{
  privateKey: jose.JWK;
  publicKey: jose.JWK;
}> {
  const { privateKey, publicKey } = await jose.generateKeyPair("ES256K");
  return {
    privateKey: await jose.exportJWK(privateKey),
    publicKey: await jose.exportJWK(publicKey),
  };
}

// ============================================================================
// Ed25519 (EdDSA) Utilities - Web Crypto implementation
// ============================================================================

/**
 * Create an EdDSA (Ed25519) JWS signer from a CryptoKey (FOR TESTING ONLY)
 *
 * @param privateKey - The CryptoKey private key (Ed25519)
 * @param kid - The key identifier
 * @returns A JWS signer
 */
export function createEdDSASigner(privateKey: CryptoKey, kid: string): JWSSigner {
  return {
    kid,
    algorithm: "EdDSA",
    format: "jws",
    sign: async (signingInput: Uint8Array): Promise<string> => {
      const signature = await crypto.subtle.sign("Ed25519", privateKey, signingInput);
      return jose.base64url.encode(new Uint8Array(signature));
    },
  };
}

/**
 * Generate an Ed25519 key pair for testing
 *
 * @returns Promise resolving to privateKey CryptoKey and publicKey JWK
 */
export async function generateEd25519KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyJWK: jose.JWK;
}> {
  const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;

  const publicKeyJWK = await crypto.subtle.exportKey("jwk", keyPair.publicKey);

  return {
    privateKey: keyPair.privateKey,
    publicKeyJWK,
  };
}

// ============================================================================
// RSA (PS256) Utilities - Web Crypto implementation
// ============================================================================

/**
 * Create a PS256 (RSASSA-PSS) JWS signer from a CryptoKey (FOR TESTING ONLY)
 *
 * @param privateKey - The CryptoKey private key (RSA-PSS, SHA-256)
 * @param kid - The key identifier
 * @returns A JWS signer
 */
export function createPS256Signer(privateKey: CryptoKey, kid: string): JWSSigner {
  return {
    kid,
    algorithm: "PS256",
    format: "jws",
    sign: async (signingInput: Uint8Array): Promise<string> => {
      const signature = await crypto.subtle.sign(
        { name: "RSA-PSS", saltLength: 32 },
        privateKey,
        signingInput,
      );
      return jose.base64url.encode(new Uint8Array(signature));
    },
  };
}

/**
 * Generate an RSA key pair for PS256 signing (FOR TESTING ONLY)
 *
 * @returns Promise resolving to privateKey CryptoKey and a public JWK with no `alg` member
 */
export async function generatePS256KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyJWK: jose.JWK;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSA-PSS",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );

  const { kty, n, e } = await crypto.subtle.exportKey("jwk", keyPair.publicKey);

  return {
    privateKey: keyPair.privateKey,
    publicKeyJWK: { kty, n, e },
  };
}

// ============================================================================
// DID Utilities
// ============================================================================

const MULTICODEC_VARINT_BY_CURVE: Record<string, number[]> = {
  Ed25519: [0xed, 0x01],
  secp256k1: [0xe7, 0x01],
  "P-256": [0x80, 0x24],
};

/**
 * Reduce a public JWK to its key material, dropping `alg` and other optional members
 *
 * @param jwk - The public JWK
 * @returns A JWK with only kty, crv, x and (for EC keys) y
 */
export function toBareJWK(jwk: jose.JWK): jose.JWK {
  const bare: jose.JWK = { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
  if (jwk.y) bare.y = jwk.y;
  return bare;
}

/**
 * Encode a public JWK as a multibase (base58-btc) multicodec public key
 *
 * @param jwk - The public JWK (Ed25519, secp256k1 or P-256)
 * @returns The multibase string, as used in a did:key identifier and in publicKeyMultibase
 */
export function encodeMultibaseKey(jwk: jose.JWK): string {
  const x = jose.base64url.decode(jwk.x!);
  // EC keys are encoded as a compressed point: a parity byte for y, then x
  const keyBytes = jwk.y ? [0x02 + (jose.base64url.decode(jwk.y).at(-1)! & 1), ...x] : [...x];
  return `z${base58.encode(new Uint8Array([...MULTICODEC_VARINT_BY_CURVE[jwk.crv!], ...keyBytes]))}`;
}
