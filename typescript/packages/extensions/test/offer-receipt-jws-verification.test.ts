/**
 * JWS verification of offers and receipts for every supported key source.
 *
 * This file runs twice: against jose's Node build and against its WebCrypto build
 * (see the projects in vitest.config.ts). The WebCrypto build is the one browsers,
 * Cloudflare Workers, Deno and Bun load, and it cannot import a JWK without an algorithm.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as jose from "jose";
import {
  createOfferJWS,
  createReceiptJWS,
  extractPublicKeyFromKid,
  verifyOfferSignatureJWS,
  verifyReceiptSignatureJWS,
  type JWSSigner,
} from "../src/offer-receipt";
import {
  createES256Signer,
  createEdDSASigner,
  createPS256Signer,
  encodeMultibaseKey,
  generateES256KeyPair,
  generateEd25519KeyPair,
  generatePS256KeyPair,
  toBareJWK,
} from "./offer-receipt-test-utils";

const RESOURCE_URL = "https://api.example.com/resource";
const DID_WEB = "did:web:api.example.com";

const OFFER_INPUT = {
  acceptIndex: 0,
  scheme: "exact",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  amount: "10000",
};

const RECEIPT_INPUT = {
  resourceUrl: RESOURCE_URL,
  payer: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  network: "eip155:8453",
};

interface TestKey {
  /** Public JWK with no `alg` member */
  publicKeyJWK: jose.JWK;
  createSigner: (kid: string) => JWSSigner;
}

const KEY_TYPES: { alg: string; generate: () => Promise<TestKey> }[] = [
  {
    alg: "EdDSA",
    generate: async () => {
      const { privateKey, publicKeyJWK } = await generateEd25519KeyPair();
      return {
        publicKeyJWK: toBareJWK(publicKeyJWK),
        createSigner: kid => createEdDSASigner(privateKey, kid),
      };
    },
  },
  {
    alg: "ES256",
    generate: async () => {
      const { privateKey, publicKeyJWK } = await generateES256KeyPair();
      return {
        publicKeyJWK: toBareJWK(publicKeyJWK),
        createSigner: kid => createES256Signer(privateKey, kid),
      };
    },
  },
];

/**
 * Serve a DID document for DID_WEB with a single verification method
 *
 * @param key - The verification method's key, as publicKeyJwk or publicKeyMultibase
 */
function mockDidDocument(key: { publicKeyJwk: jose.JWK } | { publicKeyMultibase: string }): void {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () =>
      Promise.resolve({
        id: DID_WEB,
        verificationMethod: [
          { id: `${DID_WEB}#key-1`, type: "Multikey", controller: DID_WEB, ...key },
        ],
      }),
  });
}

describe.each(KEY_TYPES)("JWS verification with $alg", ({ alg, generate }) => {
  let originalFetch: typeof global.fetch;
  let key: TestKey;

  beforeEach(async () => {
    originalFetch = global.fetch;
    key = await generate();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  /**
   * Sign an offer and a receipt under the given kid and verify both
   *
   * @param kid - The kid to sign with
   * @param publicKey - Public key to pass to the verifier, or none to resolve it from the kid
   */
  async function expectOfferAndReceiptToVerify(kid: string, publicKey?: jose.JWK): Promise<void> {
    const signer = key.createSigner(kid);
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const receipt = await createReceiptJWS(RECEIPT_INPUT, signer);

    const offerPayload = await verifyOfferSignatureJWS(offer, publicKey);
    const receiptPayload = await verifyReceiptSignatureJWS(receipt, publicKey);

    expect(offerPayload.resourceUrl).toBe(RESOURCE_URL);
    expect(offerPayload.amount).toBe("10000");
    expect(receiptPayload.resourceUrl).toBe(RESOURCE_URL);
    expect(receiptPayload.payer).toBe(RECEIPT_INPUT.payer);
  }

  it("verifies with a did:key kid", async () => {
    await expectOfferAndReceiptToVerify(`did:key:${encodeMultibaseKey(key.publicKeyJWK)}`);
  });

  it("verifies with a did:jwk kid whose JWK has no alg", async () => {
    const kid = `did:jwk:${jose.base64url.encode(JSON.stringify(key.publicKeyJWK))}#0`;
    await expectOfferAndReceiptToVerify(kid);
  });

  it("verifies with a did:web publicKeyJwk that has no alg", async () => {
    mockDidDocument({ publicKeyJwk: key.publicKeyJWK });
    await expectOfferAndReceiptToVerify(`${DID_WEB}#key-1`);
  });

  it("verifies with a did:web publicKeyMultibase", async () => {
    mockDidDocument({ publicKeyMultibase: encodeMultibaseKey(key.publicKeyJWK) });
    await expectOfferAndReceiptToVerify(`${DID_WEB}#key-1`);
  });

  it("verifies with a caller-supplied JWK that has no alg", async () => {
    await expectOfferAndReceiptToVerify(`${DID_WEB}#key-1`, key.publicKeyJWK);
  });

  it("verifies with a JWK that declares its alg", async () => {
    const jwk = { ...key.publicKeyJWK, alg };
    await expectOfferAndReceiptToVerify(`${DID_WEB}#key-1`, jwk);
    await expectOfferAndReceiptToVerify(`did:jwk:${jose.base64url.encode(JSON.stringify(jwk))}#0`);
  });

  it("resolves a did:key without being given an algorithm", async () => {
    const publicKey = await extractPublicKeyFromKid(
      `did:key:${encodeMultibaseKey(key.publicKeyJWK)}`,
    );
    expect(publicKey.type).toBe("public");
  });

  it("resolves a did:jwk whose JWK has no alg, with or without the algorithm", async () => {
    const kid = `did:jwk:${jose.base64url.encode(JSON.stringify(key.publicKeyJWK))}`;
    expect((await extractPublicKeyFromKid(kid)).type).toBe("public");
    expect((await extractPublicKeyFromKid(kid, alg)).type).toBe("public");
  });

  it("resolves a did:web publicKeyJwk that has no alg without being given an algorithm", async () => {
    mockDidDocument({ publicKeyJwk: key.publicKeyJWK });
    const publicKey = await extractPublicKeyFromKid(`${DID_WEB}#key-1`);
    expect(publicKey.type).toBe("public");
  });

  it("rejects an offer and a receipt signed by a different key", async () => {
    const other = await generate();
    const signer = other.createSigner(`did:key:${encodeMultibaseKey(key.publicKeyJWK)}`);
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const receipt = await createReceiptJWS(RECEIPT_INPUT, signer);

    await expect(verifyOfferSignatureJWS(offer)).rejects.toThrow("signature verification failed");
    await expect(verifyReceiptSignatureJWS(receipt)).rejects.toThrow(
      "signature verification failed",
    );
    await expect(verifyOfferSignatureJWS(offer, key.publicKeyJWK)).rejects.toThrow(
      "signature verification failed",
    );
  });

  it("rejects a tampered payload", async () => {
    const signer = key.createSigner(`did:key:${encodeMultibaseKey(key.publicKeyJWK)}`);
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const [header, payload, signature] = offer.signature.split(".");
    const tamperedPayload = jose.base64url.encode(
      new TextDecoder().decode(jose.base64url.decode(payload)).replace("10000", "1"),
    );

    await expect(
      verifyOfferSignatureJWS({ ...offer, signature: `${header}.${tamperedPayload}.${signature}` }),
    ).rejects.toThrow("signature verification failed");
  });

  it("rejects a JWS whose header alg does not match the key", async () => {
    const mismatchedAlg = alg === "EdDSA" ? "ES256" : "EdDSA";
    const signer = {
      ...key.createSigner(`did:key:${encodeMultibaseKey(key.publicKeyJWK)}`),
      algorithm: mismatchedAlg,
    };
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);

    await expect(verifyOfferSignatureJWS(offer)).rejects.toThrow();
    await expect(verifyOfferSignatureJWS(offer, key.publicKeyJWK)).rejects.toThrow();
  });
});

describe("JWS header alg and JWK alg", () => {
  it("verifies an RSA key that has no alg with the header alg", async () => {
    const { privateKey, publicKeyJWK } = await generatePS256KeyPair();
    const kid = `did:jwk:${jose.base64url.encode(JSON.stringify(publicKeyJWK))}#0`;
    const offer = await createOfferJWS(
      RESOURCE_URL,
      OFFER_INPUT,
      createPS256Signer(privateKey, kid),
    );

    expect((await verifyOfferSignatureJWS(offer)).amount).toBe("10000");
    expect((await verifyOfferSignatureJWS(offer, publicKeyJWK)).amount).toBe("10000");
  });

  it("verifies with the header alg when the JWK declares another alg the key supports", async () => {
    const { privateKey, publicKeyJWK } = await generatePS256KeyPair();
    const jwk = { ...publicKeyJWK, alg: "RS256" };
    const kid = `did:jwk:${jose.base64url.encode(JSON.stringify(jwk))}#0`;
    const signer = createPS256Signer(privateKey, kid);
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const receipt = await createReceiptJWS(RECEIPT_INPUT, signer);

    expect((await verifyOfferSignatureJWS(offer)).amount).toBe("10000");
    expect((await verifyOfferSignatureJWS(offer, jwk)).amount).toBe("10000");
    expect((await verifyReceiptSignatureJWS(receipt)).payer).toBe(RECEIPT_INPUT.payer);
  });

  it("rejects a header alg the key does not support, whatever alg the JWK declares", async () => {
    const { privateKey, publicKeyJWK } = await generateES256KeyPair();
    const jwk = { ...toBareJWK(publicKeyJWK), alg: "ES256" };
    const kid = `did:jwk:${jose.base64url.encode(JSON.stringify(jwk))}#0`;
    const signer = { ...createES256Signer(privateKey, kid), algorithm: "ES384" };
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const receipt = await createReceiptJWS(RECEIPT_INPUT, signer);

    await expect(verifyOfferSignatureJWS(offer)).rejects.toThrow();
    await expect(verifyOfferSignatureJWS(offer, jwk)).rejects.toThrow();
    await expect(verifyReceiptSignatureJWS(receipt)).rejects.toThrow();
  });
});
