import { describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes, sha256, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  CLEARING_EMPTY_ROOT,
  CLEARING_MAX_RESPONSE_BYTES,
  CLEARING_ZERO_ADDRESS,
} from "../../../src/clearing/constants";
import {
  decodeEntryReceipt,
  encodePayRequest,
  encodeUvarint,
  payRequestDigest,
} from "../../../src/clearing/encoding";
import {
  ClearingOperatorClient,
  ClearingOperatorError,
  fetchClearingDeployment,
} from "../../../src/clearing/operator";
import { nextStateForRequest, verifyReceipt } from "../../../src/clearing/receipt";
import {
  buildStateTypedData,
  deploymentChainId,
  deploymentId,
  operatorAckDigest,
  recoverStateSigner,
  validateDeployment,
} from "../../../src/clearing/signature";
import { creditsRoot, paymentsRoot, verifyOpening } from "../../../src/clearing/tree";
import {
  type ClearingDeployment,
  type ClearingEntry,
  type ClearingPayRequest,
  type ClearingPayResponse,
  compareAddress,
  computeClearingFee,
  decodePayRequestPayload,
  parseBytes32,
  parseCanonicalSignature,
  parseCurrentEpochResponse,
  parseFeeRule,
  parseHexBytes,
  parseStrictAddress,
  parseU32Number,
  parseU64String,
} from "../../../src/clearing/types";

import { sepoliaRule } from "./fixtures/sepoliaRule";

const BASE_DEPLOYMENT: ClearingDeployment = {
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  operator: "0x6473E0E83Eb43fA19c144f09d08D5165F64F30F2",
  feeAccount: "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D",
  operatorUrl: "https://operator.example/",
  settlement: "0x8De03F800104B52a9105475d1213E2e614f8C561",
  salt: "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca",
};

describe("clearing parsers and signature validation", () => {
  it("parses canonical u64 strings and refuses invalid forms", () => {
    expect(parseU64String("0")).toBe(0n);
    expect(parseU64String("18446744073709551615")).toBe((1n << 64n) - 1n);
    for (const bad of ["", "01", "-1", "+1", "1.5", "18446744073709551616", 10, null]) {
      expect(() => parseU64String(bad)).toThrow();
    }
  });

  it("parses uint32 numbers and refuses invalid forms", () => {
    expect(parseU32Number(0)).toBe(0);
    expect(parseU32Number(0xffffffff)).toBe(0xffffffff);
    for (const bad of [-1, 1.5, 0x100000000, "1", null]) {
      expect(() => parseU32Number(bad)).toThrow();
    }
  });

  it("validates strict EVM addresses including mixed-case EIP-55 checksums", () => {
    const valid = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    expect(parseStrictAddress(valid)).toBe(valid);
    expect(parseStrictAddress(valid.toLowerCase())).toBe(valid);
    expect(parseStrictAddress(valid.toUpperCase().replace("0X", "0x"))).toBe(valid);
    // Flip a single letter's case to break EIP-55 checksum
    const badChecksum = "0x036cbD53842c5426634e7929541eC2318f3dCF7e";
    expect(() => parseStrictAddress(badChecksum)).toThrow(/checksum/);
    expect(() => parseStrictAddress("0x1234")).toThrow();
    expect(() => parseStrictAddress(123)).toThrow();
  });

  it("validates bytes32, hex bytes, and canonical secp256k1 signatures", () => {
    expect(parseBytes32(CLEARING_EMPTY_ROOT)).toBe(CLEARING_EMPTY_ROOT);
    expect(() => parseBytes32("0x1234")).toThrow();
    expect(parseHexBytes("0xabcd")).toBe("0xabcd");
    expect(() => parseHexBytes("0xabc")).toThrow();

    const r1 = "00".repeat(31) + "01";
    const sLow = "00".repeat(31) + "01";
    expect(parseCanonicalSignature(`0x${r1}${sLow}1b`)).toBe(`0x${r1}${sLow}1b`);
    expect(parseCanonicalSignature(`0x${r1}${sLow}1c`)).toBe(`0x${r1}${sLow}1c`);

    // Invalid v (0, 1, 26, 29)
    expect(() => parseCanonicalSignature(`0x${r1}${sLow}00`)).toThrow(/v must be 27 or 28/);
    expect(() => parseCanonicalSignature(`0x${r1}${sLow}1d`)).toThrow(/v must be 27 or 28/);
    // r == 0 and r >= N
    expect(() => parseCanonicalSignature(`0x${"00".repeat(32)}${sLow}1b`)).toThrow(
      /r is out of range/,
    );
    expect(() => parseCanonicalSignature(`0x${"ff".repeat(32)}${sLow}1b`)).toThrow(
      /r is out of range/,
    );
    // s == 0 and high-s (> N/2)
    expect(() => parseCanonicalSignature(`0x${r1}${"00".repeat(32)}1b`)).toThrow(
      /s is out of range/,
    );
    expect(() =>
      parseCanonicalSignature(
        `0x${r1}7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a11b`,
      ),
    ).toThrow(/high-s/);
    // Wrong length
    expect(() => parseCanonicalSignature("0x1234")).toThrow();
  });

  it("compares addresses by raw 20-byte order rather than EIP-55 ASCII", () => {
    const a = "0x00000000000000000000000000000000000000aA" as Hex;
    const b = "0x00000000000000000000000000000000000000bB" as Hex;
    expect(compareAddress(a, b)).toBeLessThan(0);
    expect(compareAddress(b, a)).toBeGreaterThan(0);
    expect(compareAddress(a, a)).toBe(0);
  });

  it("rejects unknown fields in decodePayRequestPayload", () => {
    expect(() => decodePayRequestPayload({ payRequest: {}, extra: 1 })).toThrow(/unexpected field/);
    expect(() =>
      decodePayRequestPayload({
        payRequest: {
          payerState: {
            epoch: "1",
            account: BASE_DEPLOYMENT.operator,
            payments: CLEARING_EMPTY_ROOT,
            previous: CLEARING_EMPTY_ROOT,
            bogus: true,
          },
          signature: `0x${"01".repeat(64)}1b`,
          credits: [],
          nextSignature: `0x${"01".repeat(64)}1b`,
          latest: CLEARING_EMPTY_ROOT,
        },
      }),
    ).toThrow(/unexpected field/);
  });

  it("validates deployment invariants and chain IDs", () => {
    const norm = validateDeployment(BASE_DEPLOYMENT);
    expect(norm.operatorUrl).toBe("https://operator.example");
    // Omitting operatorUrl resolves to the canonical URL for Base Sepolia and fails on unknown networks
    const canonical = validateDeployment({ ...BASE_DEPLOYMENT, operatorUrl: undefined });
    expect(canonical.operatorUrl).toBe("https://sepolia.micropayments.base.org");
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, network: "eip155:31337", operatorUrl: undefined }),
    ).toThrow(/operator URL/);
    expect(deploymentChainId("eip155:84532")).toBe(84532n);
    expect(() => deploymentChainId("eip155:0")).toThrow();
    expect(() => deploymentChainId("solana:mainnet")).toThrow();
    expect(() => validateDeployment({ ...BASE_DEPLOYMENT, operatorUrl: "   " })).toThrow(
      /operator URL/,
    );
    expect(() => validateDeployment({ ...BASE_DEPLOYMENT, asset: CLEARING_ZERO_ADDRESS })).toThrow(
      /asset/,
    );
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, operator: CLEARING_ZERO_ADDRESS }),
    ).toThrow(/operator/);
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, feeAccount: CLEARING_ZERO_ADDRESS }),
    ).toThrow(/fee account/);
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, settlement: CLEARING_ZERO_ADDRESS }),
    ).toThrow(/settlement/);
    expect(() => validateDeployment({ ...BASE_DEPLOYMENT, salt: `0x${"00".repeat(32)}` })).toThrow(
      /salt/,
    );
  });
});

describe("clearing Merkle tree, encoding, and receipt negative cases", () => {
  it("handles 1, 2, and 3-leaf odd-trailing trees and rejects malformed openings", () => {
    const entries: ClearingEntry[] = [
      { recipient: "0x0000000000000000000000000000000000000001", cumulative: "10" },
      { recipient: "0x0000000000000000000000000000000000000002", cumulative: "20" },
      { recipient: "0x0000000000000000000000000000000000000003", cumulative: "30" },
    ];
    const r1 = paymentsRoot(entries.slice(0, 1));
    verifyOpening(entries[0], { position: 0, leafCount: 1, siblings: [] }, r1);

    // Odd-trailing 3-leaf tree: verify all 3 positions including self-paired trailing leaf 2
    const r3 = paymentsRoot(entries);
    expect(r3).not.toBe(CLEARING_EMPTY_ROOT);
    const makeLeaf = (e: ClearingEntry, pos: number) => {
      const lb = new Uint8Array(40);
      lb.set(hexToBytes(e.recipient), 12);
      new DataView(lb.buffer).setBigUint64(32, BigInt(e.cumulative), false);
      const pb = new Uint8Array(36);
      new DataView(pb.buffer).setUint32(0, pos, false);
      pb.set(sha256(lb, "bytes"), 4);
      return sha256(pb, "bytes");
    };
    const l0 = makeLeaf(entries[0], 0);
    const l1 = makeLeaf(entries[1], 1);
    const l2 = makeLeaf(entries[2], 2);
    const p01 = sha256(Uint8Array.from([...l0, ...l1]), "bytes");
    const p22 = sha256(Uint8Array.from([...l2, ...l2]), "bytes");
    verifyOpening(
      entries[0],
      { position: 0, leafCount: 3, siblings: [bytesToHex(l1), bytesToHex(p22)] },
      r3,
    );
    verifyOpening(
      entries[1],
      { position: 1, leafCount: 3, siblings: [bytesToHex(l0), bytesToHex(p22)] },
      r3,
    );
    verifyOpening(entries[2], { position: 2, leafCount: 3, siblings: [bytesToHex(p01)] }, r3);
    // Invalid shape: position >= leafCount
    expect(() =>
      verifyOpening(entries[0], { position: 1, leafCount: 1, siblings: [] }, r1),
    ).toThrow(/invalid shape/);
    // Too many siblings (> 32)
    expect(() =>
      verifyOpening(
        entries[0],
        { position: 0, leafCount: 2, siblings: Array(33).fill(CLEARING_EMPTY_ROOT) },
        r1,
      ),
    ).toThrow(/invalid shape/);
    // Too few siblings
    expect(() =>
      verifyOpening(entries[0], { position: 0, leafCount: 2, siblings: [] }, r1),
    ).toThrow(/too few siblings/);
    // Unused siblings
    expect(() =>
      verifyOpening(entries[0], { position: 0, leafCount: 1, siblings: [CLEARING_EMPTY_ROOT] }, r1),
    ).toThrow(/unused siblings/);
    // Wrong root
    expect(() =>
      verifyOpening(entries[0], { position: 0, leafCount: 1, siblings: [] }, CLEARING_EMPTY_ROOT),
    ).toThrow(/does not prove/);
  });

  it("encodes multi-byte LEB128 uvarints and rejects malformed entryReceipts", () => {
    expect(Array.from(encodeUvarint(0))).toEqual([0]);
    expect(Array.from(encodeUvarint(128))).toEqual([0x80, 0x01]);
    expect(() => decodeEntryReceipt("0x1234")).toThrow(/too short/);
    // Oversized hex rejected before allocating bytes
    expect(() => decodeEntryReceipt(`0x${"00".repeat(1308)}`)).toThrow(/exceeds maximum size/);

    // Nonzero account padding in state (byte 8)
    const bad = new Uint8Array(104 + 130 + 32 + 8 + 4 + 4 + 1);
    bad[8] = 1;
    expect(() => decodeEntryReceipt(bytesToHex(bad))).toThrow(/nonzero account padding/);

    // Invalid signature in entry receipt
    const badSig = new Uint8Array(104 + 130 + 32 + 8 + 4 + 4 + 1);
    expect(() => decodeEntryReceipt(bytesToHex(badSig))).toThrow(/v must be 27 or 28/);

    // Wrong sibling length
    const badSib = new Uint8Array(104 + 130 + 32 + 8 + 4 + 4 + 1);
    // Fill canonical signatures
    badSib[104 + 31] = 1;
    badSib[104 + 63] = 1;
    badSib[104 + 64] = 27;
    badSib[104 + 65 + 31] = 1;
    badSib[104 + 65 + 63] = 1;
    badSib[104 + 65 + 64] = 27;
    badSib[badSib.length - 1] = 1; // claims 1 sibling but 0 bytes follow
    expect(() => decodeEntryReceipt(bytesToHex(badSib))).toThrow(/wrong sibling count/);
  });

  it("refuses tampered receipts in verifyReceipt", async () => {
    const payerAcct = privateKeyToAccount(
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    );
    const opAcct = privateKeyToAccount(
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    );
    const seller = "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c" as Hex;
    const d = validateDeployment({ ...BASE_DEPLOYMENT, operator: opAcct.address });
    const credits = [{ recipient: seller, amount: "1000" }];
    const root = creditsRoot(credits);
    const payerState = {
      epoch: "5",
      account: payerAcct.address,
      payments: root,
      previous: CLEARING_EMPTY_ROOT,
    };
    const sig = await payerAcct.signTypedData(buildStateTypedData(d, payerState));
    const nextSt = {
      epoch: "6",
      account: payerAcct.address,
      payments: root,
      previous: CLEARING_EMPTY_ROOT,
    };
    const nextSig = await payerAcct.signTypedData(buildStateTypedData(d, nextSt));
    const req: ClearingPayRequest = {
      payerState,
      signature: sig,
      credits,
      nextSignature: nextSig,
      latest: CLEARING_EMPTY_ROOT,
    };
    expect(nextStateForRequest(req)).toEqual(nextSt);
    expect(encodePayRequest(req).length).toBeGreaterThan(200);
    expect(await recoverStateSigner(d, payerState, sig)).toBe(payerAcct.address);

    const opSig = await opAcct.sign({ hash: operatorAckDigest(d, payerState) });
    const entryReceiptBytes = new Uint8Array(104 + 130 + 32 + 8 + 4 + 4 + 1);
    const dv = new DataView(entryReceiptBytes.buffer);
    dv.setBigUint64(0, 5n, false);
    entryReceiptBytes.set(hexToBytes(payerAcct.address), 8 + 12);
    entryReceiptBytes.set(hexToBytes(root), 8 + 32);
    entryReceiptBytes.set(hexToBytes(CLEARING_EMPTY_ROOT), 8 + 64);
    entryReceiptBytes.set(hexToBytes(sig), 104);
    entryReceiptBytes.set(hexToBytes(opSig), 104 + 65);
    entryReceiptBytes.set(hexToBytes(seller), 104 + 130 + 12);
    dv.setBigUint64(104 + 130 + 32, 1000n, false);
    dv.setUint32(104 + 130 + 40, 0, false);
    dv.setUint32(104 + 130 + 44, 1, false);
    entryReceiptBytes[entryReceiptBytes.length - 1] = 0;

    const goodResp: ClearingPayResponse = {
      requestDigest: payRequestDigest(req),
      ack: {
        epoch: "5",
        account: payerAcct.address,
        cumulativeDebit: "1000",
        payments: root,
        previous: CLEARING_EMPTY_ROOT,
        payerSignature: sig,
        operatorSignature: opSig,
      },
      receipts: [
        {
          recipient: seller,
          cumulative: "1000",
          opening: { position: 0, leafCount: 1, siblings: [] },
          entryReceipt: bytesToHex(entryReceiptBytes),
        },
      ],
    };

    const ok = await verifyReceipt(d, req, goodResp, seller, 1000n);
    expect(ok.cumulative).toBe("1000");

    // Wrong digest
    await expect(
      verifyReceipt(d, req, { ...goodResp, requestDigest: CLEARING_EMPTY_ROOT }, seller, 1000n),
    ).rejects.toThrow(/requestDigest/);

    // Wrong ack epoch
    await expect(
      verifyReceipt(d, req, { ...goodResp, ack: { ...goodResp.ack, epoch: "99" } }, seller, 1000n),
    ).rejects.toThrow(/neither of the request's states/);

    // Wrong payer signature
    await expect(
      verifyReceipt(
        d,
        req,
        { ...goodResp, ack: { ...goodResp.ack, payerSignature: nextSig } },
        seller,
        1000n,
      ),
    ).rejects.toThrow(/payer signature differs/);

    // Wrong operator signature
    const badOpSig = await payerAcct.sign({ hash: operatorAckDigest(d, payerState) });
    await expect(
      verifyReceipt(
        d,
        req,
        { ...goodResp, ack: { ...goodResp.ack, operatorSignature: badOpSig } },
        seller,
        1000n,
      ),
    ).rejects.toThrow(/operator signature/);

    // Missing payTo receipt
    await expect(
      verifyReceipt(d, req, { ...goodResp, receipts: [] }, seller, 1000n),
    ).rejects.toThrow(/no single receipt/);

    // Cumulative below requested amount
    await expect(verifyReceipt(d, req, goodResp, seller, 1001n)).rejects.toThrow(
      /does not cover the amount/,
    );

    // Duplicate payTo receipts
    await expect(
      verifyReceipt(
        d,
        req,
        { ...goodResp, receipts: [goodResp.receipts[0], goodResp.receipts[0]] },
        seller,
        1000n,
      ),
    ).rejects.toThrow(/no single receipt/);

    // Receipt JSON cumulative disagrees with entryReceipt
    await expect(
      verifyReceipt(
        d,
        req,
        { ...goodResp, receipts: [{ ...goodResp.receipts[0], cumulative: "2000" }] },
        seller,
        1000n,
      ),
    ).rejects.toThrow(/receipt fields differ/);
  });
});

describe("fetchClearingDeployment and ClearingOperatorClient", () => {
  it("fetches and verifies GET /v1/deployment while ignoring unknown fields", async () => {
    const norm = validateDeployment(BASE_DEPLOYMENT);
    const id = deploymentId(norm);
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("https://operator.example/v1/deployment");
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeDefined();
      return new Response(
        JSON.stringify({
          chainId: "84532",
          deploymentId: id,
          settlement: norm.settlement,
          salt: norm.salt,
          asset: norm.asset,
          operator: norm.operator,
          feeAccount: norm.feeAccount,
          genesisEpoch: "1",
          parameters: { epochSeconds: "60" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const got = await fetchClearingDeployment("eip155:84532", {
      operatorUrl: "https://operator.example/",
      fetch: mockFetch as typeof fetch,
    });
    expect(got).toEqual({ ...norm, epochSeconds: 60 });

    // Omitting operatorUrl uses the canonical Base Sepolia URL
    const canonicalFetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://sepolia.micropayments.base.org/v1/deployment");
      return new Response(
        JSON.stringify({
          chainId: "84532",
          deploymentId: id,
          settlement: norm.settlement,
          salt: norm.salt,
          asset: norm.asset,
          operator: norm.operator,
          feeAccount: norm.feeAccount,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const viaCanonical = await fetchClearingDeployment("eip155:84532", {
      fetch: canonicalFetch as typeof fetch,
    });
    expect(viaCanonical.operatorUrl).toBe("https://sepolia.micropayments.base.org");
    expect(viaCanonical.epochSeconds).toBeUndefined();

    // Default globalThis.fetch does not bind `this` to options object (edge runtime compatibility)
    const origFetch = globalThis.fetch;
    globalThis.fetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
      expect(this).toBe(globalThis);
      return (mockFetch as typeof fetch)(...args);
    } as typeof fetch;
    try {
      const viaDefault = await fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example/",
      });
      expect(viaDefault).toEqual({ ...norm, epochSeconds: 60 });
    } finally {
      globalThis.fetch = origFetch;
    }

    // Invalid parameters.epochSeconds is rejected
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () =>
          new Response(
            JSON.stringify({
              chainId: "84532",
              deploymentId: id,
              settlement: norm.settlement,
              salt: norm.salt,
              asset: norm.asset,
              operator: norm.operator,
              feeAccount: norm.feeAccount,
              parameters: { epochSeconds: "0" },
            }),
            { status: 200 },
          )) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "malformed_response" });
    expect(() => validateDeployment({ ...BASE_DEPLOYMENT, epochSeconds: 0 })).toThrow(
      /epochSeconds/,
    );
  });

  it("preserves the operator size error when cancellation rejects", async () => {
    const cancel = vi.fn().mockRejectedValue(new Error("cleanup failed"));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(CLEARING_MAX_RESPONSE_BYTES + 1));
      },
      cancel,
    });
    await expect(
      fetchClearingDeployment(BASE_DEPLOYMENT.network, {
        operatorUrl: BASE_DEPLOYMENT.operatorUrl,
        fetch: async () => new Response(body),
      }),
    ).rejects.toMatchObject({
      code: "malformed_response",
      status: 200,
      message: "operator response body too large",
    });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    [200, "malformed_response"],
    [302, "gateway_error"],
    [502, "gateway_error"],
  ] as const)(
    "reports HTTP %i operator errors while a tee branch stays open",
    async (status, code) => {
      const [body, other] = new ReadableStream<Uint8Array>({
        start(controller) {
          if (status === 200) {
            controller.enqueue(new Uint8Array(CLEARING_MAX_RESPONSE_BYTES + 1));
          }
        },
      }).tee();
      try {
        await expect(
          fetchClearingDeployment(BASE_DEPLOYMENT.network, {
            operatorUrl: BASE_DEPLOYMENT.operatorUrl,
            fetch: async () => new Response(body, { status }),
          }),
        ).rejects.toMatchObject({ code, status });
      } finally {
        await other.cancel();
      }
    },
  );

  it("refuses mismatched network/deploymentId, redirects, gateway/stream errors, and malformed refusals", async () => {
    const norm = validateDeployment(BASE_DEPLOYMENT);
    const id = deploymentId(norm);

    // Mismatched expected network
    await expect(
      fetchClearingDeployment("eip155:8453", {
        operatorUrl: "https://operator.example",
        fetch: (async () =>
          new Response(
            JSON.stringify({
              chainId: "84532",
              deploymentId: id,
              settlement: norm.settlement,
              salt: norm.salt,
              asset: norm.asset,
              operator: norm.operator,
              feeAccount: norm.feeAccount,
            }),
            { status: 200 },
          )) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "malformed_response" });

    // Mismatched deploymentId
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () =>
          new Response(
            JSON.stringify({
              chainId: "84532",
              deploymentId: CLEARING_EMPTY_ROOT,
              settlement: norm.settlement,
              salt: norm.salt,
              asset: norm.asset,
              operator: norm.operator,
              feeAccount: norm.feeAccount,
            }),
            { status: 200 },
          )) as typeof fetch,
      }),
    ).rejects.toThrow(/deploymentId/);

    // Redirect treated as gateway error
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () =>
          new Response(null, {
            status: 302,
            headers: { Location: "https://evil.example" },
          })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "gateway_error", status: 302 });

    // 502 without refusal header -> gateway_error
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () => new Response("bad gateway", { status: 502 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "gateway_error", status: 502 });

    // Non-JSON 200 -> malformed_response
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () => new Response("not json", { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "malformed_response", status: 200 });

    // >16 MiB streamed response rejected before full buffering
    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(17 * 1024 * 1024));
        controller.close();
      },
    });
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () => new Response(hugeStream, { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "malformed_response" });

    // Structured refusal with Retry-After
    const op = new ClearingOperatorClient(
      "https://operator.example",
      (async () =>
        new Response(JSON.stringify({ error: { code: "busy", message: "try later" } }), {
          status: 503,
          headers: { "X-Micropayments-Refusal": "true", "Retry-After": "3" },
        })) as typeof fetch,
    );
    await expect(
      op.prepare(norm.operator, [{ recipient: norm.feeAccount, amount: "100" }]),
    ).rejects.toMatchObject({
      name: "ClearingOperatorError",
      code: "busy",
      status: 503,
      retryAfterSeconds: 3,
    });

    // Malformed refusal payloads (invalid JSON, missing error, empty/invalid code)
    for (const badBody of [
      "{bad",
      "{}",
      JSON.stringify({ error: { code: "" } }),
      JSON.stringify({ error: { code: "bad space code!" } }),
    ]) {
      const badRefusalOp = new ClearingOperatorClient(
        "https://operator.example",
        (async () =>
          new Response(badBody, {
            status: 422,
            headers: { "X-Micropayments-Refusal": "true" },
          })) as typeof fetch,
      );
      await expect(
        badRefusalOp.prepare(norm.operator, [{ recipient: norm.feeAccount, amount: "100" }]),
      ).rejects.toMatchObject({ code: "malformed_response", status: 422 });
    }

    // Malformed prepare JSON shape
    const badPrepareOp = new ClearingOperatorClient(
      "https://operator.example",
      (async () => new Response(JSON.stringify({ bad: true }), { status: 200 })) as typeof fetch,
    );
    await expect(
      badPrepareOp.prepare(norm.operator, [{ recipient: norm.feeAccount, amount: "100" }]),
    ).rejects.toMatchObject({ code: "malformed_response" });

    // Transport error
    const failingOp = new ClearingOperatorClient("https://operator.example", (async () => {
      throw new Error("socket closed");
    }) as typeof fetch);
    await expect(
      failingOp.prepare(norm.operator, [{ recipient: norm.feeAccount, amount: "100" }]),
    ).rejects.toBeInstanceOf(ClearingOperatorError);

    // Trailing ? or # and remote plaintext http:// in operatorUrl are rejected; loopback http:// is allowed
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, operatorUrl: "https://operator.example?" }),
    ).toThrow(/operator URL/);
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, operatorUrl: "https://operator.example#" }),
    ).toThrow(/operator URL/);
    expect(() =>
      validateDeployment({ ...BASE_DEPLOYMENT, operatorUrl: "http://operator.example" }),
    ).toThrow(/operator URL/);
    for (const loopback of [
      "http://localhost:7641",
      "http://127.0.0.1:7641",
      "http://[::1]:7641",
    ]) {
      expect(validateDeployment({ ...BASE_DEPLOYMENT, operatorUrl: loopback }).operatorUrl).toBe(
        loopback,
      );
    }

    // genesisEpoch present and zero or invalid is rejected
    for (const badGenesis of ["0", "abc", 1]) {
      await expect(
        fetchClearingDeployment("eip155:84532", {
          operatorUrl: "https://operator.example",
          fetch: (async () =>
            new Response(
              JSON.stringify({
                chainId: "84532",
                deploymentId: id,
                settlement: norm.settlement,
                salt: norm.salt,
                asset: norm.asset,
                operator: norm.operator,
                feeAccount: norm.feeAccount,
                genesisEpoch: badGenesis,
              }),
              { status: 200 },
            )) as typeof fetch,
        }),
      ).rejects.toMatchObject({ code: "malformed_response" });
    }

    // Response body is cancelled on gateway_error to avoid socket leaks
    let cancelled = false;
    const leakStream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () => new Response(leakStream, { status: 502 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "gateway_error", status: 502 });
    expect(cancelled).toBe(true);

    // Non-integer or > 2^31 - 1 timeoutMs is rejected
    for (const badTimeout of [0.5, 2_147_483_648, Number.NaN]) {
      await expect(
        fetchClearingDeployment("eip155:84532", {
          operatorUrl: "https://operator.example",
          timeoutMs: badTimeout,
        }),
      ).rejects.toThrow(/timeoutMs/);
      expect(
        () => new ClearingOperatorClient("https://operator.example", undefined, badTimeout),
      ).toThrow(/timeoutMs/);
    }

    // Invalid UTF-8 response body is rejected as malformed_response
    const badUtf8 = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff, 0xfe]));
        controller.close();
      },
    });
    await expect(
      fetchClearingDeployment("eip155:84532", {
        operatorUrl: "https://operator.example",
        fetch: (async () => new Response(badUtf8, { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "malformed_response", status: 200 });
  });

  it.each([
    ["version", 2],
    ["flatMicro", "1000000001"],
    ["ratePpm", 200_001],
    ["minMicro", "1000000001"],
    ["maxMicro", "0"],
    ["maxMicro", "10000000001"],
  ] as const)("rejects invalid fee rule %s = %s", (field, value) => {
    expect(() => parseFeeRule({ ...sepoliaRule, [field]: value })).toThrow(new RegExp(field));
  });

  it("parses fee rules, computes clearing fees, and fetches GET /v1/epochs/current", async () => {
    expect(parseFeeRule(null)).toBeNull();
    expect(parseFeeRule(undefined)).toBeNull();
    expect(parseFeeRule(sepoliaRule)).toEqual(sepoliaRule);
    expect(
      parseFeeRule({
        version: 1,
        flatMicro: "1000000000",
        ratePpm: 200_000,
        minMicro: "1000000000",
        maxMicro: "10000000000",
      }),
    ).toEqual({
      version: 1,
      flatMicro: "1000000000",
      ratePpm: 200_000,
      minMicro: "1000000000",
      maxMicro: "10000000000",
    });

    expect(() => parseFeeRule("bad")).toThrow(/object/);
    expect(() =>
      parseFeeRule({ ...sepoliaRule, minMicro: "20000000", maxMicro: "10000000" }),
    ).toThrow(/minMicro exceeds maxMicro/);
    expect(() =>
      parseFeeRule({ version: 1, flatMicro: "0", ratePpm: 0, minMicro: "0", maxMicro: null }),
    ).toThrow(/charges zero/);

    expect(computeClearingFee(sepoliaRule, 1n)).toBe(1n);
    expect(computeClearingFee(sepoliaRule, 100n)).toBe(1n);
    expect(computeClearingFee(sepoliaRule, 101n)).toBe(2n);
    expect(computeClearingFee(sepoliaRule, 1000n)).toBe(10n);
    expect(computeClearingFee(sepoliaRule, 50_000n)).toBe(10n);
    expect(
      computeClearingFee(
        { version: 1, flatMicro: "1000000000", ratePpm: 200_000, minMicro: "0", maxMicro: null },
        (1n << 64n) - 1n,
      ),
    ).toBe((((1n << 64n) - 1n) * 200_000n + 1_000_000_000n + 999_999n) / 1_000_000n);
    expect(
      computeClearingFee(
        { version: 1, flatMicro: "0", ratePpm: 2_000_000, minMicro: "0", maxMicro: null },
        (1n << 64n) - 1n,
      ),
    ).toBe((1n << 64n) - 1n);

    // Raw EpochView JSON from live operator (ignoring extra fields)
    const op = new ClearingOperatorClient("https://operator.example", (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      expect(String(input)).toBe("https://operator.example/v1/epochs/current");
      expect(init?.redirect).toBe("manual");
      expect((init?.headers as Record<string, string>)["Micropayments-Key"]).toBeUndefined();
      return new Response(
        JSON.stringify({
          epoch: "3983",
          operator: BASE_DEPLOYMENT.operator,
          settlement: BASE_DEPLOYMENT.settlement,
          deploymentId: CLEARING_EMPTY_ROOT,
          fee: { account: BASE_DEPLOYMENT.feeAccount, rule: sepoliaRule },
        }),
        { status: 200 },
      );
    }) as typeof fetch);
    expect(await op.currentEpoch()).toEqual({
      epoch: "3983",
      operator: BASE_DEPLOYMENT.operator,
      settlement: BASE_DEPLOYMENT.settlement,
      deploymentId: CLEARING_EMPTY_ROOT,
      fee: { account: BASE_DEPLOYMENT.feeAccount, rule: sepoliaRule },
    });

    expect(parseCurrentEpochResponse({ epoch: "10", fee: null })).toEqual({
      epoch: "10",
      fee: null,
    });
    expect(
      parseCurrentEpochResponse({
        epoch: "10",
        fee: { account: BASE_DEPLOYMENT.feeAccount, rule: null },
      }),
    ).toEqual({
      epoch: "10",
      fee: { account: BASE_DEPLOYMENT.feeAccount, rule: null },
    });
    expect(() => parseCurrentEpochResponse({ epoch: "0", fee: null })).toThrow(/out of range/);
    expect(() =>
      parseCurrentEpochResponse({
        epoch: "10",
        fee: { account: BASE_DEPLOYMENT.feeAccount, rule: { ...sepoliaRule, ratePpm: 200_001 } },
      }),
    ).toThrow(/ratePpm/);

    const badOp = new ClearingOperatorClient(
      "https://operator.example",
      (async () => new Response(JSON.stringify({ epoch: "0" }), { status: 200 })) as typeof fetch,
    );
    await expect(badOp.currentEpoch()).rejects.toMatchObject({ code: "malformed_response" });
  });
});
