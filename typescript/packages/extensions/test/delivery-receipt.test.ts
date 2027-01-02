/**
 * Tests for version-2 delivery-binding receipts (proof-of-delivery, §5.6)
 */

import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashTypedData } from "viem";
import type { SettleResultContext } from "@x402/core/types";

import {
  createReceiptEIP712,
  createReceiptDomain,
  createJWS,
  verifyReceiptSignatureJWSWithHeaderJwk,
  hashReceiptTypedData,
  verifyReceiptMatchesOffer,
  type DecodedOffer,
  type SignTypedDataFn,
  createEIP712OfferReceiptIssuer,
  createOfferReceiptExtension,
  createReceiptJWS,
  extractReceiptPayload,
  hashResponseBody,
  receiptTypesForVersion,
  RECEIPT_TYPES,
  RECEIPT_TYPES_V2,
  verifyReceiptSignatureEIP712,
  verifyReceiptSignatureJWS,
  type EIP712SignedReceipt,
} from "../src/offer-receipt";

import { createES256KSigner, generateES256KKeyPair } from "./offer-receipt-test-utils";

const account = privateKeyToAccount(generatePrivateKey());
const sign: SignTypedDataFn = p => account.signTypedData(p);
const RESOURCE = "https://api.example.com/premium-data";
const NETWORK = "eip155:8453";
const BODY = { registered: true, country: "AT" };
const input = { resourceUrl: RESOURCE, payer: account.address, network: NETWORK };
const requirements: SettleResultContext["requirements"] = {
  network: NETWORK,
  scheme: "exact",
  amount: "500",
  asset: "USD",
  payTo: account.address,
  maxTimeoutSeconds: 60,
  extra: {},
};
const settlement: SettleResultContext = {
  phase: "after-handler",
  requirements,
  result: { success: true, payer: account.address, network: NETWORK, transaction: "0xtest" },
  declaredExtensions: {},
  paymentPayload: { x402Version: 2, accepted: requirements, payload: {} },
};
const digest = (body: string | Uint8Array) =>
  "0x" + createHash("sha256").update(body).digest("hex");

describe("hashResponseBody (§5.6)", () => {
  it.each([{ a: 1 }, [1, 2]])("rejects parsed JSON in raw mode: %j", async body => {
    await expect(hashResponseBody(body, "raw")).rejects.toThrow("raw response hashing requires");
  });

  it("hashes the original u64 JSON bytes without parsing or rounding", async () => {
    const original = '{"id":18446744073709551615}';
    const bytes = new TextEncoder().encode(original);
    const result = await hashResponseBody(bytes, "raw");
    expect(result.hash).toBe("0x" + createHash("sha256").update(bytes).digest("hex"));
    await expect(hashResponseBody(JSON.parse(original), "jcs")).rejects.toThrow(
      "large response integers",
    );
    const rounded = await hashResponseBody(JSON.stringify(JSON.parse(original)), "raw");
    expect(result.hash).not.toBe(rounded.hash);
  });

  it("keeps literal JSON scalars distinct from the original HTTP text", async () => {
    expect((await hashResponseBody(false, "jcs")).hash).toBe(digest("false"));
    expect((await hashResponseBody(null, "jcs")).hash).toBe(digest("null"));
    expect((await hashResponseBody(0, "jcs")).hash).toBe(digest("0"));
  });

  it("uses RFC 8785 string escapes and preserves string-encoded u64 values", async () => {
    const body = { z: "18446744073709551615", a: "line\n\t\b\f\r" };
    const expected = JSON.stringify({ a: body.a, z: body.z });
    const result = await hashResponseBody(body, "jcs");
    expect(result.hash).toBe("0x" + createHash("sha256").update(expected).digest("hex"));
  });

  it.each([
    new Uint8Array([1, 2]),
    { n: Infinity },
    { n: NaN },
    { missing: undefined },
    { date: new Date(0) },
    { invalid: "\ud800" },
    { "\udfff": 1 },
  ])("rejects non-I-JSON response input: %j", async body => {
    await expect(hashResponseBody(body, "jcs")).rejects.toThrow();
  });

  it("treats an explicitly JCS-encoded string as a JSON string value", async () => {
    const text = '{"a":1}';
    const result = await hashResponseBody(text, "jcs");
    expect(result.hash).toBe(
      "0x" + createHash("sha256").update(JSON.stringify(text)).digest("hex"),
    );
  });

  it("defaults to jcs for JSON values and is stable under key reordering", async () => {
    const a = await hashResponseBody({ a: 1, b: 2 });
    const b = await hashResponseBody({ b: 2, a: 1 });
    expect(a.encoding).toBe("jcs");
    expect(a.hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.hash).toBe(b.hash); // JCS canonicalization is order-independent
  });

  it("defaults to raw for strings/bytes and detects any byte change", async () => {
    const s = await hashResponseBody("hello");
    const s2 = await hashResponseBody("hello ");
    expect(s.encoding).toBe("raw");
    expect(s.hash).not.toBe(s2.hash);
  });

  it("raw and jcs differ for the same JSON (whitespace-sensitive vs canonical)", async () => {
    const raw = await hashResponseBody('{"a": 1}', "raw");
    const jcs = await hashResponseBody({ a: 1 }, "jcs");
    expect(raw.hash).not.toBe(jcs.hash);
  });
});

describe("receiptTypesForVersion (§5.5)", () => {
  it("selects v1 types for version 1 and v2 types for version 2", () => {
    expect(receiptTypesForVersion(1)).toBe(RECEIPT_TYPES);
    expect(receiptTypesForVersion(2)).toBe(RECEIPT_TYPES_V2);
    expect(RECEIPT_TYPES_V2.Receipt.map(f => f.name)).toContain("contentHash");
  });
});

describe("EIP-712 delivery receipt (v2)", () => {
  it("issues a version-2 receipt bound to the response and recovers the signer", async () => {
    const receipt = await createReceiptEIP712({ ...input, response: { body: BODY } }, sign);

    expect(receipt.payload.version).toBe(2);
    expect(createReceiptDomain(2).version).toBe("2");
    expect(createReceiptDomain().version).toBe("1");
    const { version, issuedAt, ...fields } = receipt.payload;
    expect(hashReceiptTypedData(receipt.payload)).toBe(
      hashTypedData({
        domain: { name: "x402 receipt", version: "2", chainId: 1 },
        types: RECEIPT_TYPES_V2,
        primaryType: "Receipt",
        message: { ...fields, version: BigInt(version), issuedAt: BigInt(issuedAt) },
      }),
    );
    expect(receipt.payload.contentHashAlg).toBe("sha256");
    expect(receipt.payload.contentHashEncoding).toBe("jcs");
    expect(receipt.payload.contentHash).toMatch(/^0x[0-9a-f]{64}$/);

    const { signer, payload } = await verifyReceiptSignatureEIP712(receipt);
    expect(signer.toLowerCase()).toBe(account.address.toLowerCase());

    // Attested delivery: recompute the digest over the delivered body.
    const recomputed = await hashResponseBody(BODY, payload.contentHashEncoding);
    expect(recomputed.hash).toBe(payload.contentHash);
  });

  it("detects a tampered response body (digest no longer matches)", async () => {
    const receipt = await createReceiptEIP712({ ...input, response: { body: BODY } }, sign);

    const tampered = { ...BODY, registered: false };
    const recomputed = await hashResponseBody(tampered, "jcs");
    expect(recomputed.hash).not.toBe(receipt.payload.contentHash);
  });

  it("keeps version-1 receipts unchanged when no response is bound", async () => {
    const receipt = await createReceiptEIP712(input, sign);
    const { version, issuedAt, ...fields } = receipt.payload;
    expect(hashReceiptTypedData(receipt.payload)).toBe(
      hashTypedData({
        domain: { name: "x402 receipt", version: "1", chainId: 1 },
        types: RECEIPT_TYPES,
        primaryType: "Receipt",
        message: { ...fields, version: BigInt(version), issuedAt: BigInt(issuedAt) },
      }),
    );

    expect(receipt.payload.version).toBe(1);
    expect(receipt.payload.contentHash).toBeUndefined();
    await expect(
      verifyReceiptSignatureEIP712({
        ...receipt,
        payload: { ...receipt.payload, amount: "12" },
      }),
    ).rejects.toThrow();
    const { signer } = await verifyReceiptSignatureEIP712(receipt);
    expect(signer.toLowerCase()).toBe(account.address.toLowerCase());
  });
});

describe("JWS delivery receipt (v2)", () => {
  it("carries the delivery-binding fields through a JWS roundtrip", async () => {
    const keyPair = await generateES256KKeyPair();
    const signer = await createES256KSigner(keyPair.privateKey, "did:web:example.com#key-1");
    const receipt = await createReceiptJWS(
      { resourceUrl: RESOURCE, payer: "0xabc", network: NETWORK, response: { body: BODY } },
      signer,
    );

    const payload = extractReceiptPayload(receipt);
    expect(payload.version).toBe(2);
    expect(payload.contentHashEncoding).toBe("jcs");

    const verified = await verifyReceiptSignatureJWS(receipt, keyPair.publicKey);
    expect(verified.contentHash).toBe(payload.contentHash);
    expect(verified).not.toHaveProperty("requestHash");
    expect(verified).not.toHaveProperty("amount");

    const recomputed = await hashResponseBody(BODY, "jcs");
    expect(verified.contentHash).toBe(recomputed.hash);
  });
});

describe("delivery binding through the settlement hook", () => {
  it.each([
    { enabled: true, body: Buffer.from('{"id":18446744073709551615}'), headers: {}, version: 2 },
    { enabled: true, body: Buffer.alloc(0), headers: {}, version: 2 },
    { enabled: false, body: Buffer.from("hello"), headers: {}, version: 1 },
    { enabled: true, body: undefined, headers: {}, version: 1 },
    {
      enabled: true,
      body: Buffer.from([0x1f, 0x8b]),
      headers: { "Content-Encoding": "gzip" },
      version: 1,
    },
    {
      enabled: true,
      body: Buffer.from("hello"),
      headers: { "content-encoding": "identity" },
      version: 2,
    },
  ])(
    "issues v$version for enabled=$enabled, headers=$headers",
    async ({ enabled, body, headers, version }) => {
      const issuer = createEIP712OfferReceiptIssuer(`did:pkh:${NETWORK}:${account.address}`, sign);
      const extension = createOfferReceiptExtension(issuer);
      const result = (await extension.enrichSettlementResponse!(
        { includeResponseDigest: enabled },
        {
          ...settlement,
          transportContext: {
            request: { adapter: { getUrl: () => RESOURCE } },
            responseBody: body,
            responseHeaders: headers,
          },
        },
      )) as { info: { receipt: EIP712SignedReceipt } };
      const verified = await verifyReceiptSignatureEIP712(result.info.receipt);
      expect(verified.signer.toLowerCase()).toBe(account.address.toLowerCase());
      expect(verified.payload.version).toBe(version);
      if (version === 2) {
        expect(verified.payload).toMatchObject({
          contentHashEncoding: "raw",
          amount: "",
          requestHash: "",
        });
        expect(verified.payload.contentHash).toBe(
          "0x" + createHash("sha256").update(body!).digest("hex"),
        );
      } else {
        expect(verified.payload.contentHash).toBeUndefined();
      }
    },
  );
});

describe("v2 delivery fields", () => {
  it("binds the request and price in the signed message", async () => {
    const requestBody = Buffer.from([0xff, 0x00, 0xab]);
    const receipt = await createReceiptEIP712(
      { ...input, response: { body: BODY, requestBody, amount: "12" } },
      sign,
    );
    const { payload, signer } = await verifyReceiptSignatureEIP712(receipt);
    expect(signer).toBe(account.address);
    expect(payload.requestHash).toBe(digest(requestBody));
    expect(payload.amount).toBe("12");
    for (const change of [
      { amount: "13" },
      { requestHash: digest("another") },
      { contentHash: digest("other") },
    ]) {
      const altered = await verifyReceiptSignatureEIP712({
        ...receipt,
        payload: { ...payload, ...change },
      });
      expect(altered.signer).not.toBe(account.address);
    }
    const offer = {
      resourceUrl: RESOURCE,
      network: NETWORK,
      amount: "13",
      scheme: "exact",
    } as DecodedOffer;
    expect(verifyReceiptMatchesOffer(receipt, offer, [account.address])).toBe(false);
    expect(verifyReceiptMatchesOffer(receipt, { ...offer, amount: "12" }, [account.address])).toBe(
      true,
    );
    expect(
      verifyReceiptMatchesOffer(receipt, { ...offer, scheme: "upto" }, [account.address]),
    ).toBe(true);
    expect(
      verifyReceiptMatchesOffer(receipt, { ...offer, scheme: "upto", amount: "11" }, [
        account.address,
      ]),
    ).toBe(false);
  });

  it("does not fold distinct case-sensitive payer addresses", async () => {
    const pair = await generateES256KKeyPair();
    const signer = await createES256KSigner(pair.privateKey, "did:web:example.com#k");
    const network = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
    // A synthetic Base58 address and its case-distinct spelling.
    const payer = "7TTGKXuhDL4XHeo2J2ZfKijhY4J8wYhPMHagzdUh6ZSQ";
    const receipt = await createReceiptJWS(
      { ...input, payer, network, response: { body: BODY, amount: "12" } },
      signer,
    );
    const offer = { resourceUrl: RESOURCE, network, amount: "12", scheme: "exact" } as DecodedOffer;
    expect(verifyReceiptMatchesOffer(receipt, offer, [payer])).toBe(true);
    expect(
      verifyReceiptMatchesOffer(receipt, offer, ["7tTGKXuhDL4XHeo2J2ZfKijhY4J8wYhPMHagzdUh6ZSQ"]),
    ).toBe(false);
  });

  it("validates v2 with resolved and embedded JWS keys", async () => {
    const pair = await generateES256KKeyPair();
    const signer = {
      ...(await createES256KSigner(pair.privateKey, "did:web:example.com#k")),
      jwk: pair.publicKey,
    };
    const receipt = await createReceiptJWS(
      { ...input, response: { body: "", requestBody: new Uint8Array(), amount: "0" } },
      signer,
    );
    const { payload } = await verifyReceiptSignatureJWSWithHeaderJwk(receipt);
    expect(payload).toMatchObject({
      amount: "0",
      requestHash: digest(""),
      contentHash: digest(""),
    });
    expect(await verifyReceiptSignatureJWS(receipt, pair.publicKey)).toEqual(payload);
    const invalid = {
      ...receipt,
      signature: await createJWS({ ...payload, contentHashAlg: "unknown" }, signer),
    };
    await expect(verifyReceiptSignatureJWSWithHeaderJwk(invalid)).rejects.toThrow();
    await expect(verifyReceiptSignatureJWS(invalid, pair.publicKey)).rejects.toThrow();
  });

  it.each([
    { version: 3 },
    { contentHash: "" },
    { contentHashEncoding: "unsupported" },
    { requestHash: "bad" },
    { amount: "0.1" },
    { amount: "01" },
  ])("rejects malformed or unknown bindings %j", async change => {
    const receipt = await createReceiptEIP712({ ...input, response: { body: BODY } }, sign);
    await expect(
      verifyReceiptSignatureEIP712({
        ...receipt,
        payload: { ...receipt.payload, ...change },
      } as EIP712SignedReceipt),
    ).rejects.toThrow();
  });
});

describe("settled amount and transport data", () => {
  const issuer = createEIP712OfferReceiptIssuer("did:web:example.com#k", sign);
  const extension = createOfferReceiptExtension(issuer, () => Buffer.from("original input"));
  const settle = async (transportContext: object, scheme = "exact", amount?: string) => {
    const response = (await extension.enrichSettlementResponse!(
      { includeResponseDigest: true, includeAmount: true },
      {
        ...settlement,
        requirements: { ...requirements, scheme },
        result: { ...settlement.result, amount },
        transportContext,
      },
    )) as { info: { receipt: EIP712SignedReceipt } };
    const verified = await verifyReceiptSignatureEIP712(response.info.receipt);
    expect(verified.signer).toBe(account.address);
    return verified.payload;
  };

  it("skips MCP results before delivery, on failure and without opt-in", async () => {
    const transportContext = {
      toolName: "test",
      resourceUrl: "mcp://tool/test",
      result: { content: [] },
    };
    const check = extension.enrichSettlementResponse!;
    const config = { includeResponseDigest: true };
    const context = { ...settlement, transportContext };
    expect(await check({}, context)).toBeUndefined();
    expect(await check(config, { ...context, phase: "before-handler" })).toBeUndefined();
    expect(
      await check(config, {
        ...context,
        transportContext: { ...transportContext, result: undefined },
      }),
    ).toBeUndefined();
    expect(
      await check(config, {
        ...context,
        transportContext: { ...transportContext, result: { content: [], isError: true } },
      }),
    ).toBeUndefined();
    expect(
      await check(config, { ...context, result: { ...context.result, success: false } }),
    ).toBeUndefined();
  });

  it("includes captured bytes and never substitutes the authorized maximum", async () => {
    const http = {
      request: { adapter: { getUrl: () => RESOURCE } },
      responseBody: Buffer.from("hello"),
    };
    expect(await settle(http)).toMatchObject({
      requestHash: digest("original input"),
      amount: "",
    });
    expect((await settle(http, "exact", "500")).amount).toBe("500");
    expect((await settle(http, "exact", "501")).amount).toBe("501");
    expect((await settle(http, "upto", "13")).amount).toBe("13");
    expect((await settle(http, "upto")).amount).toBe("");
  });

  it("includes explicitly false isError and structuredContent but excludes MCP metadata", async () => {
    const context = { toolName: "test", resourceUrl: "mcp://tool/test", arguments: {} };
    const result = {
      content: [],
      structuredContent: { b: 2, a: 1 },
      isError: false,
      _meta: { trace: "ignored" },
      extra: "ignore",
    };
    const bound = await settle({ ...context, result });
    expect(bound).toMatchObject({
      resourceUrl: context.resourceUrl,
      contentHashEncoding: "jcs",
      requestHash: "",
      contentHash: digest('{"content":[],"isError":false,"structuredContent":{"a":1,"b":2}}'),
    });
    const minimal = await settle({ ...context, result: { content: [] } });
    expect(minimal.contentHash).toBe(digest('{"content":[]}'));
    const explicit = await settle({ ...context, result: { content: [], isError: false } });
    expect(explicit.contentHash).toBe(digest('{"content":[],"isError":false}'));
  });
});
