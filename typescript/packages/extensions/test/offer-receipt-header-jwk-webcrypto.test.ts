/**
 * Header `jwk` verification against jose's WebCrypto build (see vitest.config.ts), the one
 * browsers, Workers, Deno and Bun load. Its imported keys are non-extractable unless `ext` is
 * set, and the thumbprint check exports them. jose's Node build ignores `ext`, so the Node run
 * of this file cannot catch that.
 */

import { describe, it, expect } from "vitest";
import * as jose from "jose";
import {
  createOfferJWS,
  createReceiptJWS,
  verifyOfferSignatureJWS,
  verifyOfferSignatureJWSWithHeaderJwk,
  verifyReceiptSignatureJWS,
  verifyReceiptSignatureJWSWithHeaderJwk,
} from "../src/offer-receipt";
import { createES256Signer, generateES256KeyPair } from "./offer-receipt-test-utils";

const RESOURCE_URL = "https://api.example.com/resource";

const OFFER_INPUT = {
  acceptIndex: 0,
  scheme: "exact",
  network: "eip155:8453",
  asset: "native",
  payTo: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  amount: "7500",
};

const RECEIPT_INPUT = {
  resourceUrl: RESOURCE_URL,
  payer: "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  network: "eip155:8453",
};

/**
 * Create a signer whose did:jwk names its alg, plus the matching public JWK
 *
 * @returns The signer without a header jwk, the public JWK and its thumbprint
 */
async function createDidJwkSigner() {
  const { privateKey, publicKeyJWK } = await generateES256KeyPair();
  const { kty, crv, x, y } = publicKeyJWK;
  const jwk: jose.JWK = { kty, crv, x, y, alg: "ES256" };
  const kid = `did:jwk:${jose.base64url.encode(JSON.stringify(jwk))}#0`;
  return {
    signer: createES256Signer(privateKey, kid),
    jwk,
    thumbprint: await jose.calculateJwkThumbprint(jwk),
  };
}

describe("header jwk verification across jose builds", () => {
  it("matches a header jwk to the key resolved from kid", async () => {
    const { signer, jwk } = await createDidJwkSigner();
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, { ...signer, jwk });
    const receipt = await createReceiptJWS(RECEIPT_INPUT, { ...signer, jwk });

    expect((await verifyOfferSignatureJWS(offer)).amount).toBe("7500");
    expect((await verifyReceiptSignatureJWS(receipt)).payer).toBe(RECEIPT_INPUT.payer);
  });

  it("matches a header jwk to a caller-supplied JWK", async () => {
    const { signer, jwk } = await createDidJwkSigner();
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, { ...signer, jwk });

    expect((await verifyOfferSignatureJWS(offer, jwk)).amount).toBe("7500");
  });

  it("returns the thumbprint when it falls back to kid", async () => {
    const { signer, thumbprint } = await createDidJwkSigner();
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const receipt = await createReceiptJWS(RECEIPT_INPUT, signer);

    expect((await verifyOfferSignatureJWSWithHeaderJwk(offer)).keyThumbprint).toBe(thumbprint);
    expect((await verifyReceiptSignatureJWSWithHeaderJwk(receipt)).keyThumbprint).toBe(thumbprint);
  });

  it("rejects a header jwk that differs from the key resolved from kid", async () => {
    const { signer } = await createDidJwkSigner();
    const { jwk: otherJwk } = await createDidJwkSigner();
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, { ...signer, jwk: otherJwk });

    await expect(verifyOfferSignatureJWS(offer)).rejects.toThrow(
      "JWS header jwk does not match the verification key",
    );
  });

  it("names the cause when a caller-supplied CryptoKey is not extractable", async () => {
    const { signer, jwk } = await createDidJwkSigner();
    const algorithm = { name: "ECDSA", namedCurve: "P-256" };
    const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    const offer = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, signer);
    const offerWithJwk = await createOfferJWS(RESOURCE_URL, OFFER_INPUT, { ...signer, jwk });

    expect((await verifyOfferSignatureJWS(offer, key)).amount).toBe("7500");
    await expect(verifyOfferSignatureJWS(offerWithJwk, key)).rejects.toThrow(
      "publicKey must be extractable to compare it with the JWS header jwk",
    );
  });
});
