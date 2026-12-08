import type { SettleResponse } from "@x402/core/types";
import type { PreparedTransaction } from "./types";

export interface SettlementRecord {
  fingerprint: string;
  prepared?: PreparedTransaction;
  result?: SettleResponse;
}
/** Durable implementations must provide atomic create across all workers.
 * Retain terminal records and locks until explicitly reconciled; never expire a pending claim.
 */
export interface SettlementStore {
  get(key: string): Promise<SettlementRecord | undefined>;
  create(key: string, record: SettlementRecord): Promise<boolean>;
  update(key: string, record: SettlementRecord): Promise<void>;
  delete(key: string): Promise<void>;
}
/** Development-only storage. Production must supply durable, atomic shared storage. */
export class MemorySettlementStore implements SettlementStore {
  private readonly records = new Map<string, SettlementRecord>();
  /**
   * Read a detached snapshot.
   *
   * @param key - Authorization identity.
   * @returns Stored record, when present.
   */
  async get(key: string): Promise<SettlementRecord | undefined> {
    const v = this.records.get(key);
    return v ? structuredClone(v) : undefined;
  }
  /**
   * Atomically claim an unused authorization in this process.
   *
   * @param key - Authorization identity.
   * @param record - Preparing record bound to the original terms.
   * @returns Whether the claim was acquired.
   */
  async create(key: string, record: SettlementRecord): Promise<boolean> {
    if (this.records.has(key)) return false;
    this.records.set(key, structuredClone(record));
    return true;
  }
  /**
   * Save a detached transaction/result before returning.
   *
   * @param key - Claimed authorization identity.
   * @param record - Updated original record.
   */
  async update(key: string, record: SettlementRecord): Promise<void> {
    if (!this.records.has(key)) throw new Error("Missing settlement claim");
    this.records.set(key, structuredClone(record));
  }
  /**
   * Release only a claim known to precede submission.
   *
   * @param key - Authorization identity.
   */
  async delete(key: string): Promise<void> {
    this.records.delete(key);
  }
}
