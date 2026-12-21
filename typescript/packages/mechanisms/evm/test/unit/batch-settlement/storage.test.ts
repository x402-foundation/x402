import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs, { constants } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  isNodeEnoent,
  readJsonFile,
  resolveWithinDir,
  writeJsonAtomic,
} from "../../../src/batch-settlement/storage-utils";
import {
  InMemoryChannelStorage,
  matchesChannelQuery,
  queryChannels,
  sortChannels,
  type Channel,
} from "../../../src/batch-settlement/server/storage";
import {
  FileChannelStorage,
  acquireExclusiveFile,
} from "../../../src/batch-settlement/server/fileStorage";
import { FileClientChannelStorage } from "../../../src/batch-settlement/client/fileStorage";
import {
  RedisChannelLockStorage,
  RedisChannelStorage,
  type RedisChannelStorageClient,
  type RedisEvalOptions,
  type RedisScanOptions,
  type RedisSetOptions,
} from "../../../src/batch-settlement/server/redisStorage";
import { BatchSettlementEvmScheme } from "../../../src/batch-settlement/server/scheme";
import {
  InMemoryClientChannelStorage,
  type BatchSettlementClientContext,
} from "../../../src/batch-settlement/client/storage";
import type { ChannelConfig } from "../../../src/batch-settlement/types";
import { ErrInvalidChannelId } from "../../../src/batch-settlement/errors";

const CHANNEL_CONFIG: ChannelConfig = {
  payer: "0x1234567890123456789012345678901234567890",
  payerAuthorizer: "0x1234567890123456789012345678901234567890",
  receiver: "0x9876543210987654321098765432109876543210",
  receiverAuthorizer: "0x0000000000000000000000000000000000000000",
  token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  withdrawDelay: 900,
  salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
};

const CHANNEL_ID = "0xabc1230000000000000000000000000000000000000000000000000000000001";
const MIXED_CASE_ID = "0xABC1230000000000000000000000000000000000000000000000000000000001";
const MALFORMED_IDS = [
  "../../../etc/passwd",
  "/etc/passwd",
  "0x1234",
  "",
  `0x${"a".repeat(30)}/${"b".repeat(32)}`,
  `0x${"a".repeat(30)}\\${"b".repeat(32)}`,
];

const buildSession = (overrides: Partial<Channel> = {}): Channel => ({
  channelId: CHANNEL_ID,
  channelConfig: CHANNEL_CONFIG,
  chargedCumulativeAmount: "0",
  signedMaxClaimable: "0",
  signature: "0x",
  balance: "10000000",
  totalClaimed: "0",
  withdrawRequestedAt: 0,
  refundNonce: 0,
  lastRequestTimestamp: 0,
  ...overrides,
});

describe("InMemoryChannelStorage", () => {
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
  });

  describe("get/updateChannel", () => {
    it("returns undefined when no session exists", async () => {
      expect(await storage.get(CHANNEL_ID)).toBeUndefined();
    });

    it("stores and retrieves a session", async () => {
      const session = buildSession({ chargedCumulativeAmount: "1000" });
      await storage.updateChannel(CHANNEL_ID, () => session);
      expect(await storage.get(CHANNEL_ID)).toEqual(session);
    });

    it("treats channelId case-insensitively", async () => {
      const session = buildSession({ chargedCumulativeAmount: "500" });
      await storage.updateChannel(MIXED_CASE_ID, () => session);
      expect(await storage.get(MIXED_CASE_ID.toLowerCase())).toEqual(session);
      expect(await storage.get(MIXED_CASE_ID)).toEqual(session);
    });

    it.each(MALFORMED_IDS)("rejects malformed id %j on get", async id => {
      await expect(storage.get(id)).rejects.toThrow(ErrInvalidChannelId);
    });

    it.each(MALFORMED_IDS)("rejects malformed id %j on updateChannel", async id => {
      await expect(storage.updateChannel(id, () => buildSession())).rejects.toThrow(
        ErrInvalidChannelId,
      );
    });

    it("overwrites a session on subsequent update", async () => {
      await storage.updateChannel(CHANNEL_ID, () => buildSession({ chargedCumulativeAmount: "1" }));
      await storage.updateChannel(CHANNEL_ID, () => buildSession({ chargedCumulativeAmount: "2" }));
      const got = await storage.get(CHANNEL_ID);
      expect(got?.chargedCumulativeAmount).toBe("2");
    });

    it("returns a copy from get so in-place mutation does not persist", async () => {
      await storage.updateChannel(CHANNEL_ID, () =>
        buildSession({ chargedCumulativeAmount: "500", balance: "900" }),
      );
      const got = await storage.get(CHANNEL_ID);
      expect(got).toBeDefined();
      got!.balance = "1";
      expect((await storage.get(CHANNEL_ID))?.balance).toBe("900");
    });

    it("deletes a session", async () => {
      await storage.updateChannel(CHANNEL_ID, () => buildSession());
      expect(await storage.acquire(CHANNEL_ID, "pending", 60_000)).toBe(true);
      await storage.updateChannel(CHANNEL_ID, () => undefined);
      expect(await storage.get(CHANNEL_ID)).toBeUndefined();
      expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    });

    it("delete is a no-op when nothing is stored", async () => {
      await expect(storage.updateChannel(CHANNEL_ID, () => undefined)).resolves.toEqual({
        channel: undefined,
        status: "unchanged",
      });
    });
  });

  describe("list", () => {
    it("returns [] for an empty storage", async () => {
      expect(await storage.list()).toEqual([]);
    });

    it("returns all stored sessions sorted by channelId", async () => {
      const id1 = "0x1111111111111111111111111111111111111111111111111111111111111111";
      const id2 = "0x2222222222222222222222222222222222222222222222222222222222222222";
      await storage.updateChannel(id2, () => buildSession({ channelId: id2 }));
      await storage.updateChannel(id1, () => buildSession({ channelId: id1 }));
      const all = await storage.list();
      expect(all.map(s => s.channelId)).toEqual([id1, id2]);
    });
  });

  describe("updateChannel", () => {
    it("inserts a new session when none exists", async () => {
      const session = buildSession({ chargedCumulativeAmount: "100" });
      const result = await storage.updateChannel(CHANNEL_ID, () => session);
      expect(result).toEqual({ channel: session, status: "updated" });
      expect(await storage.get(CHANNEL_ID)).toEqual(session);
    });

    it("updates from the current stored value", async () => {
      await storage.updateChannel(CHANNEL_ID, () =>
        buildSession({ chargedCumulativeAmount: "500" }),
      );
      const updated = buildSession({ chargedCumulativeAmount: "750" });
      const result = await storage.updateChannel(CHANNEL_ID, current =>
        current?.chargedCumulativeAmount === "500" ? updated : current,
      );
      expect(result.status).toBe("updated");
      expect((await storage.get(CHANNEL_ID))?.chargedCumulativeAmount).toBe("750");
    });

    it("can leave the channel unchanged", async () => {
      await storage.updateChannel(CHANNEL_ID, () =>
        buildSession({ chargedCumulativeAmount: "500" }),
      );
      const updated = buildSession({ chargedCumulativeAmount: "750" });
      const result = await storage.updateChannel(CHANNEL_ID, current =>
        current?.chargedCumulativeAmount === "499" ? updated : current,
      );
      expect(result.status).toBe("unchanged");
      expect((await storage.get(CHANNEL_ID))?.chargedCumulativeAmount).toBe("500");
    });

    it("discards in-place mutation of current when the callback returns current", async () => {
      await storage.updateChannel(CHANNEL_ID, () =>
        buildSession({ chargedCumulativeAmount: "500", balance: "900" }),
      );
      const result = await storage.updateChannel(CHANNEL_ID, current => {
        if (current) {
          current.balance = "1";
        }
        return current;
      });
      expect(result.status).toBe("unchanged");
      expect((await storage.get(CHANNEL_ID))?.balance).toBe("900");
    });

    it("serializes concurrent updateChannel mutations", async () => {
      await storage.updateChannel(CHANNEL_ID, () => buildSession({ chargedCumulativeAmount: "0" }));
      const winner = buildSession({ chargedCumulativeAmount: "100" });
      const loser = buildSession({ chargedCumulativeAmount: "200" });

      const [a, b] = await Promise.all([
        storage.updateChannel(CHANNEL_ID, current =>
          current?.chargedCumulativeAmount === "0" ? winner : current,
        ),
        storage.updateChannel(CHANNEL_ID, current =>
          current?.chargedCumulativeAmount === "0" ? loser : current,
        ),
      ]);

      expect([a, b].filter(result => result.status === "updated")).toHaveLength(1);
      const final = await storage.get(CHANNEL_ID);
      expect(["100", "200"]).toContain(final?.chargedCumulativeAmount);
    });
  });

  it("treats an expired admission lock as free", async () => {
    expect(await storage.acquire(CHANNEL_ID, "old", 1)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    expect(await storage.acquire(CHANNEL_ID, "new", 60_000)).toBe(true);
    expect(await storage.isHeld(CHANNEL_ID, "new")).toBe(true);
  });

  it("does not re-enter when the same pendingId still holds the lock", async () => {
    expect(await storage.acquire(CHANNEL_ID, "same", 60_000)).toBe(true);
    expect(await storage.acquire(CHANNEL_ID, "same", 120_000)).toBe(false);
    expect(await storage.isHeld(CHANNEL_ID, "same")).toBe(true);
  });
});

type RedisValue = {
  expiresAt?: number;
  value: string;
};

class MockRedisClient implements RedisChannelStorageClient {
  readonly store = new Map<string, RedisValue>();
  updateConflicts = 0;
  forceUpdateConflict = false;
  nextChannelGetDelay: Deferred<void> | undefined;
  nextUpdateEvalDelay: Deferred<void> | undefined;
  forcedUpdateEvalResult: unknown | undefined;

  async get(key: string): Promise<string | null> {
    await this.maybeDelayChannelGet(key);
    this.expireKey(key);
    return this.store.get(key)?.value ?? null;
  }

  async set(key: string, value: string, options?: RedisSetOptions): Promise<string | null> {
    this.expireKey(key);
    if (options?.NX && this.store.has(key)) {
      return null;
    }

    this.store.set(key, {
      value,
      ...(options?.PX ? { expiresAt: Date.now() + options.PX } : {}),
    });
    return "OK";
  }

  async del(key: string): Promise<number> {
    this.expireKey(key);
    return this.store.delete(key) ? 1 : 0;
  }

  async eval(script: string, options: RedisEvalOptions): Promise<unknown> {
    const [key] = options.keys;
    this.expireKey(key);
    if (this.forcedUpdateEvalResult !== undefined) {
      return this.forcedUpdateEvalResult;
    }
    if (!script.includes("expectedExists")) {
      const current = this.store.get(key);
      if (current?.value === options.arguments[0]) {
        this.store.delete(key);
        return 1;
      }
      return 0;
    }

    if (this.nextUpdateEvalDelay) {
      const delay = this.nextUpdateEvalDelay;
      this.nextUpdateEvalDelay = undefined;
      await delay.promise;
    }

    const [expectedExists, expected, operation, nextValue] = options.arguments;
    const current = this.store.get(key);
    const matches =
      !this.forceUpdateConflict &&
      (expectedExists === "0" ? current === undefined : current?.value === expected);

    if (!matches) {
      this.updateConflicts += 1;
      return [0, current?.value ?? null];
    }

    if (operation === "delete") {
      this.store.delete(key);
      const lockKey = options.keys[1];
      if (lockKey) this.store.delete(lockKey);
      return [1, null];
    }

    if (operation === "set") {
      this.store.set(key, { value: nextValue });
      return [1, nextValue];
    }

    if (operation === "keep") {
      return [1, current?.value ?? null];
    }

    throw new Error("Unsupported Redis update operation");
  }

  async *scanIterator(options: RedisScanOptions): AsyncIterable<string[]> {
    const prefix = options.MATCH?.replace(/\*$/, "") ?? "";
    this.expireAll();
    yield [...this.store.keys()].filter(key => key.startsWith(prefix));
  }

  private expireAll() {
    for (const key of this.store.keys()) {
      this.expireKey(key);
    }
  }

  private expireKey(key: string) {
    const value = this.store.get(key);
    if (value?.expiresAt && value.expiresAt <= Date.now()) {
      this.store.delete(key);
    }
  }

  private async maybeDelayChannelGet(key: string) {
    if (key.endsWith(":lock") || !this.nextChannelGetDelay) return;
    const delay = this.nextChannelGetDelay;
    this.nextChannelGetDelay = undefined;
    await delay.promise;
  }
}

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const waitFor = async (condition: () => boolean) => {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > 500) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise(resolve => setTimeout(resolve, 1));
  }
};

describe("RedisChannelStorage", () => {
  let client: MockRedisClient;
  let storage: RedisChannelStorage;

  beforeEach(() => {
    client = new MockRedisClient();
    storage = new RedisChannelStorage({
      client,
      keyPrefix: "test:x402",
      lockRetryIntervalMs: 1,
    });
  });

  it("returns undefined when no channel exists", async () => {
    expect(await storage.get(CHANNEL_ID)).toBeUndefined();
  });

  it("stores and retrieves a channel", async () => {
    const channel = buildSession({ chargedCumulativeAmount: "1000" });
    await storage.updateChannel(CHANNEL_ID, () => channel);
    expect(await storage.get(CHANNEL_ID)).toEqual(channel);
  });

  it("treats channelId case-insensitively", async () => {
    const channel = buildSession({ chargedCumulativeAmount: "500" });
    await storage.updateChannel(MIXED_CASE_ID, () => channel);
    expect(await storage.get(MIXED_CASE_ID.toLowerCase())).toEqual(channel);
    expect(await storage.get(MIXED_CASE_ID)).toEqual(channel);
  });

  it.each(MALFORMED_IDS)("rejects malformed id %j on get", async id => {
    await expect(storage.get(id)).rejects.toThrow(ErrInvalidChannelId);
  });

  it.each(MALFORMED_IDS)("rejects malformed id %j on updateChannel", async id => {
    await expect(storage.updateChannel(id, () => buildSession())).rejects.toThrow(
      ErrInvalidChannelId,
    );
  });

  it("lists stored channels sorted by channelId", async () => {
    const id1 = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const id2 = "0x1111111111111111111111111111111111111111111111111111111111111111";
    await storage.updateChannel(id1, () => buildSession({ channelId: id1 }));
    await storage.updateChannel(id2, () => buildSession({ channelId: id2 }));
    await client.set(`test:x402:server:lock:${id1}`, "other");

    expect((await storage.list()).map(channel => channel.channelId)).toEqual([id2, id1]);
  });

  it("reports unchanged when the callback returns the current channel", async () => {
    const channel = buildSession({ chargedCumulativeAmount: "500" });
    await storage.updateChannel(CHANNEL_ID, () => channel);

    await expect(storage.updateChannel(CHANNEL_ID, current => current)).resolves.toEqual({
      channel,
      status: "unchanged",
    });
  });

  it("deletes a channel and drops the admission lock key", async () => {
    const channel = buildSession();
    await storage.updateChannel(CHANNEL_ID, () => channel);
    expect(await storage.acquire(CHANNEL_ID, "pending", 60_000)).toBe(true);

    await expect(storage.updateChannel(CHANNEL_ID, () => undefined)).resolves.toEqual({
      channel: undefined,
      status: "deleted",
    });
    expect(await storage.get(CHANNEL_ID)).toBeUndefined();
    expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    expect(client.store.has(`test:x402:server:lock:${CHANNEL_ID}`)).toBe(false);
  });

  it("delete is a no-op when nothing is stored", async () => {
    await expect(storage.updateChannel(CHANNEL_ID, () => undefined)).resolves.toEqual({
      channel: undefined,
      status: "unchanged",
    });
  });

  it("returns conflict when Redis compare conflicts exceed maxUpdateWaitMs", async () => {
    await storage.updateChannel(CHANNEL_ID, () => buildSession({ chargedCumulativeAmount: "0" }));
    const contended = new RedisChannelStorage({
      client,
      keyPrefix: "test:x402",
      lockRetryIntervalMs: 1,
      maxUpdateWaitMs: 20,
    });
    client.forceUpdateConflict = true;

    await expect(
      contended.updateChannel(CHANNEL_ID, current =>
        current ? { ...current, chargedCumulativeAmount: "1" } : current,
      ),
    ).resolves.toEqual({
      channel: buildSession({ chargedCumulativeAmount: "0" }),
      status: "conflict",
    });
    expect(client.updateConflicts).toBeGreaterThan(0);
  });

  it("rejects malformed compare-and-write responses from Redis", async () => {
    client.forcedUpdateEvalResult = "not-an-array";
    await expect(storage.updateChannel(CHANNEL_ID, () => buildSession())).rejects.toThrow(
      /Unexpected Redis update response/,
    );

    client.forcedUpdateEvalResult = [2, null];
    await expect(storage.updateChannel(CHANNEL_ID, () => buildSession())).rejects.toThrow(
      /Unexpected Redis update status/,
    );

    client.forcedUpdateEvalResult = [1, { bad: true }];
    await expect(storage.updateChannel(CHANNEL_ID, () => buildSession())).rejects.toThrow(
      /Unexpected Redis update value/,
    );
  });

  it("retries concurrent updateChannel mutations after Redis compare conflicts", async () => {
    await storage.updateChannel(CHANNEL_ID, () => buildSession({ chargedCumulativeAmount: "0" }));
    const firstEvalDelay = deferred<void>();
    client.nextUpdateEvalDelay = firstEvalDelay;

    const first = storage.updateChannel(CHANNEL_ID, current =>
      buildSession({
        chargedCumulativeAmount: String(Number(current?.chargedCumulativeAmount ?? "0") + 1),
      }),
    );

    await waitFor(() => client.nextUpdateEvalDelay === undefined);

    const second = storage.updateChannel(CHANNEL_ID, current =>
      buildSession({
        chargedCumulativeAmount: String(Number(current?.chargedCumulativeAmount ?? "0") + 1),
      }),
    );

    await waitFor(() =>
      (client.store.get(`test:x402:server:channel:${CHANNEL_ID}`)?.value ?? "").includes(
        '"chargedCumulativeAmount":"1"',
      ),
    );
    firstEvalDelay.resolve();

    const results = await Promise.all([first, second]);
    expect(results.map(result => result.status)).toEqual(["updated", "updated"]);
    expect(client.updateConflicts).toBe(1);
    expect((await storage.get(CHANNEL_ID))?.chargedCumulativeAmount).toBe("2");
  });

  it("does not re-enter when the same pendingId still holds the lock", async () => {
    expect(await storage.acquire(CHANNEL_ID, "same", 60_000)).toBe(true);
    const firstExpiry = client.store.get(`test:x402:server:lock:${CHANNEL_ID}`)?.expiresAt;
    expect(await storage.acquire(CHANNEL_ID, "same", 120_000)).toBe(false);
    const secondExpiry = client.store.get(`test:x402:server:lock:${CHANNEL_ID}`)?.expiresAt;
    expect(secondExpiry).toBe(firstExpiry);
    expect(await storage.isHeld(CHANNEL_ID, "same")).toBe(true);
  });

  it("acquires with SET NX PX and compare-and-deletes only the matching pendingId", async () => {
    expect(await storage.acquire(CHANNEL_ID, "first", 60_000)).toBe(true);
    expect(await storage.acquire(CHANNEL_ID, "second", 60_000)).toBe(false);
    expect(await storage.isHeld(CHANNEL_ID)).toBe(true);
    expect(await storage.isHeld(CHANNEL_ID, "first")).toBe(true);
    expect(await storage.isHeld(CHANNEL_ID, "second")).toBe(false);

    await storage.release(CHANNEL_ID, "second");
    expect(await storage.isHeld(CHANNEL_ID, "first")).toBe(true);

    await storage.release(CHANNEL_ID, "first");
    expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    expect(client.store.has(`test:x402:server:lock:${CHANNEL_ID}`)).toBe(false);
  });
});

describe("InMemoryClientChannelStorage", () => {
  let storage: InMemoryClientChannelStorage;

  beforeEach(() => {
    storage = new InMemoryClientChannelStorage();
  });

  it("returns undefined when no context exists", async () => {
    expect(await storage.get(CHANNEL_ID)).toBeUndefined();
  });

  it("stores and retrieves a context", async () => {
    const ctx: BatchSettlementClientContext = {
      chargedCumulativeAmount: "1000",
      balance: "10000000",
      totalClaimed: "0",
      depositAmount: "10000000",
      signedMaxClaimable: "1000",
      signature: "0xdeadbeef",
    };
    await storage.set(CHANNEL_ID, ctx);
    expect(await storage.get(CHANNEL_ID)).toEqual(ctx);
  });

  it("overwrites a context on subsequent set", async () => {
    await storage.set(CHANNEL_ID, { chargedCumulativeAmount: "1" });
    await storage.set(CHANNEL_ID, { chargedCumulativeAmount: "2" });
    const got = await storage.get(CHANNEL_ID);
    expect(got?.chargedCumulativeAmount).toBe("2");
  });

  it("deletes a context", async () => {
    await storage.set(CHANNEL_ID, { chargedCumulativeAmount: "5" });
    await storage.delete(CHANNEL_ID);
    expect(await storage.get(CHANNEL_ID)).toBeUndefined();
  });

  it("delete is a no-op when nothing is stored", async () => {
    await expect(storage.delete(CHANNEL_ID)).resolves.toBeUndefined();
  });

  it("normalizes keys to lowercase canonical channel ids", async () => {
    await storage.set(MIXED_CASE_ID, { chargedCumulativeAmount: "1" });
    expect(await storage.get(MIXED_CASE_ID.toLowerCase())).toEqual({
      chargedCumulativeAmount: "1",
    });
    expect(await storage.get(MIXED_CASE_ID)).toEqual({ chargedCumulativeAmount: "1" });
  });

  it.each(MALFORMED_IDS)("rejects malformed key %j across get/set/delete", async id => {
    await expect(storage.get(id)).rejects.toThrow(ErrInvalidChannelId);
    await expect(storage.set(id, { chargedCumulativeAmount: "1" })).rejects.toThrow(
      ErrInvalidChannelId,
    );
    await expect(storage.delete(id)).rejects.toThrow(ErrInvalidChannelId);
  });
});

describe("FileChannelStorage", () => {
  let root: string;
  let storage: FileChannelStorage;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "x402-bs-server-"));
    storage = new FileChannelStorage({ directory: root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("list returns an empty array before any channel file exists", async () => {
    expect(await storage.list()).toEqual([]);
  });

  it("round-trips a canonical id with a lowercased, byte-identical JSON file", async () => {
    const channel = buildSession({ channelId: MIXED_CASE_ID, chargedCumulativeAmount: "1000" });
    await storage.updateChannel(MIXED_CASE_ID, () => channel);

    expect(await storage.get(MIXED_CASE_ID)).toEqual(channel);
    expect(await storage.get(MIXED_CASE_ID.toLowerCase())).toEqual(channel);

    const serverDir = join(root, "server");
    const files = (await readdir(serverDir)).filter(name => name.endsWith(".json"));
    expect(files).toEqual([`${MIXED_CASE_ID.toLowerCase()}.json`]);

    const onDisk = await readFile(join(serverDir, files[0]), "utf8");
    expect(onDisk).toBe(`${JSON.stringify(channel, null, 2)}\n`);
  });

  it.each(MALFORMED_IDS)("rejects malformed id %j on get without touching disk", async id => {
    await expect(storage.get(id)).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it.each(MALFORMED_IDS)(
    "rejects malformed id %j on updateChannel without touching disk",
    async id => {
      await expect(storage.updateChannel(id, () => buildSession())).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    },
  );

  it("lists nothing when the server directory is missing", async () => {
    expect(await storage.list()).toEqual([]);
  });

  it("skips non-json files and reports remaining channels sorted", async () => {
    const other = "0x2222222222222222222222222222222222222222222222222222222222222222";
    await storage.updateChannel(CHANNEL_ID, () => buildSession());
    await storage.updateChannel(other, () => buildSession({ channelId: other }));
    await writeFile(join(root, "server", "notes.txt"), "ignore me");
    expect((await storage.list()).map(c => c.channelId)).toEqual([other, CHANNEL_ID]);
  });

  it("rethrows corrupt JSON while listing instead of silently dropping it", async () => {
    await storage.updateChannel(CHANNEL_ID, () => buildSession());
    await writeFile(join(root, "server", `${CHANNEL_ID}.json`), "{not-json");
    await expect(storage.list()).rejects.toThrow();
  });

  it("reports unchanged when the updater returns the same object", async () => {
    const channel = buildSession();
    await storage.updateChannel(CHANNEL_ID, () => channel);
    await expect(storage.updateChannel(CHANNEL_ID, current => current)).resolves.toEqual({
      channel,
      status: "unchanged",
    });
  });

  it("deletes a stored channel and treats a second delete as unchanged", async () => {
    await storage.updateChannel(CHANNEL_ID, () => buildSession());
    expect(await storage.acquire(CHANNEL_ID, "pending", 60_000)).toBe(true);
    await expect(storage.updateChannel(CHANNEL_ID, () => undefined)).resolves.toEqual({
      channel: undefined,
      status: "deleted",
    });
    expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    expect((await readdir(join(root, "server"))).filter(name => name.endsWith(".hold"))).toEqual(
      [],
    );
    await expect(storage.updateChannel(CHANNEL_ID, () => undefined)).resolves.toEqual({
      channel: undefined,
      status: "unchanged",
    });
  });

  it("cannot overwrite or delete a sibling channel via a traversal id", async () => {
    const victim = buildSession({ channelId: CHANNEL_ID, chargedCumulativeAmount: "42" });
    await storage.updateChannel(CHANNEL_ID, () => victim);

    const serverDir = join(root, "server");
    const before = await readFile(join(serverDir, `${CHANNEL_ID}.json`), "utf8");

    const traversal = `../server/${CHANNEL_ID}`;
    await expect(storage.updateChannel(traversal, () => undefined)).rejects.toThrow();
    await expect(storage.updateChannel(traversal, () => buildSession())).rejects.toThrow();

    expect(await storage.get(CHANNEL_ID)).toEqual(victim);
    expect(await readFile(join(serverDir, `${CHANNEL_ID}.json`), "utf8")).toBe(before);
    expect((await readdir(serverDir)).filter(name => name.endsWith(".json"))).toEqual([
      `${CHANNEL_ID}.json`,
    ]);
  });

  it("uses sidecar hold files and does not write pendingRequest onto channel JSON", async () => {
    const channel = buildSession();
    await storage.updateChannel(CHANNEL_ID, () => channel);

    expect(await storage.acquire(CHANNEL_ID, "first", 60_000)).toBe(true);
    expect(await storage.acquire(CHANNEL_ID, "second", 60_000)).toBe(false);
    expect(await storage.isHeld(CHANNEL_ID, "first")).toBe(true);

    const serverDir = join(root, "server");
    const names = await readdir(serverDir);
    expect(names.filter(name => name.endsWith(".hold"))).toEqual([`${CHANNEL_ID}.hold`]);
    expect(JSON.parse(await readFile(join(serverDir, `${CHANNEL_ID}.json`), "utf8"))).toEqual(
      channel,
    );
    expect((await storage.list()).map(c => c.channelId)).toEqual([CHANNEL_ID]);

    await storage.release(CHANNEL_ID, "second");
    expect(await storage.isHeld(CHANNEL_ID, "first")).toBe(true);
    await storage.release(CHANNEL_ID, "first");
    expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    expect((await readdir(serverDir)).filter(name => name.endsWith(".hold"))).toEqual([]);
  });

  it("treats an expired hold as free and replaces it", async () => {
    expect(await storage.acquire(CHANNEL_ID, "expired", 1)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await storage.acquire(CHANNEL_ID, "next", 60_000)).toBe(true);
    expect(await storage.isHeld(CHANNEL_ID, "expired")).toBe(false);
    expect(await storage.isHeld(CHANNEL_ID, "next")).toBe(true);
  });

  it("does not drop a newer holder when an expired pendingId is released", async () => {
    expect(await storage.acquire(CHANNEL_ID, "expired", 1)).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    const [acquired] = await Promise.all([
      storage.acquire(CHANNEL_ID, "next", 60_000),
      storage.release(CHANNEL_ID, "expired"),
    ]);
    expect(acquired).toBe(true);
    expect(await storage.isHeld(CHANNEL_ID, "next")).toBe(true);
  });

  it("treats a missing hold as not held and ignores a matching release", async () => {
    expect(await storage.isHeld(CHANNEL_ID)).toBe(false);
    await expect(storage.release(CHANNEL_ID, "missing")).resolves.toBeUndefined();
  });

  it("list fails fast when a channel file contains invalid JSON", async () => {
    await storage.updateChannel(CHANNEL_ID, () => buildSession());
    await writeFile(join(root, "server", "0xbad.json"), "{not-json", "utf8");
    await expect(storage.list()).rejects.toThrow();
  });

  it("does not re-enter when the same pendingId still holds the lock", async () => {
    expect(await storage.acquire(CHANNEL_ID, "same-owner", 60_000)).toBe(true);
    const holdPath = join(root, "server", `${CHANNEL_ID}.hold`);
    const first = JSON.parse(await readFile(holdPath, "utf8")) as { expiresAt: number };
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await storage.acquire(CHANNEL_ID, "same-owner", 60_000)).toBe(false);
    const second = JSON.parse(await readFile(holdPath, "utf8")) as { expiresAt: number };
    expect(second.expiresAt).toBe(first.expiresAt);
    expect(await storage.isHeld(CHANNEL_ID, "same-owner")).toBe(true);
  });

  it("rethrows a corrupt hold file instead of treating it as free", async () => {
    expect(await storage.acquire(CHANNEL_ID, "ok", 60_000)).toBe(true);
    await writeFile(join(root, "server", `${CHANNEL_ID}.hold`), "{nope");
    await expect(storage.isHeld(CHANNEL_ID)).rejects.toThrow();
    await expect(storage.release(CHANNEL_ID, "ok")).rejects.toThrow();
    await expect(storage.acquire(CHANNEL_ID, "next", 60_000)).rejects.toThrow();
  });

  it("steals a stale hold.lock marker left after a crash", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, `${CHANNEL_ID}.hold.lock`);
    await writeFile(lockPath, "");
    const stale = new Date(Date.now() - 60_000);
    await utimes(lockPath, stale, stale);

    expect(await storage.acquire(CHANNEL_ID, "next", 60_000)).toBe(true);
    expect(await storage.isHeld(CHANNEL_ID, "next")).toBe(true);
  });

  it("does not steal a live owner's lock marker even when it is old", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, "live.lock");
    const handle = await acquireExclusiveFile(lockPath);
    try {
      const stale = new Date(Date.now() - 60_000);
      await utimes(lockPath, stale, stale);

      await expect(
        acquireExclusiveFile(lockPath, { maxAttempts: 2, retryIntervalMs: 1 }),
      ).rejects.toThrow(/contended/);
    } finally {
      await handle.close();
      await unlink(lockPath).catch(() => {});
    }
  });

  it("steals a lock marker whose owner is provably gone", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, "dead.lock");
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 2147483647, token: "dead-owner", createdAt: Date.now() }),
    );

    const handle = await acquireExclusiveFile(lockPath, { maxAttempts: 5, retryIntervalMs: 1 });
    await handle.close();
    await unlink(lockPath).catch(() => {});
  });

  it("rejects live lock-file contention after bounded attempts", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, "probe.lock");
    await writeFile(lockPath, "");

    await expect(
      acquireExclusiveFile(lockPath, { maxAttempts: 2, retryIntervalMs: 1, staleMs: 60_000 }),
    ).rejects.toThrow(/contended/);
  });

  it("steals a stale recovery lock left after a crash during recovery", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, "dead-recover.lock");
    const deadOwner = JSON.stringify({
      pid: 2147483647,
      token: "dead-owner",
      createdAt: Date.now(),
    });
    await writeFile(lockPath, deadOwner);
    await writeFile(`${lockPath}.recover`, deadOwner);

    const handle = await acquireExclusiveFile(lockPath, { maxAttempts: 10, retryIntervalMs: 1 });
    await expect(readFile(`${lockPath}.recover`, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await handle.close();
    await unlink(lockPath).catch(() => {});
  });

  it("lets at most one contender recover a dead-owner lock", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, "dead-race.lock");
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 2147483647, token: "dead-owner", createdAt: Date.now() }),
    );

    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    let firstUnlinkPaused = false;
    const firstUnlinkSeen = deferred<void>();
    const resumeFirstUnlink = deferred<void>();
    fs.promises.unlink = (async path => {
      if (String(path) === lockPath && !firstUnlinkPaused) {
        firstUnlinkPaused = true;
        firstUnlinkSeen.resolve();
        await resumeFirstUnlink.promise;
      }
      return originalUnlink(path);
    }) as typeof fs.promises.unlink;
    syncBuiltinESMExports();

    let holders = 0;
    let maxHolders = 0;
    const track = async () => {
      const handle = await acquireExclusiveFile(lockPath, {
        maxAttempts: 40,
        retryIntervalMs: 5,
      });
      holders += 1;
      maxHolders = Math.max(maxHolders, holders);
      return handle;
    };

    try {
      const first = track();
      await firstUnlinkSeen.promise;
      const second = track();
      await new Promise(resolve => setTimeout(resolve, 40));
      resumeFirstUnlink.resolve();
      const settled = await Promise.allSettled([first, second]);
      expect(maxHolders).toBe(1);
      expect(settled.filter(result => result.status === "fulfilled")).toHaveLength(1);
      for (const result of settled) {
        if (result.status === "fulfilled") {
          await result.value.close();
        }
      }
    } finally {
      fs.promises.unlink = originalUnlink;
      syncBuiltinESMExports();
      await unlink(lockPath).catch(() => {});
    }
  });

  it("does not let a recoverer unlink a live marker created after an empty recheck", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, "empty-recheck.lock");
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 2147483647, token: "dead-owner", createdAt: Date.now() }),
    );

    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    const originalOpen = fs.promises.open.bind(fs.promises);
    let unlinkCount = 0;
    let pausedCreate = false;
    let pausedSecondUnlink = false;
    const firstUnlinkSeen = deferred<void>();
    const resumeFirstUnlink = deferred<void>();
    const createPaused = deferred<void>();
    const resumeCreate = deferred<void>();
    const secondUnlinkSeen = deferred<void>();
    const resumeSecondUnlink = deferred<void>();

    fs.promises.unlink = (async path => {
      if (String(path) === lockPath) {
        unlinkCount += 1;
        if (unlinkCount === 1) {
          firstUnlinkSeen.resolve();
          await resumeFirstUnlink.promise;
        } else if (!pausedSecondUnlink) {
          pausedSecondUnlink = true;
          secondUnlinkSeen.resolve();
          await resumeSecondUnlink.promise;
        }
      }
      return originalUnlink(path);
    }) as typeof fs.promises.unlink;
    fs.promises.open = (async (path, flags, mode) => {
      const missing = await readFile(lockPath, "utf8").then(
        () => false,
        () => true,
      );
      if (
        !pausedCreate &&
        missing &&
        String(path) === lockPath &&
        typeof flags === "number" &&
        (flags & constants.O_EXCL) !== 0
      ) {
        pausedCreate = true;
        createPaused.resolve();
        await resumeCreate.promise;
      }
      return originalOpen(path, flags, mode);
    }) as typeof fs.promises.open;
    syncBuiltinESMExports();

    let holders = 0;
    let maxHolders = 0;
    const track = async () => {
      const handle = await acquireExclusiveFile(lockPath, {
        maxAttempts: 80,
        retryIntervalMs: 5,
      });
      holders += 1;
      maxHolders = Math.max(maxHolders, holders);
      return handle;
    };

    try {
      const first = track();
      await firstUnlinkSeen.promise;
      const second = track();
      await new Promise(resolve => setTimeout(resolve, 40));
      resumeFirstUnlink.resolve();
      await createPaused.promise;
      const sawSecondUnlink = await Promise.race([
        secondUnlinkSeen.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 80)),
      ]);
      resumeCreate.resolve();
      if (sawSecondUnlink) {
        const started = Date.now();
        while (Date.now() - started < 500) {
          try {
            const raw = await readFile(lockPath, "utf8");
            if (raw.includes(`"pid":${process.pid}`)) break;
          } catch {
            // Wait until the paused creator writes a live marker.
          }
          await new Promise(resolve => setTimeout(resolve, 5));
        }
      }
      resumeSecondUnlink.resolve();
      const settled = await Promise.allSettled([first, second]);
      expect(maxHolders).toBe(1);
      expect(settled.filter(result => result.status === "fulfilled")).toHaveLength(1);
      for (const result of settled) {
        if (result.status === "fulfilled") {
          holders -= 1;
          await result.value.close();
        }
      }
    } finally {
      resumeFirstUnlink.resolve();
      resumeCreate.resolve();
      resumeSecondUnlink.resolve();
      fs.promises.unlink = originalUnlink;
      fs.promises.open = originalOpen;
      syncBuiltinESMExports();
      await unlink(lockPath).catch(() => {});
    }
  });

  it("releases the channel lock when a live recovery marker is present", async () => {
    const serverDir = join(root, "server");
    await mkdir(serverDir, { recursive: true });
    const lockPath = join(serverDir, `${CHANNEL_ID}.json.lock`);
    await writeFile(
      `${lockPath}.recover`,
      JSON.stringify({ pid: process.pid, token: "live-recover", createdAt: Date.now() }),
    );

    await expect(storage.updateChannel(CHANNEL_ID, current => current)).resolves.toEqual({
      channel: undefined,
      status: "unchanged",
    });
    await expect(readFile(lockPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(storage.updateChannel(CHANNEL_ID, current => current)).resolves.toEqual({
      channel: undefined,
      status: "unchanged",
    });
  });

  it("preserves the updateChannel callback error when lock release fails", async () => {
    const lockPath = join(root, "server", `${CHANNEL_ID}.json.lock`);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    fs.promises.unlink = (async path => {
      if (String(path) === lockPath) {
        throw Object.assign(new Error("release unlink failed"), { code: "EACCES" });
      }
      return originalUnlink(path);
    }) as typeof fs.promises.unlink;
    syncBuiltinESMExports();

    try {
      await expect(
        storage.updateChannel(CHANNEL_ID, () => {
          throw new Error("body failed");
        }),
      ).rejects.toThrow("body failed");
    } finally {
      fs.promises.unlink = originalUnlink;
      syncBuiltinESMExports();
      await unlink(lockPath).catch(() => {});
    }
  });

  it("does not unlink a successor lock when a displaced holder releases", async () => {
    const lockPath = join(root, "server", `${CHANNEL_ID}.json.lock`);
    const originalReadFile = fs.promises.readFile.bind(fs.promises);
    const entered = deferred<void>();
    const resume = deferred<void>();
    let paused = false;
    fs.promises.readFile = (async (path, options) => {
      if (!paused && String(path) === join(root, "server", `${CHANNEL_ID}.json`)) {
        paused = true;
        entered.resolve();
        await resume.promise;
      }
      return originalReadFile(path, options);
    }) as typeof fs.promises.readFile;
    syncBuiltinESMExports();

    const update = storage.updateChannel(CHANNEL_ID, current => current);
    try {
      await entered.promise;
      const successor = JSON.stringify({
        pid: process.pid,
        token: "successor-live",
        createdAt: Date.now(),
      });
      await writeFile(lockPath, successor);
      resume.resolve();
      await update;
      expect(await readFile(lockPath, "utf8")).toBe(successor);
    } finally {
      fs.promises.readFile = originalReadFile;
      syncBuiltinESMExports();
      resume.resolve();
      await update.catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  });
});

describe("File durable + Redis lock", () => {
  it("wires File storage with an explicit Redis lock store", async () => {
    const root = await mkdtemp(join(tmpdir(), "x402-bs-mixed-"));
    try {
      const file = new FileChannelStorage({ directory: root });
      const redisLock = new RedisChannelLockStorage({
        client: new MockRedisClient(),
        keyPrefix: "test:mixed",
      });
      const scheme = new BatchSettlementEvmScheme("0x9876543210987654321098765432109876543210", {
        storage: file,
        lockStorage: redisLock,
      });
      expect(scheme.getStorage()).toBe(file);
      expect(scheme.getLockStorage()).toBe(redisLock);
      expect(await redisLock.acquire(CHANNEL_ID, "pending", 60_000)).toBe(true);
      expect(await file.isHeld(CHANNEL_ID)).toBe(false);
      expect(await redisLock.isHeld(CHANNEL_ID, "pending")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("FileClientChannelStorage", () => {
  let root: string;
  let storage: FileClientChannelStorage;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "x402-bs-client-"));
    storage = new FileClientChannelStorage({ directory: root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("round-trips a canonical key with a lowercased, byte-identical JSON file", async () => {
    const ctx: BatchSettlementClientContext = {
      chargedCumulativeAmount: "1000",
      balance: "10000000",
      totalClaimed: "0",
      signedMaxClaimable: "1000",
      signature: "0xdeadbeef",
    };
    await storage.set(MIXED_CASE_ID, ctx);

    expect(await storage.get(MIXED_CASE_ID)).toEqual(ctx);
    expect(await storage.get(MIXED_CASE_ID.toLowerCase())).toEqual(ctx);

    const clientDir = join(root, "client");
    const files = (await readdir(clientDir)).filter(name => name.endsWith(".json"));
    expect(files).toEqual([`${MIXED_CASE_ID.toLowerCase()}.json`]);

    const onDisk = await readFile(join(clientDir, files[0]), "utf8");
    expect(onDisk).toBe(`${JSON.stringify(ctx, null, 2)}\n`);
  });

  it("treats delete of a missing channel file as success", async () => {
    await expect(storage.delete(MIXED_CASE_ID)).resolves.toBeUndefined();
  });

  it.each(MALFORMED_IDS)("rejects malformed key %j across get/set/delete", async id => {
    await expect(storage.get(id)).rejects.toThrow();
    await expect(storage.set(id, { chargedCumulativeAmount: "1" })).rejects.toThrow();
    await expect(storage.delete(id)).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });
});

describe("storage-utils", () => {
  it("rejects a filename that escapes the storage root", () => {
    expect(resolveWithinDir("/tmp/x402-root", "channels.json")).toBe(
      resolve("/tmp/x402-root/channels.json"),
    );
    expect(() => resolveWithinDir("/tmp/x402-root", "../etc/passwd")).toThrow(
      "resolved channel path escapes storage root",
    );
  });

  it("recognizes only Node ENOENT errors", () => {
    expect(isNodeEnoent(Object.assign(new Error("missing"), { code: "ENOENT" }))).toBe(true);
    expect(isNodeEnoent(Object.assign(new Error("denied"), { code: "EACCES" }))).toBe(false);
    expect(isNodeEnoent("missing")).toBe(false);
    expect(isNodeEnoent(null)).toBe(false);
  });

  it("readJsonFile returns undefined for a missing file and rethrows parse errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "x402-json-"));
    try {
      expect(await readJsonFile(join(dir, "missing.json"))).toBeUndefined();
      const bad = join(dir, "bad.json");
      await writeFile(bad, "{nope");
      await expect(readJsonFile(bad)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writeJsonAtomic creates parent directories and persists formatted JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "x402-atomic-"));
    try {
      const path = join(dir, "nested", "file.json");
      await writeJsonAtomic(path, { ok: true });
      expect(await readFile(path, "utf8")).toBe(`${JSON.stringify({ ok: true }, null, 2)}\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writeJsonAtomic overwrites an existing destination file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "x402-replace-"));
    try {
      const path = join(dir, "state.json");
      await writeJsonAtomic(path, { version: 1 });
      await writeJsonAtomic(path, { version: 2 });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 2 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("matchesChannelQuery / sortChannels", () => {
  it("compares uint256 amounts as BigInt, not lexicographic strings", () => {
    expect(
      matchesChannelQuery(buildSession({ chargedCumulativeAmount: "10", totalClaimed: "9" }), {
        kind: "claimable",
      }),
    ).toBe(true);
    expect(
      matchesChannelQuery(buildSession({ chargedCumulativeAmount: "9", totalClaimed: "10" }), {
        kind: "claimable",
      }),
    ).toBe(false);
  });

  it("treats lastRequestTimestamp equal to idleAtOrBefore as idle", () => {
    const channel = buildSession({ lastRequestTimestamp: 1000, balance: "1" });
    expect(matchesChannelQuery(channel, { kind: "idleRefundable", idleAtOrBefore: 1000 })).toBe(
      true,
    );
    expect(matchesChannelQuery(channel, { kind: "idleRefundable", idleAtOrBefore: 999 })).toBe(
      false,
    );
  });

  it("does not match a network filter when the row has no network field", () => {
    expect(
      matchesChannelQuery(buildSession({ chargedCumulativeAmount: "10" }), {
        kind: "claimable",
        network: "eip155:84532",
      }),
    ).toBe(false);
  });

  it("sorts claimable rows withdraw-pending first without mutating the input", () => {
    const pending = buildSession({
      channelId: "0x2222222222222222222222222222222222222222222222222222222222222222",
      withdrawRequestedAt: 1,
    });
    const fresh = buildSession({
      channelId: "0x1111111111111111111111111111111111111111111111111111111111111111",
      withdrawRequestedAt: 0,
    });
    const input = [fresh, pending];
    expect(sortChannels(input, { kind: "claimable" }).map(channel => channel.channelId)).toEqual([
      pending.channelId,
      fresh.channelId,
    ]);
    expect(input).toEqual([fresh, pending]);
  });
});

describe("queryChannels", () => {
  it("prefers a native query implementation over the scan shim", async () => {
    const inner = new InMemoryChannelStorage();
    await inner.updateChannel(CHANNEL_ID, () =>
      buildSession({ chargedCumulativeAmount: "10", totalClaimed: "0" }),
    );
    const queried = buildSession({
      channelId: "0x9999999999999999999999999999999999999999999999999999999999999999",
      chargedCumulativeAmount: "1",
    });
    const query = async () => ({ items: [queried] });
    const storage = Object.assign(inner, { query });

    await expect(queryChannels(storage, { kind: "claimable" })).resolves.toEqual({
      items: [queried],
    });
  });
});
