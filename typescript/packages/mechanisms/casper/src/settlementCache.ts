import { SETTLEMENT_TTL_MS } from "./constants";

/**
 * In-memory cache for deduplicating concurrent settlement requests.
 *
 * Without it, two concurrent settles both pass verify (the nonce is still
 * unused on chain) and both broadcast, with the facilitator paying gas for the
 * one that fails. Because Node.js is single-threaded, no lock is required: the
 * cache check + insert must simply occur before the first `await` in the
 * settle path.
 */
export class SettlementCache {
  /** Maps each tracked key to the time (ms since epoch) it expires. */
  private readonly entries = new Map<string, number>();

  /**
   * Creates an empty cache.
   *
   * @param now - Clock returning the current time in milliseconds (defaults to `Date.now`).
   */
  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Returns `true` if `key` is already pending settlement (duplicate).
   * Otherwise records the key as pending for `SETTLEMENT_TTL_MS` and returns `false`.
   *
   * @param key - The unique identifier for the settlement.
   * @returns `true` if the key was already present; `false` otherwise.
   */
  isDuplicate(key: string): boolean {
    return this.isDuplicateUntil(key, this.now() + SETTLEMENT_TTL_MS);
  }

  /**
   * Like `isDuplicate`, but the entry is tracked until `expiresAtMs` instead of
   * for `SETTLEMENT_TTL_MS`. An existing entry keeps its own expiry.
   *
   * @param key - The unique identifier for the settlement.
   * @param expiresAtMs - Expiry time in milliseconds since epoch.
   * @returns `true` if the key was already present; `false` otherwise.
   */
  isDuplicateUntil(key: string, expiresAtMs: number): boolean {
    this.prune();
    if (this.entries.has(key)) {
      return true;
    }
    this.entries.set(key, expiresAtMs);
    return false;
  }

  /**
   * Removes a pending settlement key so a settle that failed before
   * broadcasting can be retried before the entry expires.
   *
   * @param key - The key to remove.
   */
  delete(key: string): void {
    this.entries.delete(key);
  }

  /**
   * Removes entries whose expiry is strictly before the current time.
   */
  private prune(): void {
    const now = this.now();
    for (const [key, expiresAt] of this.entries) {
      if (now > expiresAt) {
        this.entries.delete(key);
      }
    }
  }
}
