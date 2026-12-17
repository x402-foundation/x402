import type { PaymentRequirements } from "@x402/core/types";
import type { BatchSettlementPaymentResponseExtra, BatchSettlementVoucherManager } from "./types";
import type { Channel, ChannelStorage } from "./storage/channel";
import { maxTotalClaimed } from "./server/utils";

const MIN_PENDING_TTL_MS = 5_000;
const MAX_PENDING_TTL_MS = 10 * 60 * 1000;
const REQUEST_CONTEXT_GRACE_MS = 10_000;
const MAX_REQUEST_CONTEXT_BASE_MS = 24 * 60 * 60 * 1000;

/** Who owns the authoritative offchain voucher store for a request or network. */
export type VoucherStoreMode = "self" | "facilitator";

export type CommitVoucherChargeInput<T extends Channel = Channel> = {
  increment: bigint;
  signedCap: bigint;
  /**
   * When set, the stored (or recovered) `chargedCumulativeAmount` must equal this value before the
   * charge applies. Pins the commit to the watermark `/verify` admitted.
   */
  expectedCharged?: bigint;
  voucher: { maxClaimableAmount: string; signature: string };
  snapshot?: T | ((current: T | undefined) => T | undefined);
  recoverFromSnapshot?: boolean;
  now?: number;
  localVerify?: boolean;
  /** Applied after charge fields. Use to set facilitator extras (network, chargeCount). */
  map?: (updated: T) => T;
};

export type CommitVoucherChargeResult<T extends Channel = Channel> =
  | { status: "missing" }
  | { status: "cap_exceeded"; charged: string }
  | { status: "balance_exceeded"; charged: string }
  | { status: "watermark_mismatch"; charged: string }
  | { status: "committed"; previous: Channel; current: T }
  | { status: "conflict" };

/** Guards and target watermark for {@link revertVoucherCharge}. */
export type RevertVoucherChargeInput<T extends Channel = Channel> = {
  /** Committed cumulative amount (`voucher.maxClaimableAmount`) that must still be the tail. */
  expectedCommitted: bigint;
  /** Pre-charge watermark (`expectedCommitted - decrement`) to restore. */
  preChargeWatermark: bigint;
  /** Voucher signature that must still match `stored.signature`. */
  signature: string;
  now?: number;
  /** Applied after reverting charge fields (e.g. decrementing facilitator `chargeCount`). */
  map?: (updated: T) => T;
};

/** CAS outcome of {@link revertVoucherCharge}; only `reverted` mutated storage. */
export type RevertVoucherChargeResult<T extends Channel = Channel> =
  | { status: "reverted"; previous: Channel; current: T }
  | { status: "missing" }
  | {
      status: "not_revertible";
      reason: "watermark_mismatch" | "signature_mismatch" | "already_claimed";
      current: T;
    }
  | { status: "conflict" };

/**
 * Returns whether this request uses a facilitator voucher store.
 *
 * @param requirements - Payment requirements (or any object with `extra`).
 * @param requirements.extra - Optional extra record that may contain `voucherManager`.
 * @returns True when `extra.voucherManager === "facilitator"` (omitted means `"server"`).
 */
export function isFacilitatorManaged(requirements: {
  extra?: Record<string, unknown> | undefined;
}): boolean {
  return requirements.extra?.voucherManager === "facilitator";
}

/**
 * Reads the voucher-management modes a facilitator advertises on `/supported`.
 *
 * `extra.voucherManager` is an array on `/supported`; omitting it means `["server"]`.
 * A malformed (non-array) value advertises nothing.
 *
 * @param extra - The `/supported` kind `extra` record.
 * @returns The advertised modes, restricted to known values.
 */
export function advertisedVoucherManagers(
  extra: Record<string, unknown> | undefined,
): BatchSettlementVoucherManager[] {
  const advertised = extra?.voucherManager;
  if (advertised === undefined) {
    return ["server"];
  }
  if (!Array.isArray(advertised)) {
    return [];
  }
  return advertised.filter(
    (value): value is BatchSettlementVoucherManager =>
      value === "server" || value === "facilitator",
  );
}

/**
 * Resolves {@link VoucherStoreMode} from payment requirements.
 *
 * @param requirements - Current request payment requirements.
 * @returns `"facilitator"` when `extra.voucherManager === "facilitator"`, otherwise `"self"`.
 */
export function voucherStoreMode(requirements: PaymentRequirements): VoucherStoreMode {
  return isFacilitatorManaged(requirements) ? "facilitator" : "self";
}

/**
 * Computes the bounded admission-lock TTL.
 *
 * @param maxTimeoutSeconds - Resource timeout from payment requirements.
 * @returns TTL in milliseconds, clamped to 5s–600s.
 */
export function pendingTtlMs(maxTimeoutSeconds: number | undefined): number {
  const requestedMs = Math.max(0, maxTimeoutSeconds ?? 0) * 1000;
  return Math.min(MAX_PENDING_TTL_MS, Math.max(MIN_PENDING_TTL_MS, requestedMs));
}

/**
 * Computes the request-context TTL. Keeps per-request state (including the `pendingId`)
 * available for the payment's `maxTimeoutSeconds` window plus grace, so a late cancel can still release it.
 *
 * @param maxTimeoutSeconds - Resource timeout from payment requirements.
 * @returns Request-context TTL in milliseconds.
 */
export function requestContextTtlMs(maxTimeoutSeconds: number | undefined): number {
  const requestedMs = Math.min(
    MAX_REQUEST_CONTEXT_BASE_MS,
    Math.max(0, maxTimeoutSeconds ?? 0) * 1000,
  );
  return Math.max(MIN_PENDING_TTL_MS, requestedMs) + REQUEST_CONTEXT_GRACE_MS;
}

/**
 * Derives a reasonable onchain state freshness window from the channel withdraw delay.
 *
 * @param withdrawDelaySeconds - Onchain withdraw delay for the channel, in seconds.
 * @returns TTL in milliseconds, clamped between 30 seconds and 5 minutes.
 */
export function defaultOnchainStateTtlMs(withdrawDelaySeconds: number): number {
  const withdrawDelayMs = Math.max(0, withdrawDelaySeconds) * 1000;
  return Math.min(5 * 60 * 1000, Math.max(30 * 1000, Math.floor(withdrawDelayMs / 3)));
}

/**
 * Converts stored channel state into the public response snapshot shape.
 *
 * @param channel - Stored channel state.
 * @param chargedCumulativeAmount - Optional current charged cumulative amount.
 * @returns Response-ready channel snapshot.
 */
export function channelStateExtra(
  channel: Pick<
    Channel,
    "channelId" | "balance" | "totalClaimed" | "withdrawRequestedAt" | "refundNonce"
  >,
  chargedCumulativeAmount?: string,
): NonNullable<BatchSettlementPaymentResponseExtra["channelState"]> {
  return {
    channelId: channel.channelId as `0x${string}`,
    balance: channel.balance,
    totalClaimed: channel.totalClaimed,
    withdrawRequestedAt: channel.withdrawRequestedAt,
    refundNonce: String(channel.refundNonce),
    ...(chargedCumulativeAmount !== undefined ? { chargedCumulativeAmount } : {}),
  };
}

/**
 * Builds payment-response `extra` with a stable key order.
 *
 * Self-managed paid responses are `channelState`, then `chargedAmount`.
 * Facilitator-managed adds `chargeCount` after that. Refunds omit `chargedAmount`.
 *
 * @param extra - Channel snapshot and optional charge fields.
 * @param extra.channelState - On-chain channel snapshot included in the response.
 * @param extra.chargedAmount - Amount charged for this payment; omitted for refunds.
 * @param extra.chargeCount - Facilitator-managed charge index when applicable.
 * @returns Extra object with keys in declaration order.
 */
export function paymentResponseExtra(extra: {
  channelState: NonNullable<BatchSettlementPaymentResponseExtra["channelState"]>;
  chargedAmount?: string;
  chargeCount?: number;
}): BatchSettlementPaymentResponseExtra {
  return {
    channelState: extra.channelState,
    ...(extra.chargedAmount !== undefined ? { chargedAmount: extra.chargedAmount } : {}),
    ...(extra.chargeCount !== undefined ? { chargeCount: extra.chargeCount } : {}),
  };
}

/**
 * Whether a refund or an onchain resync landed after the snapshot was read.
 *
 * @param snapshot - Escrow snapshot captured at verify.
 * @param stored - Channel record currently in storage.
 * @returns True when the stored refund nonce or onchain sync time is ahead of the snapshot.
 */
function snapshotStale(snapshot: Channel, stored: Channel): boolean {
  return (
    snapshot.refundNonce < stored.refundNonce ||
    (!!snapshot.onchainSyncedAt && (stored.onchainSyncedAt ?? 0) > snapshot.onchainSyncedAt)
  );
}

/**
 * Atomically increments `chargedCumulativeAmount` under the storage CAS.
 *
 * Any storage outcome other than `{ status: "updated" }` with a committed callback result
 * (including `{ status: "conflict" }` from a contended compare-and-write) maps to
 * `{ status: "conflict" }`.
 *
 * @param storage - Durable channel store.
 * @param channelId - Channel to update.
 * @param input - Charge increment, signed cap, voucher, and optional snapshot/map.
 * @returns CAS outcome.
 */
export async function commitVoucherCharge<T extends Channel = Channel>(
  storage: ChannelStorage<T>,
  channelId: string,
  input: CommitVoucherChargeInput<T>,
): Promise<CommitVoucherChargeResult<T>> {
  const now = input.now ?? Date.now();
  let outcome: CommitVoucherChargeResult<T> | undefined;

  const updateResult = await storage.updateChannel(channelId, current => {
    const recover = input.recoverFromSnapshot !== false;
    const resolvedSnapshot =
      typeof input.snapshot === "function" ? input.snapshot(current) : input.snapshot;
    const base = (current ?? (recover ? resolvedSnapshot : undefined)) as T | undefined;
    if (!base) {
      outcome = { status: "missing" };
      return current;
    }

    const charged = BigInt(base.chargedCumulativeAmount);
    if (input.expectedCharged !== undefined && charged !== input.expectedCharged) {
      outcome = { status: "watermark_mismatch", charged: charged.toString() };
      return current;
    }

    const newCharged = charged + input.increment;
    if (newCharged > input.signedCap) {
      outcome = { status: "cap_exceeded", charged: newCharged.toString() };
      return current;
    }

    const mirror =
      !input.localVerify && resolvedSnapshot && !snapshotStale(resolvedSnapshot, base)
        ? resolvedSnapshot
        : undefined;
    const balance = mirror ? mirror.balance : base.balance;
    if (newCharged > BigInt(balance)) {
      outcome = { status: "balance_exceeded", charged: newCharged.toString() };
      return current;
    }

    let updatedChannel = {
      ...base,
      ...(mirror
        ? {
            balance: mirror.balance,
            totalClaimed: maxTotalClaimed(base.totalClaimed, mirror.totalClaimed),
            withdrawRequestedAt: mirror.withdrawRequestedAt,
            refundNonce: mirror.refundNonce,
            onchainSyncedAt:
              mirror.onchainSyncedAt !== undefined
                ? Math.max(base.onchainSyncedAt ?? 0, mirror.onchainSyncedAt)
                : now,
          }
        : {}),
      chargedCumulativeAmount: newCharged.toString(),
      signedMaxClaimable: input.voucher.maxClaimableAmount,
      signature: input.voucher.signature,
      lastRequestTimestamp: now,
    } as T;
    if (input.map) {
      updatedChannel = input.map(updatedChannel);
    }
    outcome = { status: "committed", previous: base, current: updatedChannel };
    return updatedChannel;
  });

  if (
    outcome?.status === "missing" ||
    outcome?.status === "cap_exceeded" ||
    outcome?.status === "balance_exceeded" ||
    outcome?.status === "watermark_mismatch"
  ) {
    return outcome;
  }

  if (updateResult.status !== "updated" || outcome?.status !== "committed") {
    return { status: "conflict" };
  }

  return outcome;
}

/**
 * Atomically rolls back the tail voucher charge under the storage CAS.
 *
 * Tail-only and at-most-once: the stored watermark must still equal the committed
 * cumulative, the stored signature must still be this voucher's, and onchain claims must
 * not have passed the pre-charge watermark. Any guard failure leaves the row unchanged.
 *
 * @param storage - Durable channel store.
 * @param channelId - Channel to update.
 * @param input - Committed tail, pre-charge watermark, voucher signature, and optional map.
 * @returns CAS outcome.
 */
export async function revertVoucherCharge<T extends Channel = Channel>(
  storage: ChannelStorage<T>,
  channelId: string,
  input: RevertVoucherChargeInput<T>,
): Promise<RevertVoucherChargeResult<T>> {
  const now = input.now ?? Date.now();
  let outcome: RevertVoucherChargeResult<T> | undefined;

  const updateResult = await storage.updateChannel(channelId, current => {
    if (!current) {
      outcome = { status: "missing" };
      return current;
    }
    if (
      input.preChargeWatermark < 0n ||
      input.preChargeWatermark >= input.expectedCommitted ||
      BigInt(current.chargedCumulativeAmount) !== input.expectedCommitted
    ) {
      outcome = { status: "not_revertible", reason: "watermark_mismatch", current };
      return current;
    }
    if (current.signature !== input.signature) {
      outcome = { status: "not_revertible", reason: "signature_mismatch", current };
      return current;
    }
    if (BigInt(current.totalClaimed) > input.preChargeWatermark) {
      outcome = { status: "not_revertible", reason: "already_claimed", current };
      return current;
    }

    let updatedChannel = {
      ...current,
      chargedCumulativeAmount: input.preChargeWatermark.toString(),
      lastRequestTimestamp: now,
    } as T;
    if (input.map) {
      updatedChannel = input.map(updatedChannel);
    }
    outcome = { status: "reverted", previous: current, current: updatedChannel };
    return updatedChannel;
  });

  if (outcome?.status === "missing" || outcome?.status === "not_revertible") {
    return outcome;
  }

  if (updateResult.status !== "updated" || outcome?.status !== "reverted") {
    return { status: "conflict" };
  }

  return outcome;
}
