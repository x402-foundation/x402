import { afterEach, describe, expect, it, vi } from "vitest";
import { AttoNodeHttpError, createAttoNodeClient } from "../../src";
import { decodeAttoAddress, toHex } from "../../src/block";
import { rawInteger } from "../../src/node";
import { ACCOUNT, HASH, TRANSACTION } from "../fixture";

const key = toHex(decodeAttoAddress(TRANSACTION.block.address));
const node = createAttoNodeClient({ nodeUrls: { "atto:local": "https://node.example/" } });
const nativeAccount = `{
  "network":"LOCAL",
  "algorithm":"V1",
  "publicKey":"${key.toLowerCase()}",
  "version":0,
  "height":9007199254740993,
  "balance":17999999999999999999,
  "lastTransactionHash":"${ACCOUNT.lastTransactionHash.toLowerCase()}",
  "lastTransactionTimestamp":9007199254740995
}`;

afterEach(() => vi.unstubAllGlobals());

describe("Atto native JSON", () => {
  it("reads exact unquoted 64-bit account fields", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(nativeAccount));
    vi.stubGlobal("fetch", fetch);
    await expect(node.getAccount("atto:local", key.toLowerCase())).resolves.toEqual({
      version: 0,
      height: 9007199254740993n,
      balance: 17999999999999999999n,
      lastTransactionHash: ACCOUNT.lastTransactionHash,
      lastTransactionTimestamp: 9007199254740995n,
    });
    expect(fetch).toHaveBeenCalledWith(
      `https://node.example/accounts/${key}`,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([
    nativeAccount.replace("9007199254740993", '"9007199254740993"'),
    nativeAccount.replace("9007199254740993", "9e15"),
    nativeAccount.replace('"version":0', '"version":65536'),
    nativeAccount.replace('"version":0', '"version":-1'),
    nativeAccount.replace('"version":0', '"version":"0"'),
    nativeAccount.replace('"version":0', '"version":0.1'),
    "[]",
  ])("rejects malformed canonical account responses (%s)", async raw => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(raw)));
    await expect(node.getAccount("atto:local", key)).rejects.toThrow();
  });

  it.each([
    { field: "network", value: "BETA" },
    { field: "algorithm", value: "V2" },
    { field: "publicKey", value: "00".repeat(32) },
    { field: "publicKey", value: 123 },
    { field: "network" },
    { field: "algorithm" },
    { field: "publicKey" },
  ])("rejects an incorrect or missing account $field ($value)", async ({ field, value }) => {
    const raw = nativeAccount.replace(
      new RegExp(`"${field}":"[^"]+",`),
      value === undefined ? "" : `"${field}":${JSON.stringify(value)},`,
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(raw)));
    await expect(node.getAccount("atto:local", key)).rejects.toThrow("Invalid Atto account");
  });

  it("posts derived compatibility fields and exact 64-bit tokens", async () => {
    const transaction = {
      ...TRANSACTION,
      block: {
        ...TRANSACTION.block,
        height: "18446744073709551615",
        timestamp: "-9223372036854775808",
        amount: "17999999999999999999",
        balance: "1",
      },
    };
    const fetch = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(`${String(init?.body)}\n`, {
          headers: { "content-type": "application/x-ndjson" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(node.submitTransaction("atto:local", transaction)).resolves.toEqual(transaction);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://node.example/transactions/stream?deduplicate=true");
    expect(init?.method).toBe("POST");
    expect(init?.body).toContain('"height":18446744073709551615');
    expect(init?.body).toContain('"timestamp":-9223372036854775808');
    expect(init?.body).toContain('"amount":17999999999999999999');
    expect(JSON.parse(String(init?.body)).block).toMatchObject({
      publicKey: key,
      receiverAlgorithm: "V1",
      receiverPublicKey: toHex(decodeAttoAddress(TRANSACTION.block.receiverAddress)),
    });
  });

  it("reads the exact SEND from lookup, and distinguishes missing from unavailable", async () => {
    const { block } = TRANSACTION;
    const nativeTransaction = JSON.stringify({
      ...TRANSACTION,
      block: {
        ...block,
        height: rawInteger(block.height),
        balance: rawInteger(block.balance),
        timestamp: rawInteger(block.timestamp),
        amount: rawInteger(block.amount),
      },
    });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(nativeTransaction))
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(new Response("", { status: 400 }))
      .mockResolvedValueOnce(new Response("  \n"))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", fetch);
    await expect(node.getTransaction("atto:local", HASH.toLowerCase())).resolves.toEqual(
      TRANSACTION,
    );
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      `https://node.example/transactions/${HASH}`,
      expect.any(Object),
    );
    await expect(node.getTransaction("atto:local", HASH)).resolves.toBeNull();
    await expect(node.getAccount("atto:local", key)).resolves.toBeNull();
    await expect(node.getTransaction("atto:local", HASH)).rejects.toMatchObject({
      name: "AttoNodeHttpError",
      status: 503,
    });
    await expect(node.getAccount("atto:local", key)).rejects.toMatchObject({ status: 500 });
    await expect(node.submitTransaction("atto:local", TRANSACTION)).rejects.toMatchObject({
      status: 400,
    });
    await expect(node.submitTransaction("atto:local", TRANSACTION)).resolves.toBeNull();
    await expect(node.getTransaction("atto:local", HASH)).rejects.toThrow(
      "Missing Atto node transaction block",
    );
    await expect(node.getTransaction("atto:live", HASH)).rejects.toThrow("No Atto node configured");
  });

  it("derives missing address and receiverAddress on native transactions from V1 public keys", async () => {
    const rest = { ...TRANSACTION.block } as Record<string, unknown>;
    delete rest.address;
    delete rest.receiverAddress;
    const receiverKey = toHex(decodeAttoAddress(TRANSACTION.block.receiverAddress));
    const nativeWithoutAddresses = JSON.stringify({
      ...TRANSACTION,
      block: {
        ...rest,
        algorithm: "V1",
        publicKey: key,
        receiverAlgorithm: "V1",
        receiverPublicKey: receiverKey,
        height: rawInteger(TRANSACTION.block.height),
        balance: rawInteger(TRANSACTION.block.balance),
        timestamp: rawInteger(TRANSACTION.block.timestamp),
        amount: rawInteger(TRANSACTION.block.amount),
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(nativeWithoutAddresses)));
    await expect(node.getTransaction("atto:local", HASH)).resolves.toEqual(TRANSACTION);
  });

  it("rejects -0 native integers from node responses", async () => {
    const negativeZero = nativeAccount.replace("17999999999999999999", "-0");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(negativeZero)));
    await expect(node.getAccount("atto:local", key)).rejects.toThrow(
      "Expected an unquoted Atto integer",
    );
    expect(new AttoNodeHttpError(502)).toMatchObject({ name: "AttoNodeHttpError", status: 502 });
  });

  it("allows the node's 40-second confirmation window unless a timeout is configured", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    vi.stubGlobal("fetch", async () => new Response(null));
    try {
      await node.submitTransaction("atto:local", TRANSACTION);
      expect(timeout.mock.calls[0][0]).toBeGreaterThan(40_000);
      const custom = createAttoNodeClient({ nodeUrl: "https://node.example", timeoutMs: 2000 });
      await custom.submitTransaction("atto:local", TRANSACTION);
      expect(timeout).toHaveBeenLastCalledWith(2000);
    } finally {
      timeout.mockRestore();
    }
  });

  it("returns the first confirmation line from an open NDJSON stream and cancels it", async () => {
    let canceled = false;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`\n${String(init?.body)}\n`));
          // Leave stream open without calling controller.close().
        },
        cancel() {
          canceled = true;
        },
      });
      return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(node.submitTransaction("atto:local", TRANSACTION)).resolves.toEqual(TRANSACTION);
    expect(canceled).toBe(true);
  });

  it("rejects malformed base URLs and preserves configured path prefixes", async () => {
    for (const bad of [
      "",
      "   ",
      "https://",
      "https://node.example?x=1",
      "https://node.example#frag",
      "ftp://node.example",
    ]) {
      expect(() => createAttoNodeClient({ nodeUrl: bad })).toThrow("nodeUrl");
      expect(() => createAttoNodeClient({ nodeUrls: { "atto:local": bad } })).toThrow("nodeUrls");
    }
    const prefixed = createAttoNodeClient({ nodeUrl: "https://node.example/api/v1///" });
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(nativeAccount))
      .mockResolvedValueOnce(
        new Response(
          `${JSON.stringify({
            ...TRANSACTION,
            block: {
              ...TRANSACTION.block,
              height: rawInteger(TRANSACTION.block.height),
              balance: rawInteger(TRANSACTION.block.balance),
              timestamp: rawInteger(TRANSACTION.block.timestamp),
              amount: rawInteger(TRANSACTION.block.amount),
            },
          })}\n`,
        ),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(prefixed.getAccount("atto:local", key)).resolves.toBeTruthy();
    await expect(prefixed.submitTransaction("atto:local", TRANSACTION)).resolves.toEqual(
      TRANSACTION,
    );
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      `https://node.example/api/v1/accounts/${key}`,
      expect.any(Object),
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      "https://node.example/api/v1/transactions/stream?deduplicate=true",
      expect.any(Object),
    );
  });
});
