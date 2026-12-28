/**
 * Tests for ML-DSA-65 JWS support (spec §3.3.1, PR #4599)
 *
 * The signer produced by ../src/offer-receipt/ml-dsa.ts is passed to the
 * extension's existing `createJWS`, `createOfferJWS` and `createReceiptJWS`
 * in ../src/offer-receipt/signing.ts, unaltered.
 */
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import * as jose from "jose";
import type { JWSSigner } from "../src/offer-receipt/types";
import {
  createJWS,
  createOfferJWS,
  createReceiptJWS,
  verifyReceiptSignatureJWS,
} from "../src/offer-receipt/signing";
import {
  createMlDsa65Signer,
  generateMlDsa65KeyPair,
  publicKeyToAkpJwk,
  keyPairToAkpJwk,
  assertPublicAkpJwk,
  resolveAkpJwkFromDidWeb,
  calculateAkpJwkThumbprint,
  verifyMlDsa65JWS,
  verifyMlDsa65JWSWithHeaderJwk,
  verifyOfferMlDsa65,
  verifyReceiptMlDsa65,
  verifyReceiptMlDsa65WithHeaderJwk,
  type AkpJwk,
} from "../src/offer-receipt/ml-dsa";

// ============================================================================
// Appendix A test vector (PR #4599), extracted programmatically from the
// spec text — see ./appendix-a-vector.ts.
// ============================================================================

import { APPENDIX_A } from "./appendix-a-vector";

const APPENDIX_A_SEED = new Uint8Array(Buffer.from(APPENDIX_A.seedHex, "hex"));
const APPENDIX_A_KID = "did:web:api.example.com#key-1";
const APPENDIX_A_JWS_PAYLOAD = JSON.parse(APPENDIX_A.payloadJson) as Record<string, unknown>;
const APPENDIX_A_JWS = APPENDIX_A.jws;

const appendixAKeys = ml_dsa65.keygen(APPENDIX_A_SEED);
const appendixAJwk = publicKeyToAkpJwk(appendixAKeys.publicKey);
const staticResolver = (jwk: AkpJwk) => () => jwk;

describe("Appendix A test vector (PR #4599)", () => {
  it("reproduces the vector JWS exactly via the existing createJWS with a deterministic signer", async () => {
    const signer = createMlDsa65Signer({
      kid: APPENDIX_A_KID,
      secretKey: appendixAKeys.secretKey,
      deterministic: true,
    });
    const jws = await createJWS(APPENDIX_A_JWS_PAYLOAD, signer);
    expect(jws).toBe(APPENDIX_A_JWS);
  });

  it("verifies the vector JWS and returns its payload", async () => {
    const payload = await verifyMlDsa65JWS(APPENDIX_A_JWS, staticResolver(appendixAJwk));
    expect(payload).toEqual(APPENDIX_A_JWS_PAYLOAD);
  });

  it("verifies the vector JWS with the key resolved from a did:web document", async () => {
    const didDocument = {
      id: "did:web:api.example.com",
      verificationMethod: [
        {
          id: APPENDIX_A_KID,
          type: "JsonWebKey2020",
          controller: "did:web:api.example.com",
          publicKeyJwk: appendixAJwk,
        },
      ],
    };
    const fakeFetch = async () =>
      new Response(JSON.stringify(didDocument), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const payload = await verifyMlDsa65JWS(APPENDIX_A_JWS, kid =>
      resolveAkpJwkFromDidWeb(kid, fakeFetch as typeof fetch),
    );
    expect(payload).toEqual(APPENDIX_A_JWS_PAYLOAD);
  });
});

describe("Round-trip via the existing offer/receipt creators", () => {
  const { publicKey, secretKey } = generateMlDsa65KeyPair();
  const kid = "did:web:api.example.com#key-1";
  const signer = createMlDsa65Signer({ kid, secretKey });
  const resolver = staticResolver(publicKeyToAkpJwk(publicKey));

  it("signs and verifies an offer", async () => {
    const offer = await createOfferJWS(
      "https://api.example.com/premium-data",
      {
        acceptIndex: 0,
        scheme: "exact",
        network: "eip155:8453",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
        amount: "10000",
      },
      signer,
    );
    const payload = await verifyOfferMlDsa65(offer, resolver);
    expect(payload.resourceUrl).toBe("https://api.example.com/premium-data");
    expect(payload.amount).toBe("10000");
    expect(payload.payTo).toBe("0x857b06519E91e3A54538791bDbb0E22373e36b66");
  });

  it("signs and verifies a receipt", async () => {
    const receipt = await createReceiptJWS(
      {
        resourceUrl: "https://api.example.com/premium-data",
        payer: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
        network: "eip155:8453",
        transaction: "0xabc",
      },
      signer,
    );
    const payload = await verifyReceiptMlDsa65(receipt, resolver);
    expect(payload.payer).toBe("0x857b06519E91e3A54538791bDbb0E22373e36b66");
    expect(payload.transaction).toBe("0xabc");
  });

  it("the pre-existing jose-based verifier cannot verify these receipts (the gap this fills)", async () => {
    const receipt = await createReceiptJWS(
      {
        resourceUrl: "https://api.example.com/premium-data",
        payer: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
        network: "eip155:8453",
      },
      signer,
    );
    await expect(verifyReceiptSignatureJWS(receipt)).rejects.toThrow();
  });
});

describe("Negative cases", () => {
  const keys = generateMlDsa65KeyPair();
  const kid = "did:web:api.example.com#key-1";
  const signer = createMlDsa65Signer({ kid, secretKey: keys.secretKey });
  const resolver = staticResolver(publicKeyToAkpJwk(keys.publicKey));
  const payloadObj = { hello: "world", version: 1 };

  it("rejects a tampered payload", async () => {
    const jws = await createJWS(payloadObj, signer);
    const [h, , s] = jws.split(".");
    const tamperedPayload = jose.base64url.encode(
      new TextEncoder().encode(JSON.stringify({ hello: "forged", version: 1 })),
    );
    await expect(verifyMlDsa65JWS(`${h}.${tamperedPayload}.${s}`, resolver)).rejects.toThrow(
      "signature verification failed",
    );
  });

  it("rejects verification under the wrong key", async () => {
    const jws = await createJWS(payloadObj, signer);
    const other = generateMlDsa65KeyPair();
    await expect(
      verifyMlDsa65JWS(jws, staticResolver(publicKeyToAkpJwk(other.publicKey))),
    ).rejects.toThrow("signature verification failed");
  });

  it("rejects a JWS whose header alg is not ML-DSA-65", async () => {
    const jws = await createJWS(payloadObj, signer);
    const [, p, s] = jws.split(".");
    const wrongAlgHeader = jose.base64url.encode(
      new TextEncoder().encode(JSON.stringify({ alg: "ML-DSA-44", kid })),
    );
    await expect(verifyMlDsa65JWS(`${wrongAlgHeader}.${p}.${s}`, resolver)).rejects.toThrow(
      'Expected JWS alg "ML-DSA-65"',
    );
  });

  it("rejects a resolved key whose alg is not ML-DSA-65 (spec §3.3.1 alg-match rule)", async () => {
    const jws = await createJWS(payloadObj, signer);
    const wrongAlgKey: AkpJwk = { ...publicKeyToAkpJwk(keys.publicKey), alg: "ML-DSA-44" };
    await expect(verifyMlDsa65JWS(jws, staticResolver(wrongAlgKey))).rejects.toThrow(
      'AKP JWK alg must be "ML-DSA-65"',
    );
  });

  it("rejects a published AKP JWK carrying `priv`", async () => {
    const jws = await createJWS(payloadObj, signer);
    const privateJwk = keyPairToAkpJwk(keys.publicKey, keys.seed);
    await expect(verifyMlDsa65JWS(jws, staticResolver(privateJwk))).rejects.toThrow(
      "must not contain `priv`",
    );
  });

  it("rejects a truncated signature", async () => {
    const jws = await createJWS(payloadObj, signer);
    const [h, p, s] = jws.split(".");
    const truncated = jose.base64url.encode(jose.base64url.decode(s).slice(0, 100));
    await expect(verifyMlDsa65JWS(`${h}.${p}.${truncated}`, resolver)).rejects.toThrow(
      "signature must be 3309 bytes",
    );
  });

  it("rejects when the header jwk disagrees with the kid-resolved key", async () => {
    const jwsSigner = createMlDsa65Signer({
      kid,
      secretKey: keys.secretKey,
      includeHeaderJwk: true,
    });
    const jws = await createJWS(payloadObj, jwsSigner);
    const other = generateMlDsa65KeyPair();
    await expect(
      verifyMlDsa65JWS(jws, staticResolver(publicKeyToAkpJwk(other.publicKey))),
    ).rejects.toThrow("header jwk does not match");
  });

  it("assertPublicAkpJwk rejects a non-AKP key", () => {
    expect(() => assertPublicAkpJwk({ kty: "OKP", alg: "EdDSA", x: "abc" })).toThrow(
      "Expected AKP JWK",
    );
  });
});

describe("Header jwk carrying the key (no resolver knowledge needed beyond kid match)", () => {
  it("verifies a JWS whose header embeds the public AKP JWK, with the resolver returning the same key", async () => {
    const keys = generateMlDsa65KeyPair();
    const kid = "did:web:api.example.com#key-1";
    const signer = createMlDsa65Signer({
      kid,
      secretKey: keys.secretKey,
      includeHeaderJwk: true,
    });
    const jws = await createJWS({ a: 1 }, signer);
    const payload = await verifyMlDsa65JWS(jws, staticResolver(publicKeyToAkpJwk(keys.publicKey)));
    expect(payload).toEqual({ a: 1 });
  });
});

describe("PR #4942 review hardening", () => {
  const kid = "did:web:api.example.com#key-1";
  const payloadObj = { hello: "world", version: 1 };

  /**
   * Sign a JWS by hand, with full control over the header (createJWS always sets `kid`)
   *
   * @param header - The JWS header object to encode as-is
   * @param payload - The payload object to encode as-is
   * @param secretKey - The ML-DSA-65 secret key to sign with
   * @returns The JWS compact serialization
   */
  function signRawJws(header: object, payload: object, secretKey: Uint8Array): string {
    const h = jose.base64url.encode(new TextEncoder().encode(JSON.stringify(header)));
    const p = jose.base64url.encode(new TextEncoder().encode(JSON.stringify(payload)));
    const signingInput = new TextEncoder().encode(`${h}.${p}`);
    return `${h}.${p}.${jose.base64url.encode(ml_dsa65.sign(signingInput, secretKey))}`;
  }

  it("rejects a self-signed JWS whose header carries a jwk but no kid, without calling the resolver", async () => {
    // The attack from the review: an attacker mints their own key pair,
    // embeds the public key in the header and signs. This must not verify
    // against the self-supplied key, and the resolver must never be
    // consulted for a key the attacker chose.
    const attacker = generateMlDsa65KeyPair();
    const jws = signRawJws(
      { alg: "ML-DSA-65", jwk: publicKeyToAkpJwk(attacker.publicKey) },
      payloadObj,
      attacker.secretKey,
    );
    let resolverCalls = 0;
    const resolver = () => {
      resolverCalls++;
      throw new Error("resolver must not be called");
    };
    await expect(verifyMlDsa65JWS(jws, resolver)).rejects.toThrow(
      "No public key provided and JWS header missing kid",
    );
    expect(resolverCalls).toBe(0);
    await expect(verifyReceiptMlDsa65({ format: "jws", signature: jws }, resolver)).rejects.toThrow(
      "missing kid",
    );
    expect(resolverCalls).toBe(0);
  });

  it("verifies a header-jwk JWS through the explicit WithHeaderJwk variant and returns the key thumbprint", async () => {
    const keys = generateMlDsa65KeyPair();
    const jwk = publicKeyToAkpJwk(keys.publicKey);
    const jws = signRawJws({ alg: "ML-DSA-65", jwk }, payloadObj, keys.secretKey);
    const result = await verifyMlDsa65JWSWithHeaderJwk(jws);
    expect(result.payload).toEqual(payloadObj);
    expect(result.keyThumbprint).toBe(await calculateAkpJwkThumbprint(jwk));
    const receiptResult = await verifyReceiptMlDsa65WithHeaderJwk({
      format: "jws",
      signature: jws,
    });
    expect(receiptResult.payload).toEqual(payloadObj);
    expect(receiptResult.keyThumbprint).toBe(result.keyThumbprint);
  });

  it("calculateAkpJwkThumbprint matches an independent RFC 7638 / RFC 9964 §6 computation", async () => {
    const expected = createHash("sha256")
      .update(
        JSON.stringify({ alg: appendixAJwk.alg, kty: appendixAJwk.kty, pub: appendixAJwk.pub }),
      )
      .digest("base64url");
    await expect(calculateAkpJwkThumbprint(appendixAJwk)).resolves.toBe(expected);
  });

  it("rejects a padded signature segment", async () => {
    const keys = generateMlDsa65KeyPair();
    const signer = createMlDsa65Signer({ kid, secretKey: keys.secretKey });
    const resolver = staticResolver(publicKeyToAkpJwk(keys.publicKey));
    const jws = await createJWS(payloadObj, signer);
    await expect(verifyMlDsa65JWS(`${jws}==`, resolver)).rejects.toThrow("not valid base64url");
  });

  it("rejects a signature segment with invalid or standard-base64 characters", async () => {
    const keys = generateMlDsa65KeyPair();
    const signer = createMlDsa65Signer({ kid, secretKey: keys.secretKey });
    const resolver = staticResolver(publicKeyToAkpJwk(keys.publicKey));
    const jws = await createJWS(payloadObj, signer);
    const [h, p, s] = jws.split(".");
    await expect(verifyMlDsa65JWS(`${h}.${p}.${s}!!`, resolver)).rejects.toThrow(
      "not valid base64url",
    );
    const withPlus = `${h}.${p}.${s.slice(0, 20)}+${s.slice(21)}`;
    await expect(verifyMlDsa65JWS(withPlus, resolver)).rejects.toThrow("not valid base64url");
    const withSlash = `${h}.${p}.${s.slice(0, 20)}/${s.slice(21)}`;
    await expect(verifyMlDsa65JWS(withSlash, resolver)).rejects.toThrow("not valid base64url");
  });

  it("rejects a header jwk carrying the same key re-encoded as padded standard base64", async () => {
    // Changed in the canonical-`pub` follow-up: this spelling was
    // previously accepted because the header/resolved comparison runs on
    // decoded bytes. `assertPublicAkpJwk` now pins `pub` to canonical
    // base64url before any comparison, so the non-canonical spelling is
    // rejected outright — the same treatment as a non-canonical signature
    // segment.
    const keys = generateMlDsa65KeyPair();
    const reencodedJwk = {
      kty: "AKP",
      alg: "ML-DSA-65",
      pub: Buffer.from(keys.publicKey).toString("base64"),
    };
    const rawSigner: JWSSigner = {
      kid,
      format: "jws",
      algorithm: "ML-DSA-65",
      jwk: reencodedJwk as jose.JWK,
      sign: async (data: Uint8Array) => jose.base64url.encode(ml_dsa65.sign(data, keys.secretKey)),
    };
    const jws = await createJWS(payloadObj, rawSigner);
    await expect(
      verifyMlDsa65JWS(jws, staticResolver(publicKeyToAkpJwk(keys.publicKey))),
    ).rejects.toThrow("not valid base64url");
  });

  it("assertPublicAkpJwk rejects a padded `pub`", () => {
    const { publicKey } = generateMlDsa65KeyPair();
    const jwk = publicKeyToAkpJwk(publicKey);
    expect(() => assertPublicAkpJwk({ ...jwk, pub: `${jwk.pub}=` })).toThrow("not valid base64url");
    expect(() => assertPublicAkpJwk({ ...jwk, pub: `${jwk.pub}==` })).toThrow(
      "not valid base64url",
    );
  });

  it("assertPublicAkpJwk rejects a standard-base64 `pub`", () => {
    const { publicKey } = generateMlDsa65KeyPair();
    const jwk = publicKeyToAkpJwk(publicKey);
    const standardBase64 = Buffer.from(publicKey).toString("base64");
    expect(standardBase64).not.toBe(jwk.pub);
    expect(() => assertPublicAkpJwk({ ...jwk, pub: standardBase64 })).toThrow("base64url");
  });

  it("assertPublicAkpJwk rejects a `pub` with non-canonical trailing bits", () => {
    // 1952 bytes encode to 2603 base64url characters; the final character
    // carries 4 significant bits, so its alphabet index is a multiple of 4
    // and its two low bits are spare. Setting one changes the spelling but
    // not the decoded bytes — only the re-encode check catches it.
    const { publicKey } = generateMlDsa65KeyPair();
    const jwk = publicKeyToAkpJwk(publicKey);
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const lastIndex = ALPHABET.indexOf(jwk.pub[jwk.pub.length - 1]);
    expect(lastIndex % 4).toBe(0);
    const respelled = jwk.pub.slice(0, -1) + ALPHABET[lastIndex | 1];
    expect(jose.base64url.decode(respelled)).toEqual(jose.base64url.decode(jwk.pub));
    expect(() => assertPublicAkpJwk({ ...jwk, pub: respelled })).toThrow("not canonical base64url");
  });

  it("no second thumbprint: non-canonical spellings are rejected at every public entry point", async () => {
    const keys = generateMlDsa65KeyPair();
    const jwk = publicKeyToAkpJwk(keys.publicKey);
    const canonicalThumbprint = await calculateAkpJwkThumbprint(jwk);
    const spellings = [`${jwk.pub}=`, Buffer.from(keys.publicKey).toString("base64")];
    for (const pub of spellings) {
      // The thumbprint function itself refuses the spelling, so it can
      // never mint a second thumbprint for the same key.
      await expect(calculateAkpJwkThumbprint({ ...jwk, pub })).rejects.toThrow("base64url");
      // A resolver returning the spelling is refused during verification.
      const signer = createMlDsa65Signer({ kid, secretKey: keys.secretKey });
      const jws = await createJWS(payloadObj, signer);
      await expect(verifyMlDsa65JWS(jws, staticResolver({ ...jwk, pub }))).rejects.toThrow(
        "base64url",
      );
      // The header-jwk entry point refuses the spelling too.
      const headerJws = signRawJws(
        { alg: "ML-DSA-65", jwk: { ...jwk, pub } },
        payloadObj,
        keys.secretKey,
      );
      await expect(verifyMlDsa65JWSWithHeaderJwk(headerJws)).rejects.toThrow("base64url");
    }
    // And the one surviving thumbprint is the canonical one, identical
    // through the resolver path and the header-jwk path.
    const signer = createMlDsa65Signer({
      kid,
      secretKey: keys.secretKey,
      includeHeaderJwk: true,
    });
    const jws = await createJWS(payloadObj, signer);
    const viaHeader = await verifyMlDsa65JWSWithHeaderJwk(jws);
    expect(viaHeader.keyThumbprint).toBe(canonicalThumbprint);
  });

  it("createJWS rejects a signer whose jwk carries AKP `priv` material", async () => {
    const keys = generateMlDsa65KeyPair();
    const rawSigner: JWSSigner = {
      kid,
      format: "jws",
      algorithm: "ML-DSA-65",
      jwk: keyPairToAkpJwk(keys.publicKey, keys.seed) as jose.JWK,
      sign: async () => "unused",
    };
    await expect(createJWS(payloadObj, rawSigner)).rejects.toThrow(
      "must not contain private or symmetric key material",
    );
  });
});
