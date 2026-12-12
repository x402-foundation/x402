import type { AttoNetwork } from "./types";

export interface AttoSettlementKey {
  network: AttoNetwork;
  /** Canonical uppercase native block hash. */
  hash: string;
}

export type AttoSettlementState = "in-flight" | "submitted" | "confirmed" | "rejected";

export interface AttoSettlementClaim {
  id: string;
  state: AttoSettlementState;
  /** Fingerprint of the selected payment terms. */
  terms: string;
}

/**
 * Duplicate-settlement guard shared by every facilitator replica.
 *
 * Production deployments must supply a durable implementation that enforces
 * atomic uniqueness on `(network, hash)` and compares both `id` and state on
 * `markSubmitted`, `markFinal`, and `release`. Never expire `in-flight` or
 * `submitted` claims by age because Atto has no native transaction expiry;
 * retain consumed keys until settlement history or canonical ledger evidence
 * rejects replay.
 */
export interface AttoSettlementStore {
  get(key: AttoSettlementKey): Promise<AttoSettlementClaim | undefined>;
  claim(
    key: AttoSettlementKey,
    claim: AttoSettlementClaim,
  ): Promise<"fresh" | "capacity-exceeded" | AttoSettlementClaim>;
  /** Moves an `in-flight` claim owned by `id` to `submitted` before broadcasting. */
  markSubmitted(key: AttoSettlementKey, id: string): Promise<boolean>;
  /** Atomically finalizes a `submitted` claim owned by `id`; returns true only once. */
  markFinal(key: AttoSettlementKey, id: string, state: "confirmed" | "rejected"): Promise<boolean>;
  /** Removes a claim only while `in-flight` and owned by `id`. */
  release(key: AttoSettlementKey, id: string): Promise<void>;
}

const cacheKey = ({ network, hash }: AttoSettlementKey) => `${network}/${hash.toUpperCase()}`;

/** Bounded process-local store for tests and single-process development. Evicts only terminal claims. */
export class InMemoryAttoSettlementStore implements AttoSettlementStore {
  private readonly claims = new Map<string, AttoSettlementClaim>();

  /**
   * Sets a hard entry limit for the store.
   *
   * @param maxEntries - Maximum retained claims.
   */
  constructor(private readonly maxEntries = 4096) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      throw new Error("Atto settlement store capacity must be a positive safe integer");
    }
  }

  /**
   * Reads a snapshot of a claim.
   *
   * @param key - Canonical settlement key.
   * @returns Existing claim, if any.
   */
  async get(key: AttoSettlementKey): Promise<AttoSettlementClaim | undefined> {
    const claim = this.claims.get(cacheKey(key));
    return claim && { ...claim };
  }

  /**
   * Inserts a claim synchronously with no intervening asynchronous work.
   *
   * @param key - Canonical settlement key.
   * @param claim - Initial claim record.
   * @returns Insert, capacity, or conflict decision.
   */
  async claim(
    key: AttoSettlementKey,
    claim: AttoSettlementClaim,
  ): Promise<"fresh" | "capacity-exceeded" | AttoSettlementClaim> {
    const entry = cacheKey(key);
    const existing = this.claims.get(entry);
    if (existing) return { ...existing };
    if (this.claims.size >= this.maxEntries && !this.evictOldestTerminal()) {
      return "capacity-exceeded";
    }
    this.claims.set(entry, { ...claim });
    return "fresh";
  }

  /**
   * Marks the caller's `in-flight` claim as `submitted` before network submission.
   *
   * @param key - Canonical settlement key.
   * @param id - Expected claim id.
   * @returns Whether this caller applied the transition.
   */
  async markSubmitted(key: AttoSettlementKey, id: string): Promise<boolean> {
    const claim = this.claims.get(cacheKey(key));
    if (claim?.id !== id || claim.state !== "in-flight") return false;
    claim.state = "submitted";
    return true;
  }

  /**
   * Finalizes a `submitted` claim exactly once.
   *
   * @param key - Canonical settlement key.
   * @param id - Expected claim id.
   * @param state - Terminal settlement state.
   * @returns Whether this caller won finalization.
   */
  async markFinal(
    key: AttoSettlementKey,
    id: string,
    state: "confirmed" | "rejected",
  ): Promise<boolean> {
    const claim = this.claims.get(cacheKey(key));
    if (claim?.id !== id || claim.state !== "submitted") return false;
    claim.state = state;
    return true;
  }

  /**
   * Releases the caller's `in-flight` claim before any possible submission.
   *
   * @param key - Canonical settlement key.
   * @param id - Expected claim id.
   */
  async release(key: AttoSettlementKey, id: string): Promise<void> {
    const entry = cacheKey(key);
    const claim = this.claims.get(entry);
    if (claim?.id === id && claim.state === "in-flight") this.claims.delete(entry);
  }

  /**
   * Evicts the oldest terminal claim when the store reaches capacity.
   *
   * @returns Whether a terminal entry was removed.
   */
  private evictOldestTerminal(): boolean {
    for (const [entry, record] of this.claims) {
      if (record.state === "confirmed" || record.state === "rejected") {
        this.claims.delete(entry);
        return true;
      }
    }
    return false;
  }
}
