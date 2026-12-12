/* eslint-disable jsdoc/require-jsdoc */
import {
  address,
  getBase64Codec,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import type { Network, PaymentRequirements, SettleResponse } from "@x402/core/types";

import { findAssociatedTokenPda } from "@solana-program/token-2022";

import { SLOT_COMMITMENT } from "../../payment-channels/commitments";
import type { Channel } from "../../payment-channels/generated/accounts/channel";
import type { ChannelStatus } from "../../payment-channels/onchain";
import { OPEN_SLOT_WINDOW, parseU64 } from "../../payment-channels/open";
import type { BatchFacilitatorSigner } from "../../payment-channels/signer";
import type { FacilitatorConfirmedTransaction, FacilitatorTokenBalance } from "../../signer";
import type { BatchChannelConfig } from "../types";
import {
  ALL_CHANNEL_STATUSES,
  CHANNEL_BUSY,
  closedFailure,
  settleFailure,
  settlementPending,
} from "./responses";
import { SETTLEMENT_TTL_MS } from "../../constants";
import { ErrSettlementPending } from "../../exact/facilitator/errors";
import { recordPendingOrTerminal } from "../../utils";
import type { BatchSvmFacilitatorConfig } from "./bindingSource";
import type { BatchTerms } from "./types";

/** @deprecated Use PendingSettlementStore and a separate DuplicateSettlementStore. */
export interface BatchPendingSettlementStore extends PendingSettlementStore {
  /** Atomically reserve an operation before sending. Required across processes. */
  setIfAbsent?(key: string, value: string): Promise<boolean>;
  /** Remove only this transaction, preserving a successor reserved by another worker. */
  deleteIfEquals?(key: string, value: string): Promise<boolean>;
}

/** @deprecated Use InMemoryPendingSettlementStore from @x402/core/facilitator. */
export class InMemoryBatchPendingSettlementStore implements BatchPendingSettlementStore {
  private readonly records = new Map<string, string>();

  async get(key: string): Promise<string | undefined> {
    return this.records.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    this.records.set(key, value);
  }

  async setIfAbsent(key: string, value: string): Promise<boolean> {
    if (this.records.has(key)) return false;
    this.records.set(key, value);
    return true;
  }

  async deleteIfEquals(key: string, value: string): Promise<boolean> {
    if (this.records.get(key) !== value) return false;
    this.records.delete(key);
    return true;
  }

  async delete(key: string): Promise<void> {
    this.records.delete(key);
  }
}

/** Atomic reservations shared by every worker settling the same operation. */
export interface DuplicateSettlementStore {
  /** Insert only if absent or expired. The TTL is in milliseconds. */
  reserve(key: string, token: string, ttlMs: number): Promise<boolean>;
  /** Delete only when the value still equals this owner's token. */
  release(key: string, token: string): Promise<void>;
}

/** Single-process reservations. A successful broadcast holds its key through blockhash expiry. */
export class InMemoryDuplicateSettlementStore implements DuplicateSettlementStore {
  private readonly entries = new Map<string, { token: string; expires: number }>();

  async reserve(key: string, token: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    for (const [name, entry] of this.entries) {
      if (entry.expires <= now) this.entries.delete(name);
    }
    if (this.entries.has(key)) return false;
    this.entries.set(key, { token, expires: now + ttlMs });
    return true;
  }

  async release(key: string, token: string): Promise<void> {
    if (this.entries.get(key)?.token === token) this.entries.delete(key);
  }
}

export const RESERVATION_TTL_MS = SETTLEMENT_TTL_MS + 60_000;

/** New pending records keep the signature and its signed bytes in a single write. */
export type PendingBroadcast = {
  signature: string;
  wire?: string;
  reservation?: string;
  token?: string;
};

export function parseBroadcast(record: string): PendingBroadcast {
  // Previously the signature was stored alone, with an optional separate wire key.
  return record.startsWith("{") ? JSON.parse(record) : { signature: record };
}

/** Storage boundaries for pending chain observations and undelivered payouts. */
export class BatchRecovery {
  readonly pending: PendingSettlementStore;
  readonly duplicates: DuplicateSettlementStore;
  private readonly payouts: PendingSettlementStore;
  private readonly notify: BatchSvmFacilitatorConfig["onDistributionConfirmed"];

  constructor(config: BatchSvmFacilitatorConfig) {
    this.pending = config.pendingSettlementStore ?? new InMemoryPendingSettlementStore();
    this.duplicates = config.duplicateSettlementStore ?? new InMemoryDuplicateSettlementStore();
    this.payouts = config.payoutStore ?? new InMemoryBatchPendingSettlementStore();
    this.notify = config.onDistributionConfirmed;
  }

  async release(key: string, token: string): Promise<void> {
    try {
      await this.duplicates.release(key, token);
    } catch {
      // Bounded by the reservation TTL.
    }
  }

  async record(
    key: string,
    broadcast: PendingBroadcast,
    network: Network,
    payer: string,
    error: unknown,
  ): Promise<SettleResponse> {
    const record = broadcast.wire ? JSON.stringify(broadcast) : broadcast.signature;
    const response = await recordPendingOrTerminal(
      this.pending,
      key,
      record,
      payer,
      network,
      ErrSettlementPending,
      "transaction_failed",
      error,
    );
    // The signed wire and reservation token never leave storage.
    return { ...response, transaction: broadcast.signature };
  }

  async forget(key: string, signature: string, network: string): Promise<void> {
    const current = await this.pending.get(key);
    if (!current || parseBroadcast(current).signature !== signature) return;
    const legacy: BatchPendingSettlementStore = this.pending;
    if (legacy.deleteIfEquals) await legacy.deleteIfEquals(key, current);
    else await this.pending.delete(key);
    if (current === signature) await discardWire(this.pending, network, signature);
  }

  /**
   * Only one retry may consume a pending signature, even after a worker restart.
   *
   * @param key - Operation being resumed
   * @param network - Network for duplicate responses
   * @param payer - Payer for duplicate responses
   * @param resume - Finish the pending transaction under a reservation
   * @returns The resumed result, duplicate rejection or undefined for fresh work
   */
  async recover<T>(
    key: string,
    network: Network,
    payer: string,
    resume: (record: string) => Promise<T>,
  ): Promise<T | SettleResponse | undefined> {
    const record = await this.pending.get(key);
    if (!record) return;
    const lock = `${key}:recover`;
    const token = crypto.randomUUID();
    if (!(await this.duplicates.reserve(lock, token, RESERVATION_TTL_MS))) {
      return settleFailure(network, CHANNEL_BUSY, payer);
    }
    try {
      if ((await this.pending.get(key)) !== record)
        return settleFailure(network, CHANNEL_BUSY, payer);
      // Older workers wrote completion first, then removed the pending signature.
      // A crash between writes must not turn a completed operation back into a success.
      if (!record.startsWith("{") && (await this.pending.get(`${key}:completed`)) === record) {
        await this.forget(key, record, network);
        return;
      }
      return await resume(record);
    } finally {
      await this.release(lock, token);
    }
  }

  // The sweep's pending key covers all watermarks of the batch. While this
  // worker accounts for one sweep, a later claim must not overwrite that key.
  async distribution(
    key: string,
    network: Network,
    run: () => Promise<SettleResponse>,
  ): Promise<SettleResponse> {
    const lock = `${key}:run`;
    const token = crypto.randomUUID();
    if (!(await this.duplicates.reserve(lock, token, RESERVATION_TTL_MS)))
      return settleFailure(network, CHANNEL_BUSY, "");
    try {
      return await run();
    } finally {
      await this.release(lock, token);
    }
  }

  /**
   * Resume only the unacknowledged hook, never an already delivered result.
   *
   * @param key - Operation whose payout may need delivery
   * @param requirements - Payout terms
   * @param refresh - Refresh optional channel states at or past the confirmation slot
   * @returns The result of delivery, if a payout is waiting
   */
  async retryPayout(
    key: string,
    requirements: PaymentRequirements,
    refresh?: (response: SettleResponse, slot: string | undefined) => Promise<SettleResponse>,
  ): Promise<SettleResponse | undefined> {
    if (!this.notify) return;
    const stored = await this.payouts.get(`${key}:payout`);
    if (!stored) return;
    const { response, slot } = JSON.parse(stored) as { response: SettleResponse; slot?: string };
    const current = refresh ? await refresh(response, slot) : response;
    return this.deliver(key, requirements, current, { recovered: true, stored });
  }

  /**
   * Record before calling the hook, and remove the payout only after it succeeds.
   *
   * @param key - Stable operation key
   * @param requirements - Payout terms
   * @param response - Confirmed receiver payout or cooperative close
   * @param options - Recovery context
   * @param options.recovered - Whether a pending record may need removing
   * @param options.stored - Existing payout to acknowledge on retry
   * @param options.slot - Slot floor for subsequent distribution reads
   * @returns Confirmed payout, duplicate rejection or pending delivery response
   */
  async deliver(
    key: string,
    requirements: PaymentRequirements,
    response: SettleResponse,
    options: { recovered: boolean; stored?: string; slot?: string },
  ): Promise<SettleResponse> {
    const { recovered, stored, slot } = options;
    const { network, payer = "", transaction } = response;
    if (!this.notify) {
      try {
        if (recovered) await this.forget(key, transaction, network);
        return response;
      } catch (error) {
        return settlementPending(network, payer, transaction, String(error));
      }
    }
    const token = crypto.randomUUID();
    const lock = `${key}:deliver`;
    const resultKey = `${key}:payout`;
    try {
      if (!(await this.duplicates.reserve(lock, token, RESERVATION_TTL_MS)))
        return settleFailure(network, CHANNEL_BUSY, payer);
    } catch (error) {
      return stored || recovered
        ? settlementPending(network, payer, transaction, String(error))
        : this.record(key, { signature: transaction }, network, payer, error);
    }
    try {
      if (stored) {
        if ((await this.payouts.get(resultKey)) !== stored)
          return settleFailure(network, CHANNEL_BUSY, payer);
      } else {
        try {
          await this.payouts.set(resultKey, JSON.stringify({ response, slot }));
        } catch (error) {
          return recovered
            ? settlementPending(network, payer, transaction, String(error))
            : this.record(key, { signature: transaction }, network, payer, error);
        }
      }
      if (recovered) await this.forget(key, transaction, network);
      // A cooperative refund returns the payer's refund as amount; the hook records the receiver leg.
      const paid = response.extra?.paidToReceiver;
      await this.notify(
        typeof paid === "string" ? { ...response, amount: paid } : response,
        requirements,
      );
      await this.payouts.delete(resultKey);
      return response;
    } catch (error) {
      return settlementPending(network, payer, transaction, String(error));
    } finally {
      await this.release(lock, token);
    }
  }
}

/**
 * Thrown when a confirmed sweep, seal or cooperative refund cannot be
 * attributed from balance evidence because the merchant recipient is also the
 * refund or treasury beneficiary of a closed channel, or, with a cause, because
 * the visible transaction does not carry the balances the payout is read from.
 * The transaction landed; only its accounting is unresolved, so it is reported
 * with its own reason rather than left pending.
 */
export class PayoutAttributionAmbiguousError extends Error {
  constructor(cause?: unknown) {
    super(
      cause === undefined
        ? "closed-channel payout shares its recipient with refund or treasury; transfer attribution is ambiguous"
        : `confirmed payout cannot be attributed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "PayoutAttributionAmbiguousError";
  }
}

/**
 * Whether a broadcast whose confirmation was never observed can no longer
 * land. Blockhash validity is checked before the final history lookup, so a
 * transaction included right before its blockhash expired is still found and
 * stays on the reconcile path. Anything uncertain answers `false`: a
 * transaction that may have landed is never reported as failed.
 *
 * @param signer - Facilitator signer; needs `isBlockhashValid` and `getConfirmedTransaction`
 * @param signature - Recorded signature of the broadcast
 * @param network - Network it was submitted to
 * @param wire - The signed bytes that were (or would have been) sent
 * @returns `true` only when the blockhash is invalid and no record of the signature exists
 */
export async function broadcastExpiredWithoutLanding(
  signer: Pick<BatchFacilitatorSigner, "isBlockhashValid" | "getConfirmedTransaction">,
  signature: string,
  network: string,
  wire: string | undefined,
): Promise<boolean> {
  if (!wire || !signer.isBlockhashValid) return false;
  try {
    const transaction = getTransactionDecoder().decode(getBase64Codec().encode(wire));
    const { lifetimeToken } = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes,
    );
    if (await signer.isBlockhashValid(lifetimeToken, network)) return false;
    return (await signer.getConfirmedTransaction(signature, network)) === null;
  } catch {
    return false;
  }
}

/**
 * Drop the signed bytes kept for rebroadcast. Best effort: the outcome they
 * describe is already recorded elsewhere.
 *
 * @param store - Recovery storage holding the wire record
 * @param network - Network the bytes were built for
 * @param signature - Their locally derived signature
 */
export async function discardWire(
  store: PendingSettlementStore,
  network: string,
  signature: string,
): Promise<void> {
  try {
    await store.delete(`batch:transaction:${network}:${signature}:wire`);
  } catch {
    /* keep recorded outcome */
  }
}

/**
 * Whether `network`'s current slot is past `openSlot + OPEN_SLOT_WINDOW`, when
 * a channel PDA can have been deallocated (and can no longer be opened).
 * `slotCache` avoids repeated `getSlot` calls across a batch.
 *
 * @param signer - Facilitator signer with `getSlot`
 * @param network - CAIP-2 network
 * @param openSlot - Channel's `openSlot` from `channelConfig`
 * @param slotCache - Per-request slot cache shared across a batch
 * @param slotCache.value - Cached cluster slot, populated lazily on the first absent channel
 * @returns `true` only when `currentSlot > openSlot + OPEN_SLOT_WINDOW`
 */
export async function channelPastCloseGate(
  signer: Pick<BatchFacilitatorSigner, "getSlot">,
  network: string,
  openSlot: number,
  slotCache: { value?: bigint } = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(openSlot) || openSlot <= 0) return false;
  if (slotCache.value === undefined) {
    try {
      const current = await signer.getSlot(network, SLOT_COMMITMENT);
      if (typeof current !== "bigint") return false;
      slotCache.value = current;
    } catch {
      return false;
    }
  }
  return slotCache.value > BigInt(openSlot) + OPEN_SLOT_WINDOW;
}

/**
 * Read a claim or distribute batch, detecting any channel absent past
 * `open_slot + OPEN_SLOT_WINDOW` and returning a closed-channel resync failure
 * with live peer snapshots validated against the request's terms.
 *
 * @param args - Batch inputs and channel read/validation callbacks
 * @param args.network - CAIP-2 network
 * @param args.prepared - Prepared claim or distribute entries in request order
 * @param args.configOf - Extracts each entry's channel config
 * @param args.requirements - Request payment requirements
 * @param args.fetchChannelOrClosed - Reads one channel or flags it closed past the close gate
 * @param args.assertClaimChannel - Validates live channels against the request terms
 * @returns All decoded live channels, or a closed-channel resync response
 */
export async function readBatchOrClosed<T extends { channelId: string; terms: BatchTerms }>(args: {
  network: Network;
  prepared: readonly T[];
  configOf: (item: T) => BatchChannelConfig;
  requirements: PaymentRequirements;
  fetchChannelOrClosed: (
    network: string,
    channelId: string,
    openSlot: number,
    slotCache: { value?: bigint },
  ) => Promise<{ channel: Channel; closed: false } | { channel: undefined; closed: true }>;
  assertClaimChannel: (
    channel: Channel,
    config: BatchChannelConfig,
    terms: BatchTerms,
    requirements: PaymentRequirements,
    allowedStatuses: readonly ChannelStatus[],
  ) => void;
}): Promise<{ channels: Channel[] } | { response: SettleResponse }> {
  const channels: (Channel | undefined)[] = [];
  const slotCache: { value?: bigint } = {};
  let hasClosed = false;
  for (const item of args.prepared) {
    const observed = await args.fetchChannelOrClosed(
      args.network,
      item.channelId,
      args.configOf(item).openSlot,
      slotCache,
    );
    if (observed.closed) hasClosed = true;
    channels.push(observed.channel);
  }
  if (hasClosed) {
    for (let index = 0; index < args.prepared.length; index += 1) {
      const live = channels[index];
      if (!live) continue;
      const item = args.prepared[index]!;
      args.assertClaimChannel(
        live,
        args.configOf(item),
        item.terms,
        args.requirements,
        ALL_CHANNEL_STATUSES,
      );
    }
    return { response: closedFailure(args.network, args.prepared, channels) };
  }
  return { channels: channels as Channel[] };
}

/**
 * Forward a facilitator signer and record the slot from each confirmation so
 * subsequent account reads use it as `minContextSlot` without a second RPC.
 *
 * @param signer - Facilitator signer supplied to the scheme
 * @param rememberSlot - Records the highest confirmed slot seen on a network
 * @returns The same signer wrapped to record confirmation slots
 */
export function withConfirmationSlot(
  signer: BatchFacilitatorSigner,
  rememberSlot: (network: string, slot: bigint) => void,
): BatchFacilitatorSigner {
  return new Proxy(signer, {
    get: (target, property) => {
      if (property === "confirmTransaction") {
        return (
          signature: string,
          network: string,
          options?: { searchTransactionHistory?: boolean },
        ) => {
          const confirm = target.confirmTransaction.bind(target);
          const confirmation =
            options === undefined
              ? confirm(signature, network)
              : confirm(signature, network, options);
          return confirmation.then(status => {
            if (status?.slot !== undefined) rememberSlot(network, BigInt(status.slot));
            return status;
          });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A confirmed transaction whose pre and post token balances are visible. */
export type ConfirmedEvidence = FacilitatorConfirmedTransaction & {
  meta: {
    preTokenBalances: readonly FacilitatorTokenBalance[];
    postTokenBalances: readonly FacilitatorTokenBalance[];
  };
};

export function hasTokenBalances(
  evidence: FacilitatorConfirmedTransaction | null | undefined,
): evidence is ConfirmedEvidence {
  return Boolean(evidence?.meta?.preTokenBalances && evidence.meta.postTokenBalances);
}

/**
 * The increase of an owner's token balance of one mint across a confirmed transaction.
 *
 * @param evidence - Confirmed transaction with its token balances
 * @param owner - Owner of the token account
 * @param mint - Token mint
 * @param tokenProgram - Token program that owns the mint
 * @returns The balance increase
 */
export async function ownerBalanceChange(
  evidence: ConfirmedEvidence,
  owner: string,
  mint: string,
  tokenProgram: string,
): Promise<bigint> {
  const [account] = await findAssociatedTokenPda({
    mint: address(mint),
    owner: address(owner),
    tokenProgram: address(tokenProgram),
  });
  const index = evidence.transaction.message.accountKeys
    .map(item => (typeof item === "string" ? item : item.pubkey))
    .indexOf(account);
  if (index < 0) throw new Error("token account is absent from the transaction");
  const balanceAt = (balances: readonly FacilitatorTokenBalance[]): bigint => {
    const entry = balances.find(item => item.accountIndex === index);
    if (!entry) return 0n;
    if (entry.mint !== mint || entry.owner !== owner) throw new Error("token balance mismatch");
    return parseU64(entry.uiTokenAmount.amount, "token balance");
  };
  const change =
    balanceAt(evidence.meta.postTokenBalances) - balanceAt(evidence.meta.preTokenBalances);
  if (change < 0n) throw new Error("negative balance change");
  return change;
}
