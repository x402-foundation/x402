/**
 * The distribution pass of batch settlement: sweeping a set of channels'
 * earnings to the receiver in one redemption transaction, and finishing it
 * once confirmed (reading the paid amount back from the transaction).
 */
import { address } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";

import { MEMO_PROGRAM_ADDRESS } from "../../constants";
import type { Channel } from "../../payment-channels/generated/accounts/channel";
import { ChannelStatus, type ServerInstruction } from "../../payment-channels/onchain";
import {
  reportStorageError,
  writeThenBroadcast,
  type PaymentChannelStorage,
} from "../../payment-channels/storage";
import {
  PayoutAttributionAmbiguousError,
  ownerBalanceChange,
  readBatchOrClosed,
  type BatchPendingSettlementStore,
  type ConfirmedEvidence,
} from "./recovery";
import {
  activityRecord,
  appliedFailure,
  distributionStates,
  parseStoredSlot,
  refreshDistributionReplay,
  settlementPending,
} from "./responses";
import { treasuryOwnerOf, type BatchSvmFacilitatorConfig } from "./bindingSource";
import type { BatchTerms, DurableBroadcastResult, PreparedDistribution } from "./types";
import { BatchError } from "../errors";
import { CLIENT_VOUCHER_EXPIRES_AT } from "../constants";
import type { BatchChannelConfig, BatchSettlePayload } from "../types";

/** Scheme internals the distribution pass borrows, so it can live outside the scheme file. */
export interface DistributionDependencies {
  config: BatchSvmFacilitatorConfig;
  channelStorage: PaymentChannelStorage;
  pendingStore: BatchPendingSettlementStore;
  resolveTerms(
    config: BatchChannelConfig,
    requirements: PaymentRequirements,
    binding: "requirements" | "payload",
  ): Promise<BatchTerms>;
  deriveChannelId(config: BatchChannelConfig, feePayer: string): Promise<string>;
  readChannel(network: string, channelId: string): Promise<Channel | undefined>;
  fetchChannelOrClosed(
    network: string,
    channelId: string,
    openSlot: number,
    slotCache: { value?: bigint },
  ): Promise<{ channel: Channel; closed: false } | { channel: undefined; closed: true }>;
  assertClaimChannel(
    channel: Channel,
    config: BatchChannelConfig,
    terms: BatchTerms,
    requirements: PaymentRequirements,
    allowedStatuses: readonly ChannelStatus[],
  ): void;
  distributeInstruction(
    channelId: string,
    channel: Channel,
    terms: BatchTerms,
    requirements: PaymentRequirements,
  ): Promise<ServerInstruction>;
  rememberSlot(network: string, slot: bigint): void;
  /** Wait for the transaction's token balances and remember its slot. */
  confirmedEvidence(signature: string, network: Network): Promise<ConfirmedEvidence>;
  reconcileBroadcast(
    key: string,
    signature: string,
    network: Network,
    payer: string,
  ): Promise<DurableBroadcastResult>;
  submitRedemption(
    feePayer: string,
    network: Network,
    instructions: readonly ServerInstruction[],
    key: string,
    payer: string,
  ): Promise<DurableBroadcastResult>;
  completeBroadcast(key: string, signature: string, network: string): Promise<void>;
  completedBroadcastKey(key: string): string;
}

/**
 * Sweep the current earnings of a set of channels in one redemption: reconcile
 * a broadcast already recorded under `key`, or build, record and broadcast a
 * new one.
 *
 * @param deps - Scheme internals the pass borrows
 * @param payment - Payment payload the request arrived with
 * @param payload - The channels to distribute
 * @param requirements - Payment requirements the sweep settles against
 * @param key - Deterministic key for this sweep queue
 * @returns The settle response for this sweep
 */
export async function distributeCurrent(
  deps: DistributionDependencies,
  payment: PaymentPayload,
  payload: BatchSettlePayload,
  requirements: PaymentRequirements,
  key: string,
): Promise<SettleResponse> {
  const prepared: PreparedDistribution[] = [];
  for (const entry of payload.channels) {
    const terms = await deps.resolveTerms(entry.channelConfig, requirements, "payload");
    const channelId = await deps.deriveChannelId(entry.channelConfig, terms.feePayer);
    if (channelId !== entry.channelId) throw new Error(BatchError.CHANNEL_ID_MISMATCH);
    prepared.push({
      channelConfig: entry.channelConfig,
      channelId,
      feePayer: terms.feePayer,
      terms,
    });
  }
  const feePayer = prepared[0]!.feePayer;
  if (prepared.some(item => item.feePayer !== feePayer))
    throw new Error(BatchError.FEE_PAYER_MISMATCH);
  const pending = await deps.pendingStore.get(key);
  if (pending) {
    const recovered = await deps.reconcileBroadcast(key, pending, requirements.network, "");
    if (!recovered.ok) return recovered.response;
    return finishDistribution(deps, key, recovered.signature, prepared, requirements, undefined);
  }
  const previous = await deps.pendingStore.get(`${key}:result`);
  const previousSlot = parseStoredSlot(await deps.pendingStore.get(`${key}:slot`));
  if (previousSlot !== undefined) deps.rememberSlot(requirements.network, previousSlot);
  const instructions: ServerInstruction[] = [];
  const swept: PreparedDistribution[] = [];
  const channels: (Channel | undefined)[] = [];
  if (previous) {
    for (const item of prepared) {
      channels.push(await deps.readChannel(requirements.network, item.channelId));
    }
  } else {
    const batch = await readBatchOrClosed({
      assertClaimChannel: deps.assertClaimChannel,
      configOf: item => item.channelConfig,
      fetchChannelOrClosed: deps.fetchChannelOrClosed,
      network: requirements.network,
      prepared,
      requirements,
    });
    if ("response" in batch) return batch.response;
    channels.push(...batch.channels);
  }
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index]!;
    const channel = channels[index];
    if (!channel && previous) continue; // The preceding payout may have closed it.
    if (!channel) throw new Error(BatchError.CHANNEL_STATE);
    deps.assertClaimChannel(channel, item.channelConfig, item.terms, requirements, [
      ChannelStatus.Open,
      ChannelStatus.Sealed,
      ChannelStatus.Distributed,
    ]);
    if (
      channel.status === ChannelStatus.Distributed ||
      (channel.status === ChannelStatus.Open &&
        channel.settlement.payoutWatermark === channel.settlement.settled)
    )
      continue;
    swept.push(item);
    instructions.push(
      await deps.distributeInstruction(item.channelId, channel, item.terms, requirements),
    );
  }
  if (instructions.length === 0) {
    if (previous) {
      const refreshed = refreshDistributionReplay(
        JSON.parse(previous) as SettleResponse,
        prepared,
        channels,
        previousSlot !== undefined,
      );
      const encoded = JSON.stringify(refreshed);
      if (encoded !== previous) await deps.pendingStore.set(`${key}:result`, encoded);
      return refreshed;
    }
    // State alone cannot identify a previous payment or its amount.
    return appliedFailure(requirements, "nothing to distribute onchain", prepared, channels);
  }
  // Different sweeps can share a recent blockhash. Give each new signed
  // transaction its own identity; recovery always reuses these exact bytes.
  instructions.push({
    programAddress: address(MEMO_PROGRAM_ADDRESS),
    accounts: [],
    data: new TextEncoder().encode(`x402:batch:${crypto.randomUUID()}`),
  });
  await deps.pendingStore.delete(deps.completedBroadcastKey(key));
  const submitted = await writeThenBroadcast({
    kind: "activity",
    onStorageError: (error, network, channelId) =>
      reportStorageError(deps.config.onStorageError, error, network, channelId),
    records: swept.map(item =>
      activityRecord({
        channelId: item.channelId,
        expiresAt: CLIENT_VOUCHER_EXPIRES_AT,
        network: requirements.network,
        payTo: requirements.payTo,
        tokenProgram: item.terms.tokenProgram,
      }),
    ),
    storage: deps.channelStorage,
    broadcast: async () => ({
      disposition: "keep" as const,
      value: await deps.submitRedemption(feePayer, requirements.network, instructions, key, ""),
    }),
  });
  if (!submitted.ok) return submitted.response;
  return finishDistribution(deps, key, submitted.signature, prepared, requirements, channels);
}

/**
 * Read a confirmed distribution's paid amount and channel states back from the
 * transaction, record the result, and complete the broadcast. Ambiguous payout
 * attribution releases the queue with an explicit reason; anything else
 * unanswered stays pending.
 *
 * @param deps - Scheme internals the pass borrows
 * @param key - Deterministic key for this sweep queue
 * @param signature - Confirmed transaction signature
 * @param prepared - The channels the sweep covered
 * @param requirements - Payment requirements the sweep settled against
 * @param channelsBefore - Channels read before the sweep, when this run built it
 * @returns The settle response for this sweep
 */
export async function finishDistribution(
  deps: DistributionDependencies,
  key: string,
  signature: string,
  prepared: PreparedDistribution[],
  requirements: PaymentRequirements,
  channelsBefore: readonly (Channel | undefined)[] | undefined,
): Promise<SettleResponse> {
  try {
    // A cached result contains the actual transfer, including on its first
    // successful recovery. Replaying an HTTP response does not change it.
    const cached = await deps.pendingStore.get(
      `batch:transaction:${requirements.network}:${signature}:result`,
    );
    let response = cached ? (JSON.parse(cached) as SettleResponse) : undefined;
    if (!response) {
      const evidence = await deps.confirmedEvidence(signature, requirements.network);
      await deps.pendingStore.set(`${key}:slot`, String(evidence.slot));
      const keys = evidence.transaction.message.accountKeys.map(item =>
        typeof item === "string" ? item : item.pubkey,
      );
      const amount = await ownerBalanceChange(
        evidence,
        requirements.payTo,
        requirements.asset,
        prepared[0]!.terms.tokenProgram,
      );
      // A sealed payout can also refund the payer or sweep treasury funds.
      // Balance evidence cannot separate those legs when beneficiaries alias.
      const swept: PreparedDistribution[] = [];
      for (const item of prepared) {
        const [escrow] = await findAssociatedTokenPda({
          mint: address(requirements.asset),
          owner: address(item.channelId),
          tokenProgram: address(item.terms.tokenProgram),
        });
        const escrowIndex = keys.indexOf(escrow);
        if (escrowIndex < 0) continue; // Already paid channel omitted from this sweep.
        swept.push(item);
        const closed = !evidence.meta.postTokenBalances.some(
          balance => balance.accountIndex === escrowIndex,
        );
        if (
          closed &&
          (item.channelConfig.payer === requirements.payTo ||
            treasuryOwnerOf(deps.config, requirements.network) === requirements.payTo)
        ) {
          throw new PayoutAttributionAmbiguousError();
        }
      }
      const channelStates = await distributionStates(prepared, channelsBefore, channelId =>
        deps.readChannel(requirements.network, channelId),
      );
      response = {
        success: true,
        network: requirements.network,
        payer: "",
        transaction: signature,
        amount: amount.toString(),
        extra: {
          channels: prepared.map(item => item.channelId),
          ...(channelStates ? { channelStates } : {}),
        },
      };
      await deps.pendingStore.set(
        `batch:transaction:${requirements.network}:${signature}:result`,
        JSON.stringify(response),
      );
    } else if (response.success && !response.extra?.channelStates) {
      const cachedSlot = parseStoredSlot(await deps.pendingStore.get(`${key}:slot`));
      if (cachedSlot !== undefined) deps.rememberSlot(requirements.network, cachedSlot);
      const channelStates = await distributionStates(
        prepared,
        undefined,
        channelId => deps.readChannel(requirements.network, channelId),
        cachedSlot !== undefined,
      );
      if (channelStates) {
        response = { ...response, extra: { ...response.extra, channelStates } };
        await deps.pendingStore.set(
          `batch:transaction:${requirements.network}:${signature}:result`,
          JSON.stringify(response),
        );
      }
    }
    await deps.config.onDistributionConfirmed?.(response, requirements);
    await deps.pendingStore.set(`${key}:result`, JSON.stringify(response));
    await deps.completeBroadcast(key, signature, requirements.network);
    return response;
  } catch (error) {
    if (error instanceof PayoutAttributionAmbiguousError) {
      // The sweep landed, so holding the queue pending would only block
      // every later sweep of these channels. Release it and answer with an
      // explicit reason an operator can reconcile by signature; the
      // recording callback is skipped because no amount can be attributed.
      const response: SettleResponse = {
        errorMessage: error.message,
        errorReason: BatchError.PAYOUT_ATTRIBUTION_AMBIGUOUS,
        network: requirements.network,
        payer: "",
        success: false,
        transaction: signature,
      };
      await deps.pendingStore.set(`${key}:result`, JSON.stringify(response));
      await deps.completeBroadcast(key, signature, requirements.network);
      return response;
    }
    return settlementPending(requirements.network, "", signature, String(error));
  }
}
