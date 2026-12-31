import { afterEach, describe, expect, it, vi } from "vitest";
import { ExactAttoClientScheme, ExactAttoServerScheme, toClientAttoSigner } from "../../src";
import { decodeTransaction } from "../../src/block";
import { verifySignature } from "../../src/exact/facilitator/validate";
import { ACCOUNT, NOW, REQUIREMENTS, TRANSACTION } from "../fixture";

const privateKey = "01".repeat(32);
const makeClient = (account = ACCOUNT) =>
  new ExactAttoClientScheme(
    toClientAttoSigner({
      privateKey,
      nodeClient: { getAccount: async () => account },
      generateWork: async () => TRANSACTION.work,
    }),
  );

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Atto client", () => {
  it("builds and signs a native SEND with a monotonic timestamp and exact large balance", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const client = makeClient({
      ...ACCOUNT,
      height: 9_007_199_254_740_992n,
      balance: 17_999_999_999_999_999_999n,
      lastTransactionTimestamp: BigInt(NOW),
    });
    const result = await client.createPaymentPayload(2, REQUIREMENTS);
    const decoded = decodeTransaction(result.payload.transaction, "atto:local");
    expect(result.x402Version).toBe(2);
    expect(decoded.transaction.block).toMatchObject({
      height: "9007199254740993",
      timestamp: String(NOW + 1),
      balance: "17999999999499999999",
      amount: REQUIREMENTS.amount,
      receiverAddress: REQUIREMENTS.payTo,
    });
    expect(verifySignature(decoded)).toBe(true);
  });

  it("rejects unsupported version, network, and invalid method early", async () => {
    const client = makeClient();
    await expect(client.createPaymentPayload(1, REQUIREMENTS)).rejects.toThrow("v2");
    await expect(
      client.createPaymentPayload(2, { ...REQUIREMENTS, network: "atto:unknown" }),
    ).rejects.toThrow("supported Atto");
    await expect(
      client.createPaymentPayload(2, { ...REQUIREMENTS, extra: { paymentFlow: "upfront" } }),
    ).rejects.toThrow("authorization");
  });

  it("requires workerUrl or custom generateWork on non-local networks", async () => {
    const signer = toClientAttoSigner({ privateKey, nodeUrl: "https://node.example" });
    await expect(
      signer.generateWork({
        network: "atto:beta",
        timestamp: BigInt(NOW),
        previous: TRANSACTION.block.previous,
      }),
    ).rejects.toThrow("workerUrl");
  });

  it("rejects an unopened, underfunded or future sender state", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const signer = toClientAttoSigner({
      privateKey,
      nodeClient: { getAccount: async () => null },
      generateWork: async () => TRANSACTION.work,
    });
    await expect(
      new ExactAttoClientScheme(signer).createPaymentPayload(2, REQUIREMENTS),
    ).rejects.toThrow("unopened");
    await expect(
      new ExactAttoClientScheme(signer).createPaymentPayload(2, {
        ...REQUIREMENTS,
        payTo: signer.address,
      }),
    ).rejects.toThrow("must differ");
    await expect(
      makeClient({ ...ACCOUNT, balance: 1n }).createPaymentPayload(2, REQUIREMENTS),
    ).rejects.toThrow("Insufficient");
    await expect(
      makeClient({ ...ACCOUNT, version: 1 }).createPaymentPayload(2, REQUIREMENTS),
    ).rejects.toThrow("account version");
    await expect(
      makeClient({
        ...ACCOUNT,
        lastTransactionTimestamp: BigInt(NOW + 60_001),
      }).createPaymentPayload(2, REQUIREMENTS),
    ).rejects.toThrow("too far ahead");
  });

  it("rejects invalid work and work that took longer than the x402 deadline", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(NOW);
    const signer = toClientAttoSigner({
      privateKey: Buffer.alloc(32, 1),
      nodeClient: { getAccount: async () => ACCOUNT },
      generateWork: async () => "00".repeat(8),
    });
    await expect(
      new ExactAttoClientScheme(signer).createPaymentPayload(2, REQUIREMENTS),
    ).rejects.toThrow("Invalid Atto work");
    signer.generateWork = async () => {
      now.mockReturnValue(NOW + 60_001);
      return TRANSACTION.work;
    };
    await expect(
      new ExactAttoClientScheme(signer).createPaymentPayload(2, REQUIREMENTS),
    ).rejects.toThrow("expired");
    expect(() =>
      toClientAttoSigner({ privateKey: Buffer.alloc(10), nodeUrl: "https://node.example" }),
    ).toThrow("32 bytes");
  });

  it("uses the configured remote worker and validates the response shape", async () => {
    const signer = toClientAttoSigner({
      privateKey,
      nodeUrl: "https://node.example",
      workerUrl: "https://worker.example/",
    });
    const errorResponse = new Response("unavailable", { status: 503 });
    const cancel = vi.spyOn(errorResponse.body!, "cancel");
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ work: TRANSACTION.work }))
      .mockResolvedValueOnce(errorResponse)
      .mockResolvedValueOnce(Response.json({ nonce: TRANSACTION.work }));
    vi.stubGlobal("fetch", fetch);
    const request = {
      network: "atto:local",
      timestamp: BigInt(NOW),
      previous: TRANSACTION.block.previous,
    } as const;
    await expect(signer.generateWork(request)).resolves.toBe(TRANSACTION.work);
    expect(fetch).toHaveBeenCalledWith(
      "https://worker.example/works",
      expect.objectContaining({
        body: JSON.stringify({ network: "LOCAL", timestamp: NOW, target: request.previous }),
      }),
    );
    await expect(signer.generateWork(request)).rejects.toThrow("503");
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(signer.generateWork(request)).rejects.toThrow("missing work");
  });

  it("rejects invalid workerUrl values, preserves base paths, and ignores undefined nodeClient", async () => {
    for (const workerUrl of [
      "",
      "   ",
      "///",
      "https://",
      "https://worker.example?token=1",
      "https://worker.example? ",
      "https://worker.example#frag",
      "ftp://worker.example",
    ]) {
      expect(() =>
        toClientAttoSigner({ privateKey, nodeUrl: "https://node.example", workerUrl }),
      ).toThrow("workerUrl");
    }
    const fetch = vi.fn().mockResolvedValue(Response.json({ work: TRANSACTION.work }));
    vi.stubGlobal("fetch", fetch);
    const prefixed = toClientAttoSigner({
      privateKey,
      nodeUrl: "https://node.example",
      workerUrl: "https://worker.example/v1/atto",
    });
    await expect(
      prefixed.generateWork({
        network: "atto:local",
        timestamp: BigInt(NOW),
        previous: TRANSACTION.block.previous,
      }),
    ).resolves.toBe(TRANSACTION.work);
    expect(fetch).toHaveBeenCalledWith("https://worker.example/v1/atto/works", expect.any(Object));
    const signer = toClientAttoSigner({
      privateKey,
      nodeUrl: "https://node.example",
      nodeClient: undefined,
    } as unknown as Parameters<typeof toClientAttoSigner>[0]);
    expect(typeof signer.nodeClient.getAccount).toBe("function");
  });

  it("runs client and server schemes without Node global Buffer", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    vi.stubGlobal("Buffer", undefined);
    expect(globalThis.Buffer).toBeUndefined();

    const server = new ExactAttoServerScheme();
    const kind = { x402Version: 2, scheme: "exact", network: "atto:local" as const };
    const parsed = await server.parsePrice(
      { amount: REQUIREMENTS.amount, asset: "ATTO" },
      "atto:local",
    );
    expect(parsed).toEqual({ amount: REQUIREMENTS.amount, asset: "ATTO", extra: {} });
    await expect(server.enhancePaymentRequirements(REQUIREMENTS, kind, [])).resolves.toEqual(
      REQUIREMENTS,
    );

    const client = new ExactAttoClientScheme({
      address: TRANSACTION.block.address,
      nodeClient: { getAccount: async () => ACCOUNT },
      generateWork: async () => TRANSACTION.work,
      signBlockHash: async () => TRANSACTION.signature,
    });
    const result = await client.createPaymentPayload(2, REQUIREMENTS);
    expect(result).toEqual({
      x402Version: 2,
      payload: { transaction: TRANSACTION },
    });
  });
});

describe("Atto server", () => {
  it("accepts explicit atomic prices and preserves declared extra fields", async () => {
    const server = new ExactAttoServerScheme();
    const kind = { x402Version: 2, scheme: "exact", network: "atto:local" as const };
    const price = { amount: "1", asset: "ATTO", extra: { paymentFlow: "authorization" } };
    await expect(server.parsePrice(price, "atto:beta")).resolves.toEqual(price);
    await expect(server.parsePrice({ amount: "1", asset: "ATTO" }, "atto:beta")).resolves.toEqual({
      amount: "1",
      asset: "ATTO",
      extra: {},
    });
    await expect(server.enhancePaymentRequirements(REQUIREMENTS, kind, [])).resolves.toEqual(
      REQUIREMENTS,
    );
    expect("getAssetDecimals" in server).toBe(false);
    await expect(server.parsePrice(price, "atto:unknown")).rejects.toThrow("Unsupported");
    await expect(server.parsePrice({ ...price, asset: "USD" }, "atto:live")).rejects.toThrow(
      "asset",
    );
    await expect(
      server.enhancePaymentRequirements({ ...REQUIREMENTS, scheme: "upto" }, kind, []),
    ).rejects.toThrow("exact");
  });

  it("refuses to quote or sign a payment with splits", async () => {
    const server = new ExactAttoServerScheme();
    const kind = { x402Version: 2, scheme: "exact", network: "atto:local" as const };
    const extra = { splits: [{ payTo: TRANSACTION.block.address, amount: "1" }] };
    const terms = { ...REQUIREMENTS, extra };
    await expect(server.enhancePaymentRequirements(terms, kind, [])).rejects.toThrow("splits");
    await expect(makeClient().createPaymentPayload(2, terms)).rejects.toThrow("splits");
  });

  it("tries money parsers in order and has no implicit conversion", async () => {
    const server = new ExactAttoServerScheme();
    await expect(server.parsePrice("$0.01", "atto:local")).rejects.toThrow("custom money parser");
    const declines = vi.fn(async () => null);
    const accepts = vi.fn(async () => ({ amount: "42", asset: "ATTO" }));
    const never = vi.fn(async () => null);
    server.registerMoneyParser(declines).registerMoneyParser(accepts).registerMoneyParser(never);
    await expect(server.parsePrice("$0.01", "atto:local")).resolves.toEqual({
      amount: "42",
      asset: "ATTO",
      extra: {},
    });
    expect(declines).toHaveBeenCalledWith("0.01", "atto:local");
    expect(accepts).toHaveBeenCalledAfter(declines);
    expect(never).not.toHaveBeenCalled();
    const invalid = new ExactAttoServerScheme().registerMoneyParser(async () => ({
      amount: "0",
      asset: "ATTO",
    }));
    await expect(invalid.parsePrice("1", "atto:local")).rejects.toThrow("out of range");
  });
});
