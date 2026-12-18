/** Sweep channel earnings to the receiver in one redemption, then read the paid amount back. */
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
  type BatchRecovery,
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
  recovery: BatchRecovery;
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
    reservation: string,
  ): Promise<DurableBroadcastResult>;
}

/**
 * Sweep current earnings in one redemption.
 * Reuse a broadcast stored under `key`, or build, record, and broadcast a new one.
 *
 * @param deps - Scheme internals the pass borrows
 * @param _payment - Payment payload the request arrived with
 * @param payload - The channels to distribute
 * @param requirements - Payment requirements the sweep settles against
 * @param key - Deterministic key for this sweep queue
 * @returns The settle response for this sweep
 */
export async function distributeCurrent(
  deps: DistributionDependencies,
  _payment: PaymentPayload,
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
  const previous = await deps.recovery.retryPayout(key, requirements, async (response, rawSlot) => {
    const slot = parseStoredSlot(rawSlot);
    if (slot !== undefined) deps.rememberSlot(requirements.network, slot);
    const channels = await Promise.all(
      prepared.map(item => deps.readChannel(requirements.network, item.channelId)),
    ).catch(() => undefined);
    return channels
      ? refreshDistributionReplay(response, prepared, channels, slot !== undefined)
      : response;
  });
  if (previous) return previous;
  const pending = await deps.recovery.recover(key, requirements.network, "", async record => {
    const recovered = await deps.reconcileBroadcast(key, record, requirements.network, "");
    if (!recovered.ok) return recovered.response;
    return finishDistribution(deps, key, recovered.signature, prepared, requirements, undefined);
  });
  if (pending) return pending;
  const instructions: ServerInstruction[] = [];
  const swept: PreparedDistribution[] = [];
  const batch = await readBatchOrClosed({
    assertClaimChannel: deps.assertClaimChannel,
    configOf: item => item.channelConfig,
    fetchChannelOrClosed: deps.fetchChannelOrClosed,
    network: requirements.network,
    prepared,
    requirements,
  });
  if ("response" in batch) return batch.response;
  const { channels } = batch;
  for (let index = 0; index < prepared.length; index += 1) {
    const item = prepared[index]!;
    const channel = channels[index];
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
  // Keep a stable pending key across later claims, but let new earnings start a new pass.
  const reservation = `${key}:pass:${prepared
    .map((item, i) => `${item.channelId}:${channels[i]!.settlement.settled}`)
    .sort()
    .join(",")}`;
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
      value: await deps.submitRedemption(
        feePayer,
        requirements.network,
        instructions,
        key,
        "",
        reservation,
      ),
    }),
  });
  if (!submitted.ok) return submitted.response;
  return finishDistribution(deps, key, submitted.signature, prepared, requirements, channels);
}

/**
 * Store the paid amount and channel states from a confirmed sweep, then complete the broadcast.
 * Ambiguous attribution releases the queue with a reason. Anything else unanswered stays pending.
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
    const evidence = await deps.confirmedEvidence(signature, requirements.network);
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
    for (const item of prepared) {
      const [escrow] = await findAssociatedTokenPda({
        mint: address(requirements.asset),
        owner: address(item.channelId),
        tokenProgram: address(item.terms.tokenProgram),
      });
      const escrowIndex = keys.indexOf(escrow);
      if (escrowIndex < 0) continue; // Already paid channel omitted from this sweep.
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
    const response: SettleResponse = {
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
    return deps.recovery.deliver(key, requirements, response, {
      recovered: channelsBefore === undefined,
      slot: String(evidence.slot),
    });
  } catch (error) {
    if (error instanceof PayoutAttributionAmbiguousError) {
      // The sweep already landed. Release the queue so later sweeps are not stuck.
      // Skip the recording callback because the paid amount cannot be attributed.
      const response: SettleResponse = {
        errorMessage: error.message,
        errorReason: BatchError.PAYOUT_ATTRIBUTION_AMBIGUOUS,
        network: requirements.network,
        payer: "",
        success: false,
        transaction: signature,
      };
      if (!channelsBefore)
        await deps.recovery.forget(key, signature, requirements.network).catch(() => undefined);
      return response;
    }
    return channelsBefore
      ? deps.recovery.record(key, { signature }, requirements.network, "", error)
      : settlementPending(requirements.network, "", signature, String(error));
  }
}
