/**
 * Server-authored cooperative close of a `Closing` channel (`type: "seal"`).
 *
 * Once a payer calls `request_close`, program `settle` is unavailable and only
 * the channel `payee` (the facilitator) can apply a final voucher through
 * `settle_and_seal` during the grace period. Without this path a server that
 * was serving requests a minute ago has no way to collect vouchers above the
 * onchain watermark once the payer walks. The server proves it authored the
 * request with a `CloseAuthorization` signed by the receiver authorizer bound
 * to the channel by its open's binding memo, so a payer holding a stale
 * voucher cannot freeze the watermark low. A cooperative refund runs the same
 * close on an `Open` channel.
 */

import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";

import { verifyRequestCloseTransaction } from "../../payment-channels/close";
import { ErrUnsupportedTransactionVersion } from "../../exact/facilitator/errors";
import type { Channel } from "../../payment-channels/generated/accounts/channel";
import {
  buildSettleAndSealInstructions,
  ChannelStatus,
  channelStatusName,
  type ServerInstruction,
} from "../../payment-channels/onchain";
import { parseU64 } from "../../payment-channels/open";
import { encodeVoucherMessageBytes, verifyVoucherSignature } from "../../payment-channels/voucher";
import { verifyCloseAuthorization } from "../closeAuthorization";
import { CLIENT_VOUCHER_EXPIRES_AT } from "../constants";
import { BatchError } from "../errors";
import {
  isBatchVoucher,
  type BatchChannelConfig,
  type BatchRefundPayload,
  type BatchSealPayload,
  type BatchVoucher,
} from "../types";
import { requireReceiverAuthorizer, type ChannelBinding } from "./bindingSource";
import { PayoutAttributionAmbiguousError, type BatchRecovery } from "./recovery";
import {
  ALL_CHANNEL_STATUSES,
  closedFailure,
  completeStates,
  redemptionSnapshot,
  resyncFailure,
  sealResponse,
  settlementPending,
} from "./responses";
import type { BatchDelegatedSettleContext, BatchTerms, DurableBroadcastResult } from "./types";

/** Terms `seal` needs: everything {@link BatchTerms} carries except who signs vouchers. */
export type SealTerms = Omit<BatchTerms, "voucherSigner">;

/** A server-authored close: `seal` of a `Closing` channel or cooperative `refund` of an `Open` one. */
export type CloseIntent = "seal" | "refund";

/** Operator ceilings a sponsored `request_close` must respect. */
export interface RefundLimits {
  maxComputeUnits?: number | undefined;
  maxPriorityFeeMicroLamports?: number | undefined;
  /** Accepted `request_close` message versions; unset accepts `[0, 1]`. */
  transactionVersions?: readonly number[] | undefined;
}

/** A validated refund; `requestClose` is set only on the sponsored fallback path. */
export interface PreparedRefund {
  cumulative: bigint;
  channelId: string;
  terms: SealTerms;
  requestClose?: string | undefined;
}

/** What a confirmed seal or cooperative refund paid the receiver and returned to the payer. */
export interface CloseAttribution {
  paidToReceiver: bigint;
  refundedToPayer: bigint;
}

/** Scheme internals the seal path borrows, so it can live outside the scheme file. */
export interface SealDependencies {
  recovery: BatchRecovery;
  resolveTerms(
    config: BatchChannelConfig,
    requirements: PaymentRequirements,
    binding?: "requirements" | "payload",
  ): Promise<SealTerms>;
  /** One channel-row read, with history as the binding fallback. */
  readBinding(network: Network, channelId: string): Promise<ChannelBinding>;
  /** True when `bound` is this facilitator's delegated receiver authorizer. */
  isDelegatedAuthorizer(bound: string): boolean;
  /** Caller identity for this settle, or undefined when the caller is unauthenticated. */
  resolveDelegatedIdentity(ctx: BatchDelegatedSettleContext): Promise<string | undefined>;
  deriveChannelId(config: BatchChannelConfig, feePayer: string): Promise<string>;
  fetchChannel(network: string, channelId: string): Promise<Channel>;
  /**
   * Detect a channel absent past `open_slot + OPEN_SLOT_WINDOW` on `seal`
   * without polling. Omitted falls back to `fetchChannel`.
   */
  fetchChannelOrClosed?(
    network: string,
    channelId: string,
    openSlot: number,
  ): Promise<{ channel: Channel; closed: false } | { channel: undefined; closed: true }>;
  assertClaimChannel(
    channel: Channel,
    config: BatchChannelConfig,
    terms: SealTerms,
    requirements: PaymentRequirements,
    allowedStatuses: readonly ChannelStatus[],
  ): void;
  distributeInstruction(
    channelId: string,
    channel: Channel,
    terms: SealTerms,
    requirements: PaymentRequirements,
  ): Promise<ServerInstruction>;
  submitRedemption(
    feePayer: string,
    network: Network,
    instructions: readonly ServerInstruction[],
    key: string,
    payer: string,
    reservation: string,
  ): Promise<DurableBroadcastResult>;
  /** Await the confirmation of a close broadcast already recorded under `key`. */
  reconcileBroadcast(
    key: string,
    signature: string,
    network: Network,
    payer: string,
  ): Promise<DurableBroadcastResult>;
  /** Read what the confirmed close transaction paid the receiver and returned to the payer. */
  attributeClose(
    signature: string,
    requirements: PaymentRequirements,
    terms: SealTerms,
    payer: string,
  ): Promise<CloseAttribution>;
  nowSeconds(): number;
}

/**
 * Reject a `Closing` channel with the dedicated code, so a server can tell
 * "the payer started a forced close, retry with `seal`" from every other
 * channel-state mismatch (spec 4.5).
 *
 * @param channel - Decoded channel account
 * @param channelId - Channel PDA, for the message
 */
export function assertNotClosing(channel: Channel, channelId: string): void {
  if (channel.status === ChannelStatus.Closing) {
    throw new Error(
      `${BatchError.CHANNEL_CLOSING}: ${channelId} is closing; apply the final voucher with a seal payload`,
    );
  }
}

/**
 * Reject a refund on a channel past `Closing` (sealed or distributed) with the
 * close code: such a channel cannot be closed again (spec 4.5, 7).
 *
 * @param channel - Decoded channel account
 * @param channelId - Channel PDA, for the message
 */
export function assertRefundable(channel: Channel, channelId: string): void {
  if (channel.status !== ChannelStatus.Open && channel.status !== ChannelStatus.Closing) {
    throw new Error(
      `${BatchError.CLOSE_STATE}: a refund needs an Open or Closing channel; ${channelId} has status ${channel.status}`,
    );
  }
}

/**
 * Apply the server's latest voucher with `settle_and_seal` and pay out with a
 * sealed `distribute`, in one transaction: to a `Closing` channel before the
 * payer's grace period ends (`seal`), or to an `Open` one (`refund`).
 *
 * @param deps - Scheme internals
 * @param _payment - The settle request envelope
 * @param payload - The close to apply
 * @param requirements - The server's requirements for the channel
 * @param intent - Which close this is; decides the required channel status
 * @param context - Facilitator extensions (used by delegated caller identity)
 * @returns The settle response
 */
export async function settleSeal(
  deps: SealDependencies,
  _payment: PaymentPayload,
  payload: BatchSealPayload,
  requirements: PaymentRequirements,
  intent: CloseIntent,
  context?: FacilitatorContext,
): Promise<SettleResponse> {
  const network = requirements.network;
  const payer = payload.channelConfig.payer;
  const terms = await deps.resolveTerms(
    payload.channelConfig,
    requirements,
    intent === "seal" ? "payload" : "requirements",
  );
  const channelId = await deps.deriveChannelId(payload.channelConfig, terms.feePayer);
  if (channelId !== payload.channelId) throw new Error(BatchError.CHANNEL_ID_MISMATCH);
  const cumulative = await verifyCloseVoucher(payload.voucher, payload.channelConfig, channelId);

  await authenticateServer(
    deps,
    payload,
    requirements,
    terms,
    channelId,
    cumulative,
    intent,
    context,
  );

  // Namespace from spec Phase 5: ("close", channelId, maxClaimableAmount).
  const key = `batch:${intent}:${network}:${channelId}:${cumulative}`;
  const previous = await deps.recovery.retryPayout(key, requirements);
  if (previous) return previous;

  const requiredStatus = intent === "seal" ? ChannelStatus.Closing : ChannelStatus.Open;
  const run: CloseRun = {
    channelId,
    cumulative,
    intent,
    key,
    network,
    payer,
    requirements,
    terms,
  };
  // A close broadcast by an earlier attempt may have landed: the channel no
  // longer shows what it paid, so its amounts are read from the transaction.
  const pending = await deps.recovery.recover(key, network, payer, async record => {
    const recovered = await deps.reconcileBroadcast(key, record, network, payer);
    if (!recovered.ok) return recovered.response;
    return finishClose(deps, run, recovered.signature, true);
  });
  if (pending) return pending;

  let channel: Channel;
  if (intent === "seal" && deps.fetchChannelOrClosed) {
    const observed = await deps.fetchChannelOrClosed(
      network,
      channelId,
      payload.channelConfig.openSlot,
    );
    if (observed.closed) {
      return closedFailure(network, [{ channelId }], [undefined], payer);
    }
    channel = observed.channel;
  } else {
    channel = await deps.fetchChannel(network, channelId);
  }
  // A refund of a channel the payer already started closing is a plain
  // close_state error. It is not a resync: the channel is still Closing.
  if (intent === "refund" && channel.status === ChannelStatus.Closing) {
    deps.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
      ChannelStatus.Closing,
    ]);
    throw new Error(`${BatchError.CLOSE_STATE}: ${channelId} is already closing`);
  }
  if (channel.status !== requiredStatus) {
    // The channel must be this one before its state is revealed.
    deps.assertClaimChannel(
      channel,
      payload.channelConfig,
      terms,
      requirements,
      ALL_CHANNEL_STATUSES,
    );
    return resyncFailure(
      network,
      BatchError.CLOSE_STATE,
      `${intent} applies only to a ${channelStatusName(requiredStatus)} channel; observed status ${channelStatusName(channel.status)}`,
      completeStates([{ channelId }], [channel], redemptionSnapshot),
      payer,
    );
  }
  deps.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [requiredStatus]);
  const deadline = channel.closureStartedAt + BigInt(channel.gracePeriod);
  if (intent === "seal" && BigInt(deps.nowSeconds()) >= deadline) {
    throw new Error(
      `${BatchError.CLOSE_STATE}: grace period elapsed; the permissionless seal path applies`,
    );
  }
  const settled = channel.settlement.settled;
  if (cumulative < settled) {
    return resyncFailure(
      network,
      BatchError.CLOSE_STATE,
      `voucher ${cumulative} is below settled ${settled}`,
      completeStates([{ channelId }], [channel], redemptionSnapshot),
      payer,
    );
  }
  if (cumulative > channel.deposit) {
    throw new Error(
      `${BatchError.CLOSE_STATE}: voucher ${cumulative} must lie within settled ${settled} and deposit ${channel.deposit}`,
    );
  }
  // An equal voucher would fail the program's strict monotonicity check, so
  // the channel is sealed at its current watermark instead (spec 4.5).
  const instructions: ServerInstruction[] = [
    ...buildSettleAndSealInstructions({
      channelId,
      payeeSigner: terms.feePayerSigner,
      ...(cumulative > settled
        ? {
            voucher: {
              authorizedSigner: payload.channelConfig.payerAuthorizer,
              cumulativeAmount: cumulative,
              expiresAt: BigInt(CLIENT_VOUCHER_EXPIRES_AT),
              signatureBase58: payload.voucher.signature,
            },
          }
        : {}),
    }),
    await deps.distributeInstruction(channelId, channel, terms, requirements),
  ];
  const reservation = `batch:close:${network}:${channelId}:${cumulative}`;
  const submitted = await deps.submitRedemption(
    terms.feePayer,
    network,
    instructions,
    key,
    payer,
    reservation,
  );
  if (!submitted.ok) return submitted.response;

  return finishClose(deps, run, submitted.signature);
}

/** A close of one channel, as the steps after its broadcast need it. */
interface CloseRun {
  channelId: string;
  cumulative: bigint;
  intent: CloseIntent;
  key: string;
  network: Network;
  payer: string;
  requirements: PaymentRequirements;
  terms: SealTerms;
}

/**
 * Report a close that confirmed onchain. A sweep or top-up may have changed the
 * channel since it was read, so the payout, refund and closed deposit come from
 * the confirmed transaction, never from that read.
 *
 * @param deps - Scheme internals
 * @param run - The close being finished
 * @param signature - Confirmed close transaction signature
 * @param recovered - Whether this signature was already pending
 * @returns The settle response
 */
async function finishClose(
  deps: SealDependencies,
  run: CloseRun,
  signature: string,
  recovered = false,
): Promise<SettleResponse> {
  const { channelId, cumulative, intent, key, network, payer, requirements } = run;
  let attribution: CloseAttribution;
  try {
    attribution = await deps.attributeClose(signature, requirements, run.terms, payer);
  } catch (error) {
    // A payout that cannot be read yet stays pending under its key for a retry.
    if (!(error instanceof PayoutAttributionAmbiguousError)) {
      return recovered
        ? settlementPending(network, payer, signature, String(error))
        : deps.recovery.record(key, { signature }, network, payer, error);
    }
    // Nothing can attribute this close, so the record is not kept for a retry.
    if (recovered) await deps.recovery.forget(key, signature, network).catch(() => undefined);
    return {
      errorMessage: error.message,
      errorReason: BatchError.PAYOUT_ATTRIBUTION_AMBIGUOUS,
      network,
      payer,
      success: false,
      transaction: signature,
    };
  }

  const sealed = sealResponse({
    channelId,
    deposit: cumulative + attribution.refundedToPayer,
    finalSettled: cumulative,
    network,
    paidToReceiver: attribution.paidToReceiver,
    payer,
    transaction: signature,
  });
  const response =
    intent === "refund" ? { ...sealed, amount: attribution.refundedToPayer.toString() } : sealed;
  return deps.recovery.deliver(key, requirements, response, { recovered });
}

/**
 * Validate a refund and pick its path: a cooperative close when the
 * channel's receiver binding resolves, otherwise the payer-signed
 * `request_close`, returned as `requestClose` once verified.
 *
 * @param deps - Scheme internals
 * @param payload - The refund payload
 * @param requirements - The server's requirements for the channel
 * @param limits - Operator ceilings the `request_close` must respect
 * @param context - Facilitator extensions (used by delegated caller identity)
 * @returns Channel, terms, and the verified `request_close` for the fallback path
 */
export async function prepareRefund(
  deps: SealDependencies,
  payload: BatchRefundPayload,
  requirements: PaymentRequirements,
  limits: RefundLimits,
  context?: FacilitatorContext,
): Promise<PreparedRefund> {
  if ("amount" in payload) {
    // The program returns all unused escrow; a partial close is not a thing
    // this scheme can honor (spec 4.3).
    throw new Error(
      `${BatchError.CLOSE_AMOUNT_UNSUPPORTED}: refund returns the full unused escrow`,
    );
  }
  const terms = await deps.resolveTerms(payload.channelConfig, requirements);
  const channelId = await deps.deriveChannelId(payload.channelConfig, terms.feePayer);
  const voucher = payload.voucher;
  if (!isBatchVoucher(voucher)) {
    const serverMode = (payload.channelConfig.voucherSigner ?? "client") === "server";
    throw new Error(
      serverMode
        ? `${BatchError.VOUCHER_SIGNATURE}: refund missing operator voucher`
        : `${BatchError.VOUCHER_SIGNATURE}: refund missing voucher`,
    );
  }
  const cumulative = await verifyCloseVoucher(voucher, payload.channelConfig, channelId);
  // A previous close may have deallocated the account. Only fresh closes and
  // verification check the voucher against live balances.
  void context;
  const binding = await deps.readBinding(requirements.network, channelId);
  if (binding.receiverAuthorizer !== undefined) {
    requireReceiverAuthorizer(binding.receiverAuthorizer, terms.receiverAuthorizer, channelId);
    return { channelId, terms, cumulative };
  }
  if (payload.transaction === undefined) {
    throw new Error(
      `${BatchError.RECEIVER_BINDING_UNAVAILABLE}: resend the refund with a payer-signed request_close transaction`,
    );
  }
  try {
    await verifyRequestCloseTransaction(payload.transaction, {
      acceptedTransactionVersions: limits.transactionVersions,
      channelId,
      feePayer: terms.feePayer,
      maxComputeUnits: limits.maxComputeUnits,
      maxPriorityFeeMicroLamports: limits.maxPriorityFeeMicroLamports,
      memo: terms.memo,
      payer: payload.channelConfig.payer,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // A version outside the accepted set keeps its own reason (§1.5).
    if (detail.startsWith(ErrUnsupportedTransactionVersion)) throw new Error(detail);
    throw new Error(`${BatchError.REFUND_TRANSACTION}: ${detail}`);
  }
  return { channelId, requestClose: payload.transaction, terms, cumulative };
}

/**
 * Validate a refund voucher before a new close, after pending recovery has been ruled out.
 *
 * @param channel - The current channel account
 * @param cumulative - Maximum amount authorized by the payer
 */
export function assertRefundVoucher(channel: Channel, cumulative: bigint): void {
  if (cumulative < channel.settlement.settled || cumulative > channel.deposit) {
    throw new Error(
      `${BatchError.CLOSE_STATE}: refund voucher must lie within settled and deposit`,
    );
  }
}

/**
 * Verify a refund against the channel's current onchain state.
 *
 * @param deps - Scheme internals
 * @param payload - The refund payload
 * @param requirements - The server's requirements for the channel
 * @param limits - Operator ceilings the `request_close` must respect
 * @param context - Facilitator extensions (used by delegated caller identity)
 * @returns The channel, its id, and the resolved terms
 */
export async function validateRefund(
  deps: SealDependencies,
  payload: BatchRefundPayload,
  requirements: PaymentRequirements,
  limits: RefundLimits,
  context?: FacilitatorContext,
): Promise<{ channel: Channel; channelId: string; terms: SealTerms }> {
  const { channelId, terms, cumulative } = await prepareRefund(
    deps,
    payload,
    requirements,
    limits,
    context,
  );
  const channel = await deps.fetchChannel(requirements.network, channelId);
  assertRefundable(channel, channelId);
  deps.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
    ChannelStatus.Open,
    ChannelStatus.Closing,
  ]);
  assertRefundVoucher(channel, cumulative);
  return { channel, channelId, terms };
}

/**
 * Close an `Open` channel cooperatively for a refund. A channel whose payer
 * already started a sponsored close cannot be closed again.
 *
 * @param deps - Scheme internals
 * @param payment - The settle request envelope
 * @param payload - The refund payload
 * @param requirements - The server's requirements for the channel
 * @param prepared - The validated refund
 * @param context - Facilitator extensions (used by delegated caller identity)
 * @returns The settle response
 */
export async function settleCooperativeRefund(
  deps: SealDependencies,
  payment: PaymentPayload,
  payload: BatchRefundPayload,
  requirements: PaymentRequirements,
  prepared: PreparedRefund,
  context?: FacilitatorContext,
): Promise<SettleResponse> {
  const { channelId } = prepared;
  if (!isBatchVoucher(payload.voucher)) {
    throw new Error(`${BatchError.VOUCHER_SIGNATURE}: refund missing voucher`);
  }
  const seal: BatchSealPayload = {
    channelConfig: payload.channelConfig,
    channelId,
    type: "seal",
    voucher: payload.voucher,
    ...(payload.closeAuthorization ? { closeAuthorization: payload.closeAuthorization } : {}),
  };
  return settleSeal(deps, payment, seal, requirements, "refund", context);
}

/**
 * Check a close voucher: this channel, no expiry, signed by the payer authorizer.
 *
 * @param voucher - The voucher to apply
 * @param config - Channel configuration naming the payer authorizer
 * @param channelId - Channel PDA
 * @returns The voucher's cumulative amount
 */
async function verifyCloseVoucher(
  voucher: BatchVoucher,
  config: BatchChannelConfig,
  channelId: string,
): Promise<bigint> {
  if (voucher.channelId !== channelId) throw new Error(BatchError.CHANNEL_ID_MISMATCH);
  if (voucher.expiresAt !== CLIENT_VOUCHER_EXPIRES_AT) throw new Error(BatchError.VOUCHER_EXPIRY);
  const cumulative = parseU64(voucher.maxClaimableAmount, "maxClaimableAmount");
  const valid = await verifyVoucherSignature({
    message: encodeVoucherMessageBytes({
      channelId,
      cumulativeAmount: cumulative,
      expiresAt: BigInt(CLIENT_VOUCHER_EXPIRES_AT),
    }),
    signatureBase58: voucher.signature,
    signerBase58: config.payerAuthorizer,
  });
  if (!valid) throw new Error(BatchError.VOUCHER_SIGNATURE);
  return cumulative;
}

/**
 * Bind the request to the server through its `CloseAuthorization`.
 *
 * The key it must verify against is the receiver authorizer bound to the
 * channel by its open's binding memo. A key that merely appears in the
 * request is never trusted on its own (spec §3).
 *
 * @param deps - Scheme internals
 * @param payload - The close payload
 * @param requirements - The server's requirements
 * @param terms - Resolved terms
 * @param channelId - Channel PDA
 * @param cumulative - Final voucher amount the authorization must bind
 * @param intent - Which close this is; selects the delegated identity step
 * @param context - Facilitator extensions (used by delegated caller identity)
 */
async function authenticateServer(
  deps: SealDependencies,
  payload: BatchSealPayload,
  requirements: PaymentRequirements,
  terms: SealTerms,
  channelId: string,
  cumulative: bigint,
  intent: CloseIntent,
  context?: FacilitatorContext,
): Promise<void> {
  const binding = await deps.readBinding(requirements.network, channelId);
  const bound = requireReceiverAuthorizer(
    binding.receiverAuthorizer,
    terms.receiverAuthorizer,
    channelId,
  );
  if (deps.isDelegatedAuthorizer(bound)) {
    const identity = await deps.resolveDelegatedIdentity({
      channelId,
      facilitatorContext: context,
      network: requirements.network,
      payer: payload.channelConfig.payer,
      step: intent === "refund" ? "refund" : "seal",
    });
    if (!identity || identity !== binding.callerIdentity) {
      throw new Error(
        `${BatchError.DELEGATED_UNAUTHENTICATED}: caller identity does not match the channel binding`,
      );
    }
    return;
  }
  if (!payload.closeAuthorization) {
    throw new Error(`${BatchError.CLOSE_AUTHORIZATION}: a closeAuthorization is required`);
  }
  const closeBinding = {
    channelId,
    feePayer: terms.feePayer,
    maxClaimableAmount: cumulative,
    network: requirements.network,
    voucherExpiresAt: 0n,
  };
  const valid = await verifyCloseAuthorization(
    payload.closeAuthorization,
    closeBinding,
    bound,
    requirements.maxTimeoutSeconds,
    deps.nowSeconds(),
  );
  if (valid) return;
  throw new Error(
    `${BatchError.CLOSE_AUTHORIZATION}: signature does not bind this close or is outside its validity window`,
  );
}
