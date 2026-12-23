import { describe, it, expect } from "vitest";
import { SettlementCache } from "../../src/settlementCache";
import { SETTLEMENT_TTL_MS } from "../../src/constants";

describe("SettlementCache", () => {
  const t = 1_700_000_000_000;

  it("keeps per-key expiry and prunes only expired entries", () => {
    let now = t;
    const cache = new SettlementCache(() => now);

    expect(cache.isDuplicateUntil("long", t + 300_000)).toBe(false);
    expect(cache.isDuplicate("short")).toBe(false);

    now = t + SETTLEMENT_TTL_MS + 1000;
    expect(cache.isDuplicateUntil("long", now + 1000)).toBe(true);
    expect(cache.isDuplicate("short")).toBe(false);

    now = t + 301_000;
    expect(cache.isDuplicateUntil("long", now + 1000)).toBe(false);
  });

  it("does not expire an entry exactly at its expiry time", () => {
    let now = t;
    const cache = new SettlementCache(() => now);
    expect(cache.isDuplicateUntil("k", t + 1000)).toBe(false);
    now = t + 1000;
    expect(cache.isDuplicate("k")).toBe(true);
    now = t + 1001;
    expect(cache.isDuplicate("k")).toBe(false);
  });

  it("delete allows the key to be recorded again", () => {
    const cache = new SettlementCache(() => t);
    expect(cache.isDuplicateUntil("k", t + 1000)).toBe(false);
    expect(cache.isDuplicateUntil("k", t + 1000)).toBe(true);
    cache.delete("k");
    expect(cache.isDuplicateUntil("k", t + 1000)).toBe(false);
  });

  it("defaults to Date.now", () => {
    const cache = new SettlementCache();
    expect(cache.isDuplicate("a")).toBe(false);
    expect(cache.isDuplicate("a")).toBe(true);
  });
});
