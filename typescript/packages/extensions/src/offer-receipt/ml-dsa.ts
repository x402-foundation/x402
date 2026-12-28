/**
 * ML-DSA-65 JWS support for the x402 Offer/Receipt Extension
 *
 * Implements spec §3.3.1 (PR #4599): JWS `alg` "ML-DSA-65" as defined by
 * RFC 9964 — pure ML-DSA-65 (FIPS 204) with an empty context string over the
 * JWS Signing Input, keys carried as AKP JWKs (RFC 9964 §3) and resolved
 * via did:web.
 *
 * Why this module exists alongside signing.ts: the existing JWS verification
 * path delegates to `jose`, and `jose` (like WebCrypto) has no AKP key type
 * and no ML-DSA-65 algorithm, so it can neither import these keys nor verify
 * these signatures. Signing needs no new assembly code — a signer here is an
 * ordinary `JWSSigner` and plugs into the existing `createJWS` — but
 * verification for this `alg` must bypass `jose` and verify with a FIPS 204
 * implementation directly. This module uses @noble/post-quantum, the library
 * the PR #4599 test vectors were cross-checked against.
 *
 * JWS path only. The EIP-712 format cannot carry ML-DSA: EIP-712 signatures
 * are ECDSA over secp256k1 whose signer is *recovered* from (r, s, v) and
 * bound to an Ethereum address (`did:pkh`). ML-DSA has no public-key
 * recovery and no EVM account binding, so there is nothing to recover and
 * no address to bind. Post-quantum offers/receipts are JWS-only by
 * construction, and this module deliberately offers no EIP-712 variant.
 *
 * Based on: x402/specs/extensions/extension-offer-and-receipt.md §3.3.1
 * (PR #4599), RFC 9964 (AKP / ML-DSA in JOSE), FIPS 204 (ML-DSA).
 */

import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import * as jose from "jose";
import type {
  JWSSigner,
  JWSSignedOffer,
  JWSSignedReceipt,
  OfferPayload,
  ReceiptPayload,
} from "./types";

// ============================================================================
// Constants (FIPS 204, ML-DSA-65 parameter set)
// ============================================================================

/** JWS `alg` value for ML-DSA-65 (RFC 9964) */
export const ML_DSA_65_ALG = "ML-DSA-65";

/** ML-DSA-65 public key length in bytes (FIPS 204) */
export const ML_DSA_65_PUBLIC_KEY_LENGTH = 1952;
/** ML-DSA-65 signature length in bytes (FIPS 204) */
export const ML_DSA_65_SIGNATURE_LENGTH = 3309;
/** ML-DSA-65 key generation seed (ξ) length in bytes (FIPS 204) */
export const ML_DSA_65_SEED_LENGTH = 32;

/** The characters of unpadded base64url (RFC 4648 §5), and nothing else */
const BASE64URL_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

// ============================================================================
// AKP JWK (RFC 9964 §3)
// ============================================================================

/**
 * An Algorithm Key Pair (AKP) JWK for ML-DSA-65.
 *
 * `pub` is the base64url-encoded 1952-byte public key. `priv`, when present,
 * is the base64url-encoded 32-byte key generation seed (RFC 9964: for
 * ML-DSA, `priv` carries the seed from which the key pair is derived).
 * A *published* AKP JWK MUST NOT contain `priv` (RFC 9964 §3, spec §3.3.1).
 */
export interface AkpJwk {
  kty: "AKP";
  alg: string;
  pub: string;
  priv?: string;
  kid?: string;
}

/**
 * Encode an ML-DSA-65 public key as a public AKP JWK
 *
 * @param publicKey - The 1952-byte ML-DSA-65 public key
 * @returns The AKP JWK (never contains `priv`)
 */
export function publicKeyToAkpJwk(publicKey: Uint8Array): AkpJwk {
  if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_LENGTH) {
    throw new Error(
      `ML-DSA-65 public key must be ${ML_DSA_65_PUBLIC_KEY_LENGTH} bytes, got ${publicKey.length}`,
    );
  }
  return { kty: "AKP", alg: ML_DSA_65_ALG, pub: jose.base64url.encode(publicKey) };
}

/**
 * Encode an ML-DSA-65 key pair as a private AKP JWK (includes `priv`).
 *
 * For local key storage/export only — the result MUST NOT be published,
 * embedded in a JWS header, or served from a DID document.
 *
 * @param publicKey - The 1952-byte ML-DSA-65 public key
 * @param seed - The 32-byte key generation seed the pair was derived from
 * @returns The private AKP JWK
 */
export function keyPairToAkpJwk(publicKey: Uint8Array, seed: Uint8Array): AkpJwk {
  if (seed.length !== ML_DSA_65_SEED_LENGTH) {
    throw new Error(`ML-DSA-65 seed must be ${ML_DSA_65_SEED_LENGTH} bytes, got ${seed.length}`);
  }
  return { ...publicKeyToAkpJwk(publicKey), priv: jose.base64url.encode(seed) };
}

/**
 * Assert that a value is a *public* AKP JWK usable for ML-DSA-65
 * verification: `kty` "AKP", `alg` "ML-DSA-65", a `pub` in canonical
 * base64url form (unpadded, URL-safe alphabet, no non-canonical trailing
 * bits) that decodes to exactly 1952 bytes, and — per RFC 9964 §3 and
 * spec §3.3.1 — no `priv`.
 *
 * The canonical-spelling requirement is the same one
 * `decodeSignatureSegment` applies to JWS signature segments: the lenient
 * decoder accepts padding and the standard base64 alphabet, so without it
 * one key has many spellings, and anything computed over the spelling —
 * above all the RFC 9964 thumbprint — stops identifying the key.
 *
 * @param jwk - The value to check
 * @throws Error describing the first violated requirement
 */
export function assertPublicAkpJwk(jwk: unknown): asserts jwk is AkpJwk {
  if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
    throw new Error("AKP JWK must be a JSON object");
  }
  const candidate = jwk as Record<string, unknown>;
  if (candidate.kty !== "AKP") {
    throw new Error(`Expected AKP JWK, got kty ${JSON.stringify(candidate.kty)}`);
  }
  if (candidate.alg !== ML_DSA_65_ALG) {
    throw new Error(`AKP JWK alg must be "${ML_DSA_65_ALG}", got ${JSON.stringify(candidate.alg)}`);
  }
  if ("priv" in candidate) {
    throw new Error("Published AKP JWK must not contain `priv`");
  }
  if (typeof candidate.pub !== "string") {
    throw new Error("AKP JWK must carry a string `pub` parameter");
  }
  if (!BASE64URL_SEGMENT_PATTERN.test(candidate.pub)) {
    throw new Error('AKP "pub" is not valid base64url');
  }
  const publicKey = jose.base64url.decode(candidate.pub);
  if (jose.base64url.encode(publicKey) !== candidate.pub) {
    throw new Error('AKP "pub" is not canonical base64url');
  }
  if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_LENGTH) {
    throw new Error(
      `AKP "pub" must decode to ${ML_DSA_65_PUBLIC_KEY_LENGTH} bytes, got ${publicKey.length}`,
    );
  }
}

/**
 * Decode the public key bytes from an AKP JWK (validates it first)
 *
 * @param jwk - The AKP JWK
 * @returns The 1952-byte ML-DSA-65 public key
 */
export function akpJwkToPublicKey(jwk: AkpJwk): Uint8Array {
  assertPublicAkpJwk(jwk);
  return jose.base64url.decode(jwk.pub);
}

// ============================================================================
// Signer (plugs into the existing createJWS via the JWSSigner interface)
// ============================================================================

/**
 * Options for creating an ML-DSA-65 JWS signer
 */
export interface MlDsa65SignerOptions {
  /** Key identifier DID URL (e.g., did:web:api.example.com#key-1) */
  kid: string;
  /** The ML-DSA-65 secret key, as returned by key generation */
  secretKey: Uint8Array;
  /**
   * Embed the public AKP JWK in the JWS `jwk` header (spec §3.3 permits the
   * header; §3.3.1 keys are normally resolved from `kid`). Default: false,
   * matching the Appendix A test vector, whose header is {alg, kid} only.
   */
  includeHeaderJwk?: boolean;
  /**
   * Use the FIPS 204 deterministic signing variant (rnd = 0^32) instead of
   * the default hedged (randomized) variant. Verification is identical for
   * both; deterministic mode exists for test-vector reproduction and
   * reproducible artefacts. Default: false.
   */
  deterministic?: boolean;
}

/**
 * Create an ML-DSA-65 signer implementing the extension's `JWSSigner`
 * interface, for use with the existing `createJWS` / `createOfferJWS` /
 * `createReceiptJWS` in signing.ts.
 *
 * Signing is pure ML-DSA-65 with an empty context string over the JWS
 * Signing Input, exactly as spec §3.3.1 and RFC 9964 require.
 *
 * @param options - Signer options
 * @returns A JWSSigner with algorithm "ML-DSA-65"
 */
export function createMlDsa65Signer(options: MlDsa65SignerOptions): JWSSigner {
  const { secretKey } = options;
  if (secretKey.length !== ml_dsa65.lengths.secretKey) {
    throw new Error(
      `ML-DSA-65 secret key must be ${ml_dsa65.lengths.secretKey} bytes, got ${secretKey.length}`,
    );
  }
  const signer: JWSSigner = {
    kid: options.kid,
    format: "jws",
    algorithm: ML_DSA_65_ALG,
    sign: async (payload: Uint8Array): Promise<string> => {
      const signature = options.deterministic
        ? ml_dsa65.sign(payload, secretKey, { extraEntropy: new Uint8Array(32) })
        : ml_dsa65.sign(payload, secretKey);
      return jose.base64url.encode(signature);
    },
  };
  if (options.includeHeaderJwk) {
    signer.jwk = publicKeyToAkpJwk(ml_dsa65.getPublicKey(secretKey)) as jose.JWK;
  }
  return signer;
}

/**
 * Generate a fresh ML-DSA-65 key pair for offer/receipt signing
 *
 * @param seed - Optional 32-byte seed; a random one is generated when omitted
 * @returns The key pair and its seed (the seed is the AKP `priv` value)
 */
export function generateMlDsa65KeyPair(seed?: Uint8Array): {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
  seed: Uint8Array;
} {
  const actualSeed =
    seed ?? globalThis.crypto.getRandomValues(new Uint8Array(ML_DSA_65_SEED_LENGTH));
  const { publicKey, secretKey } = ml_dsa65.keygen(actualSeed);
  return { publicKey, secretKey, seed: actualSeed };
}

// ============================================================================
// Key resolution (did:web → AKP JWK)
// ============================================================================

/**
 * Resolves a `kid` to the signer's public AKP JWK. Implementations may wrap
 * any DID method or key store; `resolveAkpJwkFromDidWeb` below is the
 * did:web implementation the spec's §3.3.1 describes.
 */
export type AkpKeyResolver = (kid: string) => Promise<AkpJwk> | AkpJwk;

/**
 * Resolve a did:web `kid` to its public AKP JWK.
 *
 * Mirrors the URL construction of did.ts (`/.well-known/did.json`, HTTP
 * allowed for localhost), but returns the raw AKP JWK instead of a
 * `jose.KeyLike`: `jose` cannot represent AKP keys, which is precisely the
 * gap this module fills. The returned JWK is validated as a *public*
 * ML-DSA-65 AKP key before use.
 *
 * @param kid - The did:web DID URL (e.g., did:web:api.example.com#key-1)
 * @param fetchFn - Fetch implementation (injectable for tests)
 * @returns The validated public AKP JWK
 */
export async function resolveAkpJwkFromDidWeb(
  kid: string,
  fetchFn: typeof fetch = fetch,
): Promise<AkpJwk> {
  const [didPart, fragment] = kid.split("#");
  const parts = didPart.split(":");
  if (parts.length < 3 || parts[0] !== "did" || parts[1] !== "web") {
    throw new Error(`Expected a did:web kid, got: ${kid}`);
  }
  const identifier = parts.slice(2).join(":");
  const segments = identifier.split(":");
  const domain = decodeURIComponent(segments[0]);
  const path = segments.slice(1).map(decodeURIComponent).join("/");
  const host = domain.split(":")[0];
  const scheme = host === "localhost" || host === "127.0.0.1" ? "http" : "https";
  const url = path
    ? `${scheme}://${domain}/${path}/did.json`
    : `${scheme}://${domain}/.well-known/did.json`;

  const response = await fetchFn(url, {
    headers: { Accept: "application/did+json, application/json" },
  });
  if (!response.ok) {
    throw new Error(`Failed to resolve ${kid}: HTTP ${response.status} from ${url}`);
  }
  const didDocument = (await response.json()) as {
    verificationMethod?: Array<{
      id: string;
      publicKeyJwk?: unknown;
    }>;
  };
  const methods = didDocument.verificationMethod ?? [];
  const method = fragment ? methods.find(m => m.id === `${didPart}#${fragment}`) : methods[0];
  if (!method) {
    throw new Error(`No verification method found for ${kid}`);
  }
  if (!method.publicKeyJwk) {
    throw new Error(`Verification method ${method.id} has no publicKeyJwk`);
  }
  assertPublicAkpJwk(method.publicKeyJwk);
  return method.publicKeyJwk;
}

// ============================================================================
// Verification (bypasses jose: it has no AKP / ML-DSA-65 support)
// ============================================================================

/**
 * Result of ML-DSA-65 JWS verification that may use the header `jwk`
 */
export interface MlDsa65JWSVerificationResult<T> {
  payload: T;
  /**
   * RFC 7638 thumbprint (SHA-256, base64url) of the key that verified the
   * signature, computed for AKP keys as specified in RFC 9964 §6.
   * Establish signer authorization (§4.5.1) for this key, never for the
   * `kid` string.
   */
  keyThumbprint: string;
}

/**
 * Compute the RFC 7638 JWK thumbprint of a public AKP JWK.
 *
 * `jose.calculateJwkThumbprint` does not support the AKP key type, so the
 * thumbprint is constructed directly: RFC 9964 §6 fixes the required
 * members for AKP as `alg`, `kty` and `pub`, in that lexicographic order,
 * hashed with SHA-256 per RFC 7638 §3.
 *
 * @param jwk - The public AKP JWK
 * @returns The base64url-encoded SHA-256 thumbprint
 */
export async function calculateAkpJwkThumbprint(jwk: AkpJwk): Promise<string> {
  assertPublicAkpJwk(jwk);
  // Hash the canonical re-encoding of the decoded key bytes, never the
  // caller's string as written: the thumbprint identifies the key, so it
  // must be a function of the key bytes alone. `assertPublicAkpJwk` pins
  // `pub` to canonical base64url, so this re-encode is currently a no-op;
  // it keeps the thumbprint encoding-independent by construction, even if
  // that pin is ever relaxed.
  const canonicalPub = jose.base64url.encode(jose.base64url.decode(jwk.pub));
  const members = JSON.stringify({ alg: jwk.alg, kty: jwk.kty, pub: canonicalPub });
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(members),
  );
  return jose.base64url.encode(new Uint8Array(digest));
}

/**
 * Compare two AKP JWKs by their decoded public key bytes.
 *
 * Both sides have passed `assertPublicAkpJwk` before this is called, so
 * both `pub` strings are already pinned to the one canonical base64url
 * spelling and a string comparison would give the same answer. The bytes
 * are compared anyway, so that key equality is defined over the key
 * material itself and never over its spelling.
 *
 * @param a - First AKP JWK
 * @param b - Second AKP JWK
 * @returns True when both JWKs carry the same public key bytes
 */
function akpPublicKeyBytesEqual(a: AkpJwk, b: AkpJwk): boolean {
  const aBytes = jose.base64url.decode(a.pub);
  const bBytes = jose.base64url.decode(b.pub);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i] ^ bBytes[i];
  return diff === 0;
}

/**
 * Decode a JWS signature segment, requiring the canonical base64url form.
 *
 * `jose.base64url.decode` delegates to `Buffer.from(..., "base64url")` on
 * Node, which ignores padding, whitespace and invalid characters and also
 * accepts the standard base64 alphabet: the same signature bytes can be
 * spelled many ways and every spelling verifies. Only the signature
 * segment is malleable this way (the header and payload segments are bound
 * by the signing input), but JWS strings are stored and deduplicated
 * as-is, so the canonical unpadded base64url spelling is required.
 *
 * @param segment - The JWS signature segment
 * @returns The decoded signature bytes (exactly 3309)
 */
function decodeSignatureSegment(segment: string): Uint8Array {
  if (!BASE64URL_SEGMENT_PATTERN.test(segment)) {
    throw new Error("JWS signature segment is not valid base64url");
  }
  const signature = jose.base64url.decode(segment);
  if (jose.base64url.encode(signature) !== segment) {
    throw new Error("JWS signature segment is not canonical base64url");
  }
  if (signature.length !== ML_DSA_65_SIGNATURE_LENGTH) {
    throw new Error(
      `ML-DSA-65 signature must be ${ML_DSA_65_SIGNATURE_LENGTH} bytes, got ${signature.length}`,
    );
  }
  return signature;
}

/**
 * Verify an ML-DSA-65 JWS and report the thumbprint of the key that
 * verified it.
 *
 * Key selection mirrors signing.ts's `verifyJWS`: the header `jwk` is used
 * only when `useHeaderJwk` is set (the explicit WithHeaderJwk entry
 * points); otherwise the key MUST be resolved from the header `kid`
 * (spec §3.3 makes `kid` Required in every JWS header, and §3.3.1 requires
 * that it resolve to the signer's JWK). A header `jwk`, when present on
 * the resolving path, must be the same key `kid` resolves to, compared by
 * decoded key bytes.
 *
 * @param jws - The JWS compact serialization
 * @param resolveKey - Resolves the header `kid` to a public AKP JWK
 * @param useHeaderJwk - Use the header `jwk` instead of resolving `kid`
 * @returns The verified payload and the verifying key's thumbprint
 */
async function verifyMlDsa65JWSInternal<T>(
  jws: string,
  resolveKey: AkpKeyResolver | undefined,
  useHeaderJwk: boolean,
): Promise<MlDsa65JWSVerificationResult<T>> {
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWS format");
  const [headerB64, payloadB64, signatureB64] = parts;

  const header = JSON.parse(new TextDecoder().decode(jose.base64url.decode(headerB64))) as {
    alg?: string;
    kid?: string;
    jwk?: unknown;
  };
  if (header.alg !== ML_DSA_65_ALG) {
    throw new Error(`Expected JWS alg "${ML_DSA_65_ALG}", got ${JSON.stringify(header.alg)}`);
  }

  let headerJwk: AkpJwk | undefined;
  if (header.jwk !== undefined) {
    assertPublicAkpJwk(header.jwk);
    headerJwk = header.jwk;
  }

  let keyJwk: AkpJwk;
  if (useHeaderJwk && headerJwk) {
    // Explicit opt-in, mirroring signing.ts's WithHeaderJwk pair: the
    // caller accepts the header key, the `kid` (if any) is not resolved,
    // and authorization must be established for the returned keyThumbprint.
    keyJwk = headerJwk;
  } else if (header.kid) {
    if (!resolveKey) {
      throw new Error("No key resolver provided and JWS header jwk not accepted");
    }
    const resolved = await resolveKey(header.kid);
    assertPublicAkpJwk(resolved);
    if (headerJwk && !akpPublicKeyBytesEqual(resolved, headerJwk)) {
      throw new Error("JWS header jwk does not match the key resolved from kid");
    }
    keyJwk = resolved;
  } else {
    // A self-supplied header `jwk` without a `kid` proves nothing: anyone
    // can mint a key pair and sign with it. Same rule as signing.ts.
    throw new Error("No public key provided and JWS header missing kid");
  }
  // assertPublicAkpJwk has already pinned keyJwk.alg to ML-DSA-65, and the
  // header alg was pinned above; equality is the spec §3.3.1 requirement.
  if (keyJwk.alg !== header.alg) {
    throw new Error(
      `Key alg ${JSON.stringify(keyJwk.alg)} does not match JWS header alg ${JSON.stringify(header.alg)}`,
    );
  }

  const signature = decodeSignatureSegment(signatureB64);
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const valid = ml_dsa65.verify(signature, signingInput, akpJwkToPublicKey(keyJwk));
  if (!valid) {
    throw new Error("ML-DSA-65 signature verification failed");
  }
  const payload = JSON.parse(new TextDecoder().decode(jose.base64url.decode(payloadB64))) as T;
  return { payload, keyThumbprint: await calculateAkpJwkThumbprint(keyJwk) };
}

/**
 * Verify an ML-DSA-65 JWS compact serialization and return its payload.
 *
 * Enforces spec §3.3.1:
 * - header `alg` MUST be "ML-DSA-65" (any other alg is rejected, so an
 *   ML-DSA key can never be reached through a classical-alg code path);
 * - header `kid` is REQUIRED (spec §3.3) and MUST resolve, via
 *   `resolveKey`, to the signer's public AKP JWK — a header `jwk` on its
 *   own is self-asserted and is never trusted here; when both are present
 *   they must be the same key, compared by decoded key bytes;
 * - the resolved key's `alg` MUST equal the header `alg`;
 * - the signature segment MUST be canonical base64url, decode to exactly
 *   3309 bytes, and verify as pure ML-DSA-65 with an empty context over
 *   the JWS Signing Input.
 *
 * To verify against the header `jwk` without resolving `kid`, use
 * `verifyMlDsa65JWSWithHeaderJwk` and establish authorization for the
 * returned key thumbprint instead.
 *
 * Like the other verifiers in signing.ts, this does NOT verify signer
 * authorization for the resourceUrl — see spec §4.5.1. Authorization must
 * be established for the resolved key, never for the `kid` string alone.
 *
 * @param jws - The JWS compact serialization
 * @param resolveKey - Resolves the header `kid` to a public AKP JWK
 * @returns The verified payload
 */
export async function verifyMlDsa65JWS<T>(jws: string, resolveKey: AkpKeyResolver): Promise<T> {
  const { payload } = await verifyMlDsa65JWSInternal<T>(jws, resolveKey, false);
  return payload;
}

/**
 * Verify an ML-DSA-65 JWS with the header `jwk` when present, without
 * resolving `kid`. Without a header `jwk`, the key is resolved from `kid`
 * via `resolveKey` when one is provided.
 *
 * Does NOT verify signer authorization: `kid` may not have been resolved,
 * so establish authorization for the returned keyThumbprint, never for
 * the `kid` string — see spec §4.5.1. Mirrors signing.ts's
 * `verifyOfferSignatureJWSWithHeaderJwk` /
 * `verifyReceiptSignatureJWSWithHeaderJwk` pair.
 *
 * @param jws - The JWS compact serialization
 * @param resolveKey - Optional resolver for the header `kid`, used only
 *   when the header carries no `jwk`
 * @returns The verified payload and the thumbprint of the key that
 *   verified it
 */
export async function verifyMlDsa65JWSWithHeaderJwk<T>(
  jws: string,
  resolveKey?: AkpKeyResolver,
): Promise<MlDsa65JWSVerificationResult<T>> {
  return verifyMlDsa65JWSInternal<T>(jws, resolveKey, true);
}

/**
 * Verify an ML-DSA-65 JWS signed offer (spec §3.3.1)
 *
 * @param offer - The JWS signed offer
 * @param resolveKey - Resolves the header `kid` to a public AKP JWK
 * @returns The verified offer payload
 */
export async function verifyOfferMlDsa65(
  offer: JWSSignedOffer,
  resolveKey: AkpKeyResolver,
): Promise<OfferPayload> {
  if (offer.format !== "jws") {
    throw new Error(`Expected jws format, got ${offer.format}`);
  }
  return verifyMlDsa65JWS<OfferPayload>(offer.signature, resolveKey);
}

/**
 * Verify an ML-DSA-65 JWS signed receipt (spec §3.3.1)
 *
 * @param receipt - The JWS signed receipt
 * @param resolveKey - Resolves the header `kid` to a public AKP JWK
 * @returns The verified receipt payload
 */
export async function verifyReceiptMlDsa65(
  receipt: JWSSignedReceipt,
  resolveKey: AkpKeyResolver,
): Promise<ReceiptPayload> {
  if (receipt.format !== "jws") {
    throw new Error(`Expected jws format, got ${receipt.format}`);
  }
  return verifyMlDsa65JWS<ReceiptPayload>(receipt.signature, resolveKey);
}

/**
 * Verify an ML-DSA-65 JWS signed offer with the header `jwk` when
 * present, without resolving `kid` (see `verifyMlDsa65JWSWithHeaderJwk`)
 *
 * @param offer - The JWS signed offer
 * @param resolveKey - Optional resolver, used only when the header
 *   carries no `jwk`
 * @returns The verified payload and the verifying key's thumbprint
 */
export async function verifyOfferMlDsa65WithHeaderJwk(
  offer: JWSSignedOffer,
  resolveKey?: AkpKeyResolver,
): Promise<MlDsa65JWSVerificationResult<OfferPayload>> {
  if (offer.format !== "jws") {
    throw new Error(`Expected jws format, got ${offer.format}`);
  }
  return verifyMlDsa65JWSWithHeaderJwk<OfferPayload>(offer.signature, resolveKey);
}

/**
 * Verify an ML-DSA-65 JWS signed receipt with the header `jwk` when
 * present, without resolving `kid` (see `verifyMlDsa65JWSWithHeaderJwk`)
 *
 * @param receipt - The JWS signed receipt
 * @param resolveKey - Optional resolver, used only when the header
 *   carries no `jwk`
 * @returns The verified payload and the verifying key's thumbprint
 */
export async function verifyReceiptMlDsa65WithHeaderJwk(
  receipt: JWSSignedReceipt,
  resolveKey?: AkpKeyResolver,
): Promise<MlDsa65JWSVerificationResult<ReceiptPayload>> {
  if (receipt.format !== "jws") {
    throw new Error(`Expected jws format, got ${receipt.format}`);
  }
  return verifyMlDsa65JWSWithHeaderJwk<ReceiptPayload>(receipt.signature, resolveKey);
}
