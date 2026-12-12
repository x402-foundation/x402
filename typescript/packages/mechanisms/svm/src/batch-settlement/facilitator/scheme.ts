/* eslint-disable jsdoc/require-jsdoc */
import { address, getBase64Codec, getTransactionDecoder } from "@solana/kit";
import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";

import { SLOT_COMMITMENT } from "../../payment-channels/commitments";
import {
  discoverChannelsByRentPayer,
  type DiscoveredChannel,
} from "../../payment-channels/discovery";
import { getChannelDecoder, type Channel } from "../../payment-channels/generated/accounts/channel";
import { AccountDiscriminator } from "../../payment-channels/generated/types/accountDiscriminator";
import {
  buildDistributeInstruction,
  buildSettleInstructions,
  ChannelStatus,
  type ServerInstruction,
} from "../../payment-channels/onchain";
import {
  findPaymentChannelPda,
  parseU64,
  verifyOpenTransaction,
  verifyTopUpTransaction,
} from "../../payment-channels/open";
import { requireTokenProgramHint } from "../../payment-channels/requirements";
import { encodeVoucherMessageBytes, verifyVoucherSignature } from "../../payment-channels/voucher";
import {
  assertBatchFacilitatorSigner,
  type BatchFacilitatorSigner,
} from "../../payment-channels/signer";
import type {
  FacilitatorAccountInfo,
  FacilitatorConfirmedTransaction,
  FacilitatorSigningCapabilities,
  FacilitatorSvmSigner,
} from "../../signer";
import {
  assertComputeUnitPriceWithinCap,
  broadcastOpen,
  getChannelDistributionHash,
  simulateOpenSettleDistribute,
} from "../../payment-channels/facilitator";
import {
  CallerIdentityConflictError,
  InMemoryPaymentChannelStorage,
  ReceiverAuthorizerConflictError,
  reportStorageError,
  writeThenBroadcast,
  type PaymentChannelStorage,
} from "../../payment-channels/storage";
import { assertMaxIdleSecs } from "../../payment-channels/rentCleanup";
import { BatchSvmRentCleanupManager } from "./rentCleanupManager";
import {
  PayoutAttributionAmbiguousError,
  BatchRecovery,
  RESERVATION_TTL_MS,
  parseBroadcast,
  type PendingBroadcast,
  broadcastExpiredWithoutLanding,
  channelPastCloseGate,
  hasTokenBalances,
  ownerBalanceChange,
  readBatchOrClosed,
  withConfirmationSlot,
  type ConfirmedEvidence,
} from "./recovery";
import {
  activityRecord,
  ALL_CHANNEL_STATUSES,
  appliedFailure,
  CHANNEL_BUSY,
  claimResponse,
  classifyError,
  depositResponse,
  envelopeFailure,
  openDisposition,
  parseOptionalSlot,
  pendingSignatureOf,
  recoveredRefundResponse,
  refundResponse,
  settleFailure,
  settlementPending,
  verifiedChannelExtra,
  verifyFailure,
} from "./responses";

import {
  normalizeAcceptedTransactionVersions,
  transactionMessageHash,
  TransactionOnchainFailureError,
} from "../../utils";
import {
  assertNotClosing,
  assertRefundable,
  assertRefundVoucher,
  type CloseAttribution,
  prepareRefund,
  type SealDependencies,
  type SealTerms,
  settleCooperativeRefund,
  settleSeal,
  validateRefund,
} from "./seal";
import {
  advancesSettled,
  assertDepositProof,
  assertServerModeProof as checkServerModeProof,
  assertServerModeRefundProof,
  voucherSignerFor,
} from "./voucherMode";
import {
  assertBindingSource,
  assertDelegatedReceiverAuth,
  type BatchSvmFacilitatorConfig,
  isDelegatedAuthorizer,
  assertTreasuryOwner,
  treasuryOwnerOf,
  readReceiverAuthorizer,
  resolveDelegatedIdentity,
} from "./bindingSource";
import { CHANNEL_READ_ATTEMPTS, CHANNEL_READ_INITIAL_BACKOFF_MS } from "./constants";
import { createDelegatedCallerGate, type DelegatedCallerGate } from "./delegatedAuth";
import { distributeCurrent, type DistributionDependencies } from "./distribution";
import { type RedemptionPolicy, redemptionPolicy, submitRedemptionTransaction } from "./redemption";
import { assertSettlementAccounts } from "./settlementAccounts";
import type {
  BatchDelegatedReceiverAuth,
  BatchReceiverBindingHistoryReader,
  BatchTerms,
  DurableBroadcastResult,
  PreparedClaim,
  ProofAmountBound,
  ValidatedDeposit,
  VoucherModeBinding,
} from "./types";
import { BatchError, rethrowSetupTransactionError } from "../errors";
import { encodeReceiverBindingMemo } from "../receiverBinding";
import {
  CLIENT_VOUCHER_EXPIRES_AT,
  FULL_SPLIT_BPS,
  MAX_WITHDRAW_DELAY,
  MIN_WITHDRAW_DELAY,
} from "../constants";
import {
  BATCH_SETTLEMENT_SCHEME,
  type BatchChannelConfig,
  type BatchDepositPayload,
  type BatchClaimPayload,
  type BatchPayload,
  type BatchRefundPayload,
  type BatchSettlePayload,
  type BatchVoucher,
  isBatchFacilitatorPayload,
  isBatchPayload,
  proofOf,
} from "../types";

type DurablePhase = "pending" | "broadcast";

type DurableObservation<T> = { ok: true; channel: T } | { ok: false; response: SettleResponse };

function messageKey(wire: string): string {
  return transactionMessageHash(getTransactionDecoder().decode(getBase64Codec().encode(wire)));
}

// The fee payer signature can differ without changing what the payer signed.
// Older stores used the entire transaction as the final component of the key.
function setupKeys(prefix: string, wire: string) {
  return { key: `${prefix}:${messageKey(wire)}`, legacyKey: `${prefix}:${wire}` };
}

function isTransientRpcError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b429\b/.test(message) || /\b503\b/.test(message) || /too many requests/i.test(message);
}

export { calculateDistributionAmount, type BatchSvmFacilitatorConfig } from "./bindingSource";

export class BatchSvmScheme implements SchemeNetworkFacilitator {
  readonly scheme = BATCH_SETTLEMENT_SCHEME;
  readonly caipFamily = "solana:*";
  private readonly channelStorage: PaymentChannelStorage;
  private readonly recovery: BatchRecovery;
  private readonly confirmationSlots = new Map<string, bigint>();
  private readonly signer: BatchFacilitatorSigner;
  private readonly maxIdleSecs: number;
  private readonly receiverBindingHistoryReader: BatchReceiverBindingHistoryReader | undefined;
  private readonly delegatedReceiverAuth: BatchDelegatedReceiverAuth | undefined;
  private readonly callerGate: DelegatedCallerGate;
  private readonly redemption: RedemptionPolicy;
  private readonly transactionVersions: readonly (0 | 1)[];

  constructor(
    signer: FacilitatorSvmSigner,
    private readonly config: BatchSvmFacilitatorConfig = {},
  ) {
    assertBatchFacilitatorSigner(signer, "BatchSvmScheme");
    assertComputeUnitPriceWithinCap(
      config.computeUnitPriceMicroLamports,
      config.maxPriorityFeeMicroLamports,
    );
    if (signer.getAddresses().length === 0) {
      throw new Error("BatchSvmScheme requires at least one fee payer signer");
    }
    this.signer = withConfirmationSlot(signer, (network, slot) => this.rememberSlot(network, slot));
    assertBindingSource(config.channelStorage, config.receiverBindingHistoryReader);
    this.delegatedReceiverAuth = assertDelegatedReceiverAuth(config.delegatedReceiverAuth);
    this.channelStorage = config.channelStorage ?? new InMemoryPaymentChannelStorage();
    this.callerGate = createDelegatedCallerGate(this.delegatedReceiverAuth, this.channelStorage);
    this.recovery = new BatchRecovery(config);
    this.maxIdleSecs = assertMaxIdleSecs(config.maxIdleSecs);
    this.receiverBindingHistoryReader = config.receiverBindingHistoryReader;
    this.redemption = redemptionPolicy(config.facilitatorTransactionVersion);
    this.transactionVersions = normalizeAcceptedTransactionVersions(config.transactionVersions);
    assertTreasuryOwner(config);
  }

  getExtra(_: Network): Record<string, unknown> {
    const addresses = this.signer.getAddresses();
    return {
      feePayer: addresses[Math.floor(Math.random() * addresses.length)],
      transactionVersions: [...this.transactionVersions],
      maxClaimChannels: this.redemption.maxClaimChannels,
      maxSettleChannels: this.redemption.maxSettleChannels,
      // Copied into the 402: how long servers have to claim before an idle close.
      ...(this.maxIdleSecs > 0 ? { maxIdleSecs: this.maxIdleSecs } : {}),
      ...(this.delegatedReceiverAuth
        ? { receiverAuthorizer: this.delegatedReceiverAuth.receiverAuthorizer }
        : {}),
    };
  }

  getSigners(_: string): string[] {
    return [...this.signer.getAddresses()];
  }

  getChannelStorage(): PaymentChannelStorage {
    return this.channelStorage;
  }

  createRentCleanupManager(network: Network): BatchSvmRentCleanupManager {
    return new BatchSvmRentCleanupManager({
      maxIdleSecs: this.maxIdleSecs,
      network,
      signer: this.signer,
      storage: this.channelStorage,
      facilitatorTransactionVersion: this.redemption.version,
      computeUnitPriceMicroLamports: this.config.computeUnitPriceMicroLamports,
      treasuryOwner: this.config.paymentChannelsTreasuryOwner,
    });
  }

  /**
   * Rebuild the facilitator's onchain lifecycle view after local index loss.
   *
   * @param network - Network to scan
   * @returns Canonical channels sponsored by any configured fee payer
   */
  async discoverChannels(network: Network): Promise<DiscoveredChannel[]> {
    const channels = await Promise.all(
      this.signer
        .getAddresses()
        .map(rentPayer => discoverChannelsByRentPayer(this.signer, network, rentPayer)),
    );
    return [...new Map(channels.flat().map(item => [item.channelId, item])).values()];
  }

  async verify(
    payment: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<VerifyResponse> {
    const payload = payment.payload;
    if (!isBatchPayload(payload)) return verifyFailure(BatchError.PAYLOAD_TYPE, "");
    const envelope = envelopeFailure(payment.accepted, requirements);
    if (envelope) return verifyFailure(envelope, payload.channelConfig.payer);
    const checkCaller = this.callerGate.forVerify(
      payload.channelConfig.payer,
      requirements.network,
      context,
    );

    try {
      switch (payload.type) {
        case "deposit": {
          const validated = await this.validateDeposit(payload, requirements, "exact");
          await checkCaller(
            validated.channelId,
            validated.terms.receiverAuthorizer,
            validated.isTopUp || !!validated.existingOpen,
          );
          return {
            isValid: true,
            payer: payload.channelConfig.payer,
            extra: { channelId: validated.channelId },
          };
        }
        case "voucher": {
          const terms = await this.resolveTerms(
            payload.channelConfig,
            requirements,
            "requirements",
          );
          const channelId = await this.deriveChannelId(payload.channelConfig, terms.feePayer);
          if (payload.voucher.channelId !== channelId) {
            return verifyFailure(BatchError.CHANNEL_ID_MISMATCH, payload.channelConfig.payer);
          }
          await checkCaller(channelId, terms.receiverAuthorizer, true);
          const channel = await this.validateVoucherOnly(payload, requirements, terms, channelId);
          return {
            isValid: true,
            payer: payload.channelConfig.payer,
            extra: verifiedChannelExtra(channelId, channel),
          };
        }
        case "authorization": {
          const terms = await this.resolveTerms(
            payload.channelConfig,
            requirements,
            "requirements",
          );
          const channelId = await this.deriveChannelId(payload.channelConfig, terms.feePayer);
          await checkCaller(channelId, terms.receiverAuthorizer, true);
          await this.assertServerModeProof(payload, channelId, requirements, "exact");
          const channel = await this.fetchChannel(requirements.network, channelId);
          assertNotClosing(channel, channelId);
          this.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
            ChannelStatus.Open,
          ]);
          const ceiling = parseU64(requirements.amount, "amount");
          if (ceiling > channel.deposit) {
            throw new Error(BatchError.CUMULATIVE_EXCEEDS_DEPOSIT);
          }
          return {
            isValid: true,
            payer: payload.channelConfig.payer,
            extra: verifiedChannelExtra(channelId, channel),
          };
        }
        case "refund": {
          if ("amount" in payload) {
            throw new Error(
              `${BatchError.CLOSE_AMOUNT_UNSUPPORTED}: refund returns the full unused escrow`,
            );
          }
          const terms = await this.resolveTerms(
            payload.channelConfig,
            requirements,
            "requirements",
          );
          const channelId = await this.deriveChannelId(payload.channelConfig, terms.feePayer);
          await checkCaller(channelId, terms.receiverAuthorizer, true);
          const voucherSigner = voucherSignerFor(
            payload.channelConfig,
            requirements.extra ?? {},
            "payload",
          );
          if (voucherSigner === "server" && payload.voucher === undefined) {
            await assertServerModeRefundProof(payload, channelId);
            const channel = await this.fetchChannel(requirements.network, channelId);
            assertNotClosing(channel, channelId);
            assertRefundable(channel, channelId);
            this.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
              ChannelStatus.Open,
              ChannelStatus.Closing,
            ]);
            return {
              isValid: true,
              payer: payload.channelConfig.payer,
              extra: verifiedChannelExtra(channelId, channel),
            };
          }
          if (voucherSigner === "server" && payload.voucher !== undefined) {
            throw new Error(`${BatchError.VOUCHER_SIGNATURE}: invalid payer proof`);
          }
          const deps = this.sealDependencies();
          const validated = await validateRefund(deps, payload, requirements, this.config);
          return {
            isValid: true,
            payer: validated.channel.payer,
            extra: verifiedChannelExtra(validated.channelId, validated.channel),
          };
        }
      }
    } catch (error) {
      return verifyFailure(
        classifyError(error),
        payload.channelConfig.payer,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async settle(
    payment: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const payload = payment.payload;
    if (!isBatchFacilitatorPayload(payload)) {
      return settleFailure(payment.accepted.network, BatchError.PAYLOAD_TYPE, "");
    }
    try {
      switch (payload.type) {
        case "deposit":
          return await this.settleDeposit(payment, payload, requirements, context);
        case "voucher":
          return await this.settleVoucher(payment, payload, requirements);
        case "authorization":
          return await this.settleVoucher(payment, payload, requirements);
        case "refund":
          return await this.settleRefund(payment, payload, requirements, context);
        case "claim":
          return await this.settleClaims(payment, payload, requirements, context);
        case "settle":
          return await this.settleDistributions(payment, payload, requirements);
        case "seal":
          return await settleSeal(
            this.sealDependencies(),
            payment,
            payload,
            requirements,
            "seal",
            context,
          );
      }
    } catch (error) {
      return settleFailure(
        payment.accepted.network,
        classifyError(error),
        "channelConfig" in payload ? payload.channelConfig.payer : "",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async settleClaims(
    _payment: PaymentPayload,
    payload: BatchClaimPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    if (payload.claims.length > this.redemption.maxClaimChannels) {
      throw new Error(`${BatchError.PAYLOAD_TYPE}: claims exceed maxClaimChannels`);
    }
    const prepared: PreparedClaim[] = [];
    for (const claim of payload.claims) {
      const terms = await this.resolveTerms(claim.channelConfig, requirements, "payload");
      const channelId = await this.deriveChannelId(claim.channelConfig, terms.feePayer);
      if (channelId !== claim.channelId || channelId !== claim.voucher.channelId) {
        throw new Error(BatchError.CHANNEL_ID_MISMATCH);
      }
      const cumulative = await this.verifySignedVoucher(
        channelId,
        claim.voucher,
        claim.channelConfig.payerAuthorizer,
      );
      prepared.push({
        claim,
        channelId,
        cumulative,
        expiresAt: claim.voucher.expiresAt,
        feePayer: terms.feePayer,
        payTo: requirements.payTo,
        tokenProgram: terms.tokenProgram,
        terms,
      });
    }
    const feePayer = prepared[0]?.feePayer;
    if (!feePayer || prepared.some(item => item.feePayer !== feePayer)) {
      throw new Error(BatchError.FEE_PAYER_MISMATCH);
    }
    await this.callerGate.checkClaims(prepared, requirements, context);
    // Keyed by what this batch advances: a retry reconciles, a different claim proceeds.
    const claimKey = `batch:claim:${requirements.network}:${prepared
      .map(item => `${item.channelId}:${item.cumulative}`)
      .sort()
      .join(",")}`;
    const payer = prepared[0]?.claim.channelConfig.payer ?? "";
    const instructions: ServerInstruction[] = [];
    const settled = await this.settleDurably({
      key: claimKey,
      network: requirements.network,
      payer,
      beforeSend: async () => {
        const batch = await readBatchOrClosed({
          assertClaimChannel: this.assertClaimChannel.bind(this),
          configOf: item => item.claim.channelConfig,
          fetchChannelOrClosed: this.fetchChannelOrClosed.bind(this),
          network: requirements.network,
          prepared,
          requirements,
        });
        if ("response" in batch) return batch.response;
        const { channels } = batch;
        let applied = false;
        for (let index = 0; index < prepared.length; index += 1) {
          const item = prepared[index]!;
          const channel = channels[index]!;
          assertNotClosing(channel, item.channelId);
          this.assertClaimChannel(channel, item.claim.channelConfig, item.terms, requirements, [
            ChannelStatus.Open,
          ]);
          if (item.cumulative > channel.deposit) {
            throw new Error(BatchError.CUMULATIVE_AMOUNT_MISMATCH);
          }
          applied ||= item.cumulative <= channel.settlement.settled;
          instructions.push(
            ...buildSettleInstructions({
              channelId: item.channelId,
              voucher: {
                authorizedSigner: item.claim.channelConfig.payerAuthorizer,
                cumulativeAmount: item.cumulative,
                expiresAt: BigInt(item.expiresAt),
                signatureBase58: item.claim.voucher.signature,
              },
            }),
          );
        }
        if (applied)
          return appliedFailure(requirements, "claim already applied onchain", prepared, channels);
      },
      broadcast: () =>
        writeThenBroadcast({
          kind: "activity",
          onStorageError: (error, network, channelId) =>
            reportStorageError(this.config.onStorageError, error, network, channelId),
          records: prepared.map(item =>
            activityRecord({
              channelId: item.channelId,
              expiresAt: item.expiresAt,
              network: requirements.network,
              payTo: item.payTo,
              tokenProgram: item.tokenProgram,
            }),
          ),
          storage: this.channelStorage,
          broadcast: async () => ({
            disposition: "keep" as const,
            value: await this.submitRedemption(
              feePayer,
              requirements.network,
              instructions,
              claimKey,
              payer,
            ),
          }),
        }),
      postcondition: async (signature, phase) => {
        const pendingView = phase === "pending";
        const confirmed = await this.fetchChannelsUntil(
          requirements.network,
          prepared.map(item => item.channelId),
          channels =>
            channels.every((channel, index) =>
              channel === undefined
                ? pendingView
                : channel.settlement.settled >= prepared[index]!.cumulative,
            ),
        ).catch(error => {
          if (!pendingView) throw error;
          return undefined;
        });
        if (!confirmed) {
          // Confirmation of the remembered transaction already proves the claim.
          if (pendingView) return { ok: true as const, channel: [] };
          return {
            ok: false as const,
            response: settlementPending(
              requirements.network,
              payer,
              signature,
              "claim confirmed but its channel watermark is not visible yet",
            ),
          };
        }
        this.assertRecoveredClaims(confirmed, prepared, requirements, pendingView);
        return { ok: true as const, channel: confirmed };
      },
    });
    if (!("channel" in settled)) return settled;
    return claimResponse(prepared, requirements.network, settled.signature);
  }

  async settleDistributions(
    payment: PaymentPayload,
    payload: BatchSettlePayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    if (
      payload.channels.length === 0 ||
      payload.channels.length > this.redemption.maxSettleChannels ||
      new Set(payload.channels.map(item => item.channelId)).size !== payload.channels.length
    ) {
      throw new Error(`${BatchError.PAYLOAD_TYPE}: invalid channel batch`);
    }
    // A sweep queue, not an immutable request: a later call may sweep new earnings.
    const key = `batch:distribute:${requirements.network}:${requirements.asset}:${requirements.payTo}:${payload.channels
      .map(item => item.channelId)
      .sort()
      .join(",")}`;
    return this.recovery.distribution(key, requirements.network, () =>
      distributeCurrent(this.distributionDependencies(), payment, payload, requirements, key),
    );
  }

  // Waits for the transaction's token balances to become visible, and remembers
  // its slot so later channel reads reach it.
  private async confirmedEvidence(signature: string, network: Network): Promise<ConfirmedEvidence> {
    let evidence: FacilitatorConfirmedTransaction | null | undefined;
    for (let attempt = 0; attempt < CHANNEL_READ_ATTEMPTS; attempt += 1) {
      try {
        evidence = await this.signer.getConfirmedTransaction(signature, network);
      } catch {
        /* An unavailable history read is pending, never zero paid. */
      }
      if (hasTokenBalances(evidence)) break;
      if (attempt + 1 < CHANNEL_READ_ATTEMPTS) await this.waitForChannelRead(attempt);
    }
    if (!hasTokenBalances(evidence))
      throw new Error("payout transaction metadata is not visible yet");
    if (evidence.meta.err !== null)
      throw new TransactionOnchainFailureError("distribution transaction failed onchain");
    this.rememberSlot(network, BigInt(evidence.slot));
    return evidence;
  }

  // What a confirmed seal or cooperative refund paid the receiver and returned to
  // the payer. A receiver that is also the payer or the treasury shares a token
  // account with them, so the two cannot be told apart.
  private async attributeClose(
    signature: string,
    requirements: PaymentRequirements,
    terms: SealTerms,
    payer: string,
  ): Promise<CloseAttribution> {
    const { asset, network, payTo } = requirements;
    if (payer === payTo || treasuryOwnerOf(this.config, network) === payTo)
      throw new PayoutAttributionAmbiguousError();
    const evidence = await this.confirmedEvidence(signature, network);
    try {
      const [paidToReceiver, refundedToPayer] = await Promise.all([
        ownerBalanceChange(evidence, payTo, asset, terms.tokenProgram),
        ownerBalanceChange(evidence, payer, asset, terms.tokenProgram),
      ]);
      return { paidToReceiver, refundedToPayer };
    } catch (error) {
      throw new PayoutAttributionAmbiguousError(error);
    }
  }

  private async validateDeposit(
    payload: BatchDepositPayload,
    requirements: PaymentRequirements,
    proofBound: ProofAmountBound,
  ): Promise<ValidatedDeposit> {
    const terms = await this.resolveTerms(payload.channelConfig, requirements, "requirements");
    const deposit = parseU64(payload.deposit.amount, "deposit.amount");
    const charge = parseU64(requirements.amount, "amount");
    const channelId = await this.deriveChannelId(payload.channelConfig, terms.feePayer);
    const proof = proofOf(payload);
    let proofAmount: bigint;
    switch (proof.signer) {
      case "client": {
        // Parse before the channel check: a non-numeric amount fails first.
        proofAmount = parseU64(proof.voucher.maxClaimableAmount, "maxClaimableAmount");
        if (proof.voucher.channelId !== channelId) {
          throw new Error(`${BatchError.CHANNEL_ID_MISMATCH}: voucher channel mismatch`);
        }
        const voucherValid = await verifyVoucherSignature({
          message: encodeVoucherMessageBytes({
            channelId,
            cumulativeAmount: proofAmount,
            expiresAt: BigInt(proof.voucher.expiresAt),
          }),
          signatureBase58: proof.voucher.signature,
          signerBase58: payload.channelConfig.payerAuthorizer,
        });
        if (!voucherValid) throw new Error(`${BatchError.VOUCHER_SIGNATURE}: invalid voucher`);
        this.assertExpiry(proof.voucher.expiresAt);
        break;
      }
      case "server": {
        proofAmount = charge;
        await this.assertServerModeProof(payload, channelId, requirements, proofBound);
        break;
      }
      default: {
        const unexpected: never = proof;
        throw new Error(String(unexpected));
      }
    }
    const verifyOpen = (recentSlot?: bigint) =>
      verifyOpenTransaction(payload.deposit.transaction, {
        acceptedTransactionVersions: this.transactionVersions,
        authorizedSigner: payload.channelConfig.payerAuthorizer,
        expectedBindingMemo: encodeReceiverBindingMemo(terms.receiverAuthorizer),
        feePayer: terms.feePayer,
        from: payload.channelConfig.payer,
        maxCap: deposit,
        maxComputeUnits: this.config.maxComputeUnits,
        maxPriorityFeeMicroLamports: this.config.maxPriorityFeeMicroLamports,
        maxRequiredSignatures: this.config.maxRequiredSignatures,
        memo: terms.memo,
        mint: requirements.asset,
        openSlot: BigInt(payload.channelConfig.openSlot),
        payee: terms.feePayer,
        recentSlot,
        recipients: [{ bps: FULL_SPLIT_BPS, recipient: requirements.payTo }],
        tokenProgram: terms.tokenProgram,
        withdrawDelay: terms.withdrawDelay,
      });
    const existing = await this.readChannel(requirements.network, channelId);
    if (existing) {
      this.assertClaimChannel(existing, payload.channelConfig, terms, requirements, [
        ChannelStatus.Open,
      ]);
      // An open can have landed between the confirmation timeout and the retry.
      // Verify its signed contents, without applying a fresh slot window to old bytes.
      if (
        existing.deposit === deposit &&
        existing.settlement.settled === 0n &&
        (await verifyOpen().catch(() => undefined))?.channelId === channelId
      ) {
        const pending = await this.recovery.pending.get(
          `batch:deposit:${requirements.network}:${channelId}`,
        );
        if (pending) {
          assertDepositProof(proof.signer, { charge, deposit, proof: proofAmount });
          return {
            channelId,
            deposit,
            expectedDeposit: deposit,
            isTopUp: false,
            existingOpen: true,
            payload,
            proof,
            proofAmount,
            terms,
          };
        }
      }
      const expectedDeposit = existing.deposit + deposit;
      assertDepositProof(proof.signer, {
        charge,
        deposit: expectedDeposit,
        proof: proofAmount,
        settled: existing.settlement.settled,
      });
      await verifyTopUpTransaction(payload.deposit.transaction, {
        acceptedTransactionVersions: this.transactionVersions,
        amount: deposit,
        channelId,
        feePayer: terms.feePayer,
        from: payload.channelConfig.payer,
        maxComputeUnits: this.config.maxComputeUnits,
        maxPriorityFeeMicroLamports: this.config.maxPriorityFeeMicroLamports,
        memo: terms.memo,
        mint: requirements.asset,
        tokenProgram: terms.tokenProgram,
      }).catch(rethrowSetupTransactionError);
      try {
        await this.assertSettlementAccounts(
          requirements,
          payload.channelConfig.payer,
          terms.tokenProgram,
          deposit,
        );
      } catch (error) {
        // The original top-up may have spent the payer's remaining tokens.
        if (proofBound !== "ceiling") throw error;
        const { key, legacyKey } = setupKeys(
          `batch:topup:${requirements.network}`,
          payload.deposit.transaction,
        );
        if (
          !(await this.recovery.pending.get(key)) &&
          !(await this.recovery.pending.get(legacyKey))
        )
          throw error;
        return {
          channelId,
          deposit,
          expectedDeposit,
          isTopUp: true,
          reconcileOnly: true,
          payload,
          proof,
          proofAmount,
          terms,
        };
      }
      return {
        channelId,
        deposit,
        expectedDeposit,
        isTopUp: true,
        payload,
        proof,
        proofAmount,
        terms,
      };
    }
    assertDepositProof(proof.signer, { charge, deposit, proof: proofAmount });
    // The program accepts an open only within its slot window of the cluster
    // slot it lands at, so the window is judged against the challenge's
    // `recentSlot` or, without one, the cluster's own slot.
    const recentSlot =
      parseOptionalSlot(requirements.extra?.recentSlot) ??
      (await this.signer.getSlot(requirements.network, SLOT_COMMITMENT));
    const open = await verifyOpen(recentSlot).catch(rethrowSetupTransactionError);
    if (open.channelId !== channelId) {
      throw new Error(`${BatchError.CHANNEL_ID_MISMATCH}: setup transaction channel mismatch`);
    }
    await this.assertSettlementAccounts(
      requirements,
      payload.channelConfig.payer,
      terms.tokenProgram,
      deposit,
    );
    return {
      channelId,
      deposit,
      expectedDeposit: deposit,
      isTopUp: false,
      payload,
      proof,
      proofAmount,
      terms,
    };
  }

  private async settleDeposit(
    payment: PaymentPayload,
    payload: BatchDepositPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const validated = await this.validateDeposit(payload, requirements, "ceiling");
    const { channelId, terms } = validated;
    // Serialize opens by channel so two distinct signed setup transactions
    // cannot race for the same PDA. Top-ups remain transaction-scoped because
    // a channel can legitimately receive several of them within the cache TTL.
    const keys = validated.isTopUp
      ? setupKeys(`batch:topup:${requirements.network}`, payload.deposit.transaction)
      : { key: `batch:deposit:${requirements.network}:${channelId}` };
    const payer = payload.channelConfig.payer;
    const postcondition = async (_signature: string, phase: DurablePhase) => {
      const channel = await this.fetchChannel(requirements.network, channelId);
      // On a retry, validation may already have observed the credited top-up.
      if (
        phase === "pending" &&
        validated.isTopUp &&
        channel.deposit === validated.expectedDeposit - validated.deposit &&
        channel.deposit >= validated.deposit &&
        channel.deposit >= validated.proofAmount
      ) {
        this.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
          ChannelStatus.Open,
        ]);
      } else {
        this.assertDepositChannel(channel, validated, requirements);
      }
      return { ok: true as const, channel };
    };
    if (
      validated.existingOpen ||
      validated.reconcileOnly ||
      (!validated.isTopUp && (await this.readChannel(requirements.network, channelId)))
    ) {
      await this.callerGate.checkDepositReplay(validated, requirements, context);
      const result = await this.settleDurably({
        ...keys,
        network: requirements.network,
        payer,
        postcondition,
        beforeSend: async () => settleFailure(payment.accepted.network, CHANNEL_BUSY, payer),
        original: payload.deposit.transaction,
      });
      return "channel" in result
        ? depositResponse(
            channelId,
            result.channel,
            requirements.network,
            result.signature,
            validated.deposit,
          )
        : result;
    }
    const callerIdentity = await this.callerGate.checkDepositSettle(
      validated,
      requirements,
      context,
    );
    const simulate = async () => {
      try {
        if (validated.isTopUp) {
          // Simulated unsigned: `sigVerify` is off, so the fee payer's signature
          // adds nothing here, and not asking for it keeps simulation portable
          // across signer backends that will not sign the same bytes twice.
          await this.signer.simulateTransaction(payload.deposit.transaction, requirements.network);
        } else {
          await simulateOpenSettleDistribute(
            terms.feePayerSigner,
            this.signer,
            requirements.network,
            {
              channel: {
                channelId,
                mint: requirements.asset,
                network: requirements.network,
                payee: terms.feePayer,
                payer: payload.channelConfig.payer,
                rentPayer: terms.feePayer,
                splits: [{ bps: FULL_SPLIT_BPS, recipient: requirements.payTo }],
                tokenProgram: terms.tokenProgram,
                treasuryOwner: treasuryOwnerOf(this.config, requirements.network),
              },
              openTransactionBase64: payload.deposit.transaction,
              acceptedTransactionVersions: this.transactionVersions,
            },
          );
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith(`${BatchError.SETTLEMENT_SIMULATION}:`)
        ) {
          throw error;
        }
        throw new Error(`${BatchError.SETTLEMENT_SIMULATION}: ${String(error)}`);
      }
    };
    if (!validated.isTopUp) await simulate();
    const openRecord = activityRecord({
      channelId,
      expiresAt: payload.voucher?.expiresAt ?? CLIENT_VOUCHER_EXPIRES_AT,
      network: requirements.network,
      payTo: requirements.payTo,
      tokenProgram: terms.tokenProgram,
      ...(validated.isTopUp
        ? {}
        : {
            callerIdentity: callerIdentity ?? "",
            receiverAuthorizer: terms.receiverAuthorizer,
          }),
    });
    type DepositSettled = { signature: string; channel: Channel } | SettleResponse;
    let settled: DepositSettled;
    try {
      settled = await writeThenBroadcast<DepositSettled>({
        kind: validated.isTopUp ? "activity" : "open",
        onStorageError: (error, network, id) =>
          reportStorageError(this.config.onStorageError, error, network, id),
        records: [openRecord],
        storage: this.channelStorage,
        broadcast: async reserved => {
          const value = await this.settleDurably({
            ...keys,
            network: requirements.network,
            payer,
            original: payload.deposit.transaction,
            beforeSend: validated.isTopUp ? simulate : undefined,
            send: async onBroadcast => {
              return await broadcastOpen(
                this.signer,
                address(terms.feePayer),
                requirements.network,
                payload.deposit.transaction,
                undefined,
                async (signature, wire) => {
                  await onBroadcast(signature, wire);
                  reserved();
                },
              );
            },
            postcondition,
          });
          return {
            disposition: validated.isTopUp ? "keep" : openDisposition(value),
            value,
          };
        },
      });
    } catch (error) {
      if (error instanceof ReceiverAuthorizerConflictError) {
        throw new Error(`${BatchError.RECEIVER_AUTHORIZER_MISMATCH}: ${error.message}`);
      }
      if (error instanceof CallerIdentityConflictError) {
        throw new Error(`${BatchError.DELEGATED_UNAUTHENTICATED}: ${error.message}`);
      }
      throw error;
    }
    if (!("channel" in settled)) return settled;
    return depositResponse(
      channelId,
      settled.channel,
      requirements.network,
      settled.signature,
      validated.deposit,
    );
  }

  private async assertSettlementAccounts(
    requirements: PaymentRequirements,
    payer: string,
    tokenProgram: string,
    deposit: bigint,
  ): Promise<void> {
    await assertSettlementAccounts(this.signer, requirements, {
      deposit,
      payer,
      tokenProgram,
      treasuryOwner: treasuryOwnerOf(this.config, requirements.network),
    });
  }

  private async settleVoucher(
    payment: PaymentPayload,
    payload: Extract<BatchPayload, { type: "authorization" | "voucher" }>,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    void requirements;
    return settleFailure(
      payment.accepted.network,
      BatchError.PAYLOAD_TYPE,
      payload.channelConfig.payer,
    );
  }

  private async validateVoucherOnly(
    payload: Extract<BatchPayload, { type: "voucher" }>,
    requirements: PaymentRequirements,
    terms: BatchTerms,
    channelId: string,
  ): Promise<Channel> {
    const cumulative = await this.verifySignedVoucher(
      channelId,
      payload.voucher,
      payload.channelConfig.payerAuthorizer,
    );
    const channel = await this.fetchChannel(requirements.network, channelId);
    assertNotClosing(channel, channelId);
    this.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
      ChannelStatus.Open,
    ]);
    if (cumulative > channel.deposit) throw new Error(BatchError.CUMULATIVE_EXCEEDS_DEPOSIT);
    const charge = parseU64(requirements.amount, "amount");
    if (!advancesSettled(cumulative, channel.settlement.settled, charge)) {
      throw new Error(BatchError.CUMULATIVE_AMOUNT_MISMATCH);
    }
    return channel;
  }

  private async settleRefund(
    payment: PaymentPayload,
    payload: BatchRefundPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const deps = this.sealDependencies();
    const prepared = await prepareRefund(deps, payload, requirements, this.config, context);
    const { channelId, requestClose, terms } = prepared;
    if (requestClose === undefined) {
      return settleCooperativeRefund(deps, payment, payload, requirements, prepared, context);
    }
    const payer = payload.channelConfig.payer;
    const closed: readonly ChannelStatus[] = [
      ChannelStatus.Closing,
      ChannelStatus.Sealed,
      ChannelStatus.Distributed,
    ];
    const settled = await this.settleDurably<Channel | undefined>({
      ...setupKeys(`batch:refund:${requirements.network}:${channelId}`, requestClose),
      network: requirements.network,
      payer,
      beforeSend: async () => {
        const channel = await this.fetchChannel(requirements.network, channelId);
        assertRefundable(channel, channelId);
        this.assertClaimChannel(channel, payload.channelConfig, terms, requirements, [
          ChannelStatus.Open,
          ChannelStatus.Closing,
        ]);
        assertRefundVoucher(channel, prepared.cumulative);
        if (channel.status === ChannelStatus.Closing) {
          return settleFailure(requirements.network, BatchError.CLOSE_STATE, payer);
        }
      },
      send: async onBroadcast => {
        // Simulated unsigned: the fee payer's signature is not what the
        // program checks here, and leaving it off keeps simulation portable
        // across signer backends that will not sign twice.
        await this.signer.simulateTransaction(requestClose, requirements.network);
        return await broadcastOpen(
          this.signer,
          address(terms.feePayer),
          requirements.network,
          requestClose,
          undefined,
          onBroadcast,
        );
      },
      postcondition: async (signature, phase) => {
        const pendingView = phase === "pending";
        const observed = await this.fetchChannelUntil(requirements.network, channelId, channel =>
          pendingView
            ? channel === undefined || closed.includes(channel.status)
            : channel !== undefined && closed.includes(channel.status),
        ).catch(error => {
          if (!pendingView) throw error;
          return undefined;
        });
        if (pendingView && !observed) return { ok: true as const, channel: undefined };
        if (!observed) {
          return {
            ok: false as const,
            response: settlementPending(
              requirements.network,
              payer,
              signature,
              "request_close confirmed but the closing state is not visible yet",
            ),
          };
        }
        this.assertClaimChannel(observed, payload.channelConfig, terms, requirements, closed);
        return { ok: true as const, channel: observed };
      },
    });
    if (!("channel" in settled)) return settled;
    return settled.channel
      ? refundResponse(channelId, settled.channel, requirements.network, settled.signature)
      : recoveredRefundResponse(channelId, payer, requirements.network, settled.signature);
  }

  private async resolveTerms(
    config: BatchChannelConfig,
    requirements: PaymentRequirements,
    binding: VoucherModeBinding = "requirements",
  ): Promise<BatchTerms> {
    const extra = requirements.extra;
    if (!extra || (extra.paymentFlow !== undefined && extra.paymentFlow !== "authorization")) {
      throw new Error(BatchError.PAYMENT_FLOW);
    }
    const feePayer = extra.feePayer;
    if (typeof feePayer !== "string") throw new Error(BatchError.FEE_PAYER_MISMATCH);
    const feePayerSigner = this.resolveFeePayer(feePayer);
    const voucherSigner = voucherSignerFor(config, extra, binding);
    if (config.payer === feePayer || config.payerAuthorizer === feePayer) {
      throw new Error(BatchError.FEE_PAYER_MISMATCH);
    }
    const withdrawDelay = extra.withdrawDelay;
    if (
      typeof withdrawDelay !== "number" ||
      !Number.isInteger(withdrawDelay) ||
      withdrawDelay < MIN_WITHDRAW_DELAY ||
      withdrawDelay > MAX_WITHDRAW_DELAY ||
      withdrawDelay < requirements.maxTimeoutSeconds
    ) {
      throw new Error(BatchError.WITHDRAW_DELAY_OUT_OF_RANGE);
    }
    if (config.withdrawDelay !== withdrawDelay) throw new Error(BatchError.WITHDRAW_DELAY_MISMATCH);
    if (config.receiver !== requirements.payTo || config.token !== requirements.asset) {
      throw new Error(BatchError.CHANNEL_STATE);
    }
    const receiverAuthorizer = extra.receiverAuthorizer;
    if (
      typeof receiverAuthorizer !== "string" ||
      receiverAuthorizer.length === 0 ||
      receiverAuthorizer !== config.receiverAuthorizer
    ) {
      throw new Error(BatchError.RECEIVER_AUTHORIZER_MISMATCH);
    }
    const tokenProgram = requireTokenProgramHint(extra, BatchError.TOKEN_PROGRAM);
    // A mint's owner is its token program, so the declared one is checked
    // with an account read rather than a decode.
    const mint = await this.signer.getAccountInfo(requirements.asset, requirements.network, {
      commitment: "confirmed",
      encoding: "base64",
    });
    if (!mint || mint.owner.toString() !== tokenProgram) {
      throw new Error(BatchError.TOKEN_PROGRAM);
    }
    const memo = extra.memo;
    if (memo !== undefined && typeof memo !== "string")
      throw new Error(BatchError.SETUP_TRANSACTION);
    return {
      feePayer,
      feePayerSigner,
      ...(memo !== undefined ? { memo } : {}),
      receiverAuthorizer,
      tokenProgram,
      withdrawDelay,
      voucherSigner,
    };
  }

  private async deriveChannelId(config: BatchChannelConfig, feePayer: string): Promise<string> {
    return findPaymentChannelPda({
      authorizedSigner: config.payerAuthorizer,
      mint: config.token,
      openSlot: parseU64(config.openSlot, "channelConfig.openSlot"),
      payee: feePayer,
      payer: config.payer,
      salt: parseU64(config.salt, "channelConfig.salt"),
    });
  }

  private assertExpiry(expiresAt: number): void {
    if (expiresAt !== CLIENT_VOUCHER_EXPIRES_AT) throw new Error(BatchError.VOUCHER_EXPIRY);
  }

  // Signature and expiry of a client voucher. The caller checks the channel id.
  private async verifySignedVoucher(
    channelId: string,
    voucher: Pick<BatchVoucher, "expiresAt" | "maxClaimableAmount" | "signature">,
    signerBase58: string,
  ): Promise<bigint> {
    const cumulative = parseU64(voucher.maxClaimableAmount, "maxClaimableAmount");
    this.assertExpiry(voucher.expiresAt);
    const valid = await verifyVoucherSignature({
      message: encodeVoucherMessageBytes({
        channelId,
        cumulativeAmount: cumulative,
        expiresAt: BigInt(voucher.expiresAt),
      }),
      signatureBase58: voucher.signature,
      signerBase58,
    });
    if (!valid) throw new Error(BatchError.VOUCHER_SIGNATURE);
    return cumulative;
  }

  // Recovery precedes state checks: a pending signature may have already changed the channel.
  private async settleDurably<T>(args: {
    key: string;
    network: Network;
    payer: string;
    beforeSend?: (() => Promise<SettleResponse | void>) | undefined;
    original?: string;
    legacyKey?: string;
    send?: (onBroadcast: (signature: string, wire: string) => Promise<void>) => Promise<string>;
    broadcast?: () => Promise<DurableBroadcastResult>;
    postcondition: (signature: string, phase: DurablePhase) => Promise<DurableObservation<T>>;
  }): Promise<{ signature: string; channel: T } | SettleResponse> {
    const { key, network, payer } = args;
    const finish = async (signature: string, phase: DurablePhase, pendingKey = key) => {
      try {
        const observed = await args.postcondition(signature, phase);
        if (!observed.ok) {
          if (phase === "pending") return observed.response;
          return this.recovery.record(
            key,
            { signature },
            network,
            payer,
            observed.response.errorMessage,
          );
        }
        if (phase === "pending") await this.recovery.forget(pendingKey, signature, network);
        return { signature, channel: observed.channel };
      } catch (error) {
        return phase === "pending"
          ? settlementPending(network, payer, signature, String(error))
          : this.recovery.record(key, { signature }, network, payer, error);
      }
    };
    const resume = (pendingKey: string) =>
      this.recovery.recover(pendingKey, network, payer, async record => {
        const { wire } = parseBroadcast(record);
        if (args.original && wire && messageKey(args.original) !== messageKey(wire)) {
          return settleFailure(network, CHANNEL_BUSY, payer);
        }
        const result = await this.reconcileBroadcast(pendingKey, record, network, payer);
        return result.ok ? finish(result.signature, "pending", pendingKey) : result.response;
      });
    const recovered =
      (await resume(key)) ?? (args.legacyKey ? await resume(args.legacyKey) : undefined);
    if (recovered) return recovered;
    const early = await args.beforeSend?.();
    if (early) return early;
    if (!args.broadcast && !args.send) throw new Error("settleDurably requires send");
    const sent = args.broadcast
      ? await args.broadcast()
      : await this.broadcastDurably(key, network, payer, args.send!);
    return sent.ok ? finish(sent.signature, "broadcast") : sent.response;
  }

  // Callers have already checked for pending work. Reserve immediately before send,
  // keeping the signed wire only if confirmation ends without a definitive result.
  private async broadcastDurably(
    key: string,
    network: Network,
    payer: string,
    broadcast: (onPrepared: (signature: string, wire: string) => Promise<void>) => Promise<string>,
    reservation = key,
  ): Promise<DurableBroadcastResult> {
    const token = crypto.randomUUID();
    let prepared: PendingBroadcast | undefined;
    try {
      const signature = await broadcast(async (signature, wire) => {
        if (!(await this.recovery.duplicates.reserve(reservation, token, RESERVATION_TTL_MS))) {
          throw new Error(CHANNEL_BUSY);
        }
        prepared = { signature, wire, reservation, token };
      });
      return { ok: true, signature };
    } catch (error) {
      const pending = pendingSignatureOf(error);
      if (pending !== undefined) {
        const record = prepared?.signature === pending ? prepared : { signature: pending };
        return {
          ok: false,
          response: await this.recovery.record(key, record, network, payer, error),
        };
      }
      if (prepared) await this.recovery.release(reservation, token);
      if (error instanceof Error && error.message === CHANNEL_BUSY) {
        return { ok: false, response: settleFailure(network, CHANNEL_BUSY, payer) };
      }
      throw error;
    }
  }

  private async reconcileBroadcast(
    key: string,
    record: string,
    network: Network,
    payer: string,
  ): Promise<DurableBroadcastResult> {
    const { signature, reservation, token, wire: signed } = parseBroadcast(record);
    const wire =
      signed ??
      (await this.recovery.pending
        .get(`batch:transaction:${network}:${signature}:wire`)
        .catch(() => undefined));
    try {
      if (wire) {
        try {
          await this.signer.sendTransaction(wire, network);
        } catch {
          // The original transaction may already have landed. Confirm by identity.
        }
      }
      await this.signer.confirmTransaction(signature, network, { searchTransactionHistory: true });
      return { ok: true, signature };
    } catch (error) {
      const failed = error instanceof TransactionOnchainFailureError;
      if (
        !failed &&
        !(await broadcastExpiredWithoutLanding(this.signer, signature, network, wire))
      ) {
        return { ok: false, response: settlementPending(network, payer, signature, String(error)) };
      }
      await this.recovery.forget(key, signature, network).catch(() => undefined);
      if (reservation && token) await this.recovery.release(reservation, token);
      const message = failed
        ? error.message
        : `transaction ${signature} expired before confirmation: its blockhash is no longer valid and the network has no record of it`;
      return {
        ok: false,
        response: {
          ...settleFailure(network, "transaction_failed", payer, message),
          transaction: signature,
        },
      };
    }
  }

  /**
   * Submit a redemption batch: claim or distribute.
   *
   * Simulation is explicit and its failure is reported as
   * `settlement_simulation` rather than as a generic send error. A batch packs
   * several channels into one transaction, so a caller that cannot tell
   * simulation from transport cannot tell a poisoned batch from a flaky node —
   * and would retry the same doomed batch forever. The signer then broadcasts
   * with preflight skipped, so the node does not simulate the same bytes again.
   *
   * @param feePayer - Address of the managed fee payer to sign with
   * @param network - CAIP-2 network to submit against
   * @param instructions - The batch's channel instructions
   * @param key - Deterministic key for this exact batch
   * @param payer - Payer reported on a pending or failed response
   * @param reservation - Atomic reservation key for this broadcast pass
   * @returns The confirmed signature, or the response to answer with
   */
  private async submitRedemption(
    feePayer: string,
    network: Network,
    instructions: readonly ServerInstruction[],
    key: string,
    payer: string,
    reservation = key,
  ): Promise<DurableBroadcastResult> {
    return this.broadcastDurably(
      key,
      network,
      payer,
      onBroadcast =>
        submitRedemptionTransaction(
          this.resolveFeePayer(feePayer),
          this.signer,
          network,
          instructions,
          this.redemption.version,
          onBroadcast,
          this.config.computeUnitPriceMicroLamports,
        ),
      reservation,
    );
  }

  private resolveFeePayer(feePayer: string): FacilitatorSigningCapabilities {
    if (!this.signer.getAddresses().some(value => value === feePayer)) {
      throw new Error(BatchError.FEE_PAYER_MISMATCH);
    }
    return this.signer.getSigner(address(feePayer));
  }

  /**
   * Read a channel account through the facilitator signer.
   *
   * Every read goes through the same transport that signs, simulates and
   * broadcasts, so an operator configuring one RPC does not find reads
   * quietly answered by another.
   *
   * @param network - CAIP-2 network to read from
   * @param channelId - Channel PDA (base58)
   * @returns The decoded channel, or undefined when the account is absent
   */
  private async readChannel(network: string, channelId: string): Promise<Channel | undefined> {
    const minContextSlot = this.confirmationSlots.get(network);
    let account: FacilitatorAccountInfo | null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        account = await this.signer.getAccountInfo(channelId, network, {
          commitment: "confirmed",
          encoding: "base64",
          minContextSlot,
        });
        break;
      } catch (error) {
        // A slot floor is only advisory for the read: a load-balanced RPC node
        // that has not reached the remembered confirmation slot rejects it.
        // Give the backend time to catch up instead of failing a deposit or
        // claim that merely wanted the channel's current state. Also backoff on
        // transient RPC rate limits, which are common on public devnet endpoints.
        const retry =
          attempt + 1 < CHANNEL_READ_ATTEMPTS &&
          (minContextSlot !== undefined || isTransientRpcError(error));
        if (!retry) throw error;
        await this.waitForChannelRead(attempt);
      }
    }
    if (!account) return undefined;
    const encoded = Array.isArray(account.data) ? account.data[0] : account.data;
    return getChannelDecoder().decode(Buffer.from(encoded, "base64"));
  }

  private async fetchChannel(network: string, channelId: string): Promise<Channel> {
    for (let attempt = 0; attempt < CHANNEL_READ_ATTEMPTS; attempt += 1) {
      const channel = await this.readChannel(network, channelId);
      if (channel) return channel;
      if (attempt + 1 < CHANNEL_READ_ATTEMPTS) await this.waitForChannelRead(attempt);
    }
    throw new Error(`${BatchError.CHANNEL_STATE}: channel is not visible after confirmation`);
  }

  private async fetchChannelOrClosed(
    network: string,
    channelId: string,
    openSlot: number,
    slotCache: { value?: bigint } = {},
  ): Promise<{ channel: Channel; closed: false } | { channel: undefined; closed: true }> {
    if (Object.prototype.hasOwnProperty.call(this, "fetchChannel")) {
      return { channel: await this.fetchChannel(network, channelId), closed: false };
    }
    const channel = await this.readChannel(network, channelId);
    if (channel) return { channel, closed: false };
    if (await channelPastCloseGate(this.signer, network, openSlot, slotCache)) {
      return { channel: undefined, closed: true };
    }
    return { channel: await this.fetchChannel(network, channelId), closed: false };
  }

  /**
   * Poll until an operation-specific channel postcondition is visible.
   *
   * @param network - Network to read
   * @param channelId - Channel PDA
   * @param predicate - Required postcondition
   * @returns The matching channel, `undefined` for a matching absent account, or `false` on timeout
   */
  private async fetchChannelUntil(
    network: string,
    channelId: string,
    predicate: (channel: Channel | undefined) => boolean,
  ): Promise<Channel | undefined | false> {
    for (let attempt = 0; attempt < CHANNEL_READ_ATTEMPTS; attempt += 1) {
      try {
        const channel = await this.readChannel(network, channelId);
        if (predicate(channel)) return channel;
      } catch {
        /* A lagging backend may reject minContextSlot; retry. */
      }
      if (attempt + 1 < CHANNEL_READ_ATTEMPTS) await this.waitForChannelRead(attempt);
    }
    return false;
  }

  /**
   * Poll a batch atomically from the caller's perspective until its predicate holds.
   *
   * @param network - Network to read
   * @param channelIds - Channel PDAs
   * @param predicate - Required batch postcondition
   * @returns Matching channels, or `undefined` on timeout
   */
  private async fetchChannelsUntil(
    network: string,
    channelIds: readonly string[],
    predicate: (channels: readonly (Channel | undefined)[]) => boolean,
  ): Promise<(Channel | undefined)[] | undefined> {
    for (let attempt = 0; attempt < CHANNEL_READ_ATTEMPTS; attempt += 1) {
      try {
        const channels = await Promise.all(channelIds.map(id => this.readChannel(network, id)));
        if (predicate(channels)) return channels;
      } catch {
        /* Keep transaction identity while the RPC catches up. */
      }
      if (attempt + 1 < CHANNEL_READ_ATTEMPTS) await this.waitForChannelRead(attempt);
    }
    return undefined;
  }

  private rememberSlot(network: string, slot: bigint): void {
    if (slot > (this.confirmationSlots.get(network) ?? 0n))
      this.confirmationSlots.set(network, slot);
  }

  private async waitForChannelRead(attempt: number): Promise<void> {
    await new Promise(resolve =>
      setTimeout(resolve, CHANNEL_READ_INITIAL_BACKOFF_MS * 2 ** attempt),
    );
  }

  private assertRecoveredClaims(
    channels: readonly (Channel | undefined)[],
    prepared: readonly PreparedClaim[],
    requirements: PaymentRequirements,
    allowAbsent = false,
  ): void {
    for (let index = 0; index < prepared.length; index += 1) {
      const channel = channels[index];
      if (!channel) {
        if (allowAbsent) continue;
        throw new Error(BatchError.CHANNEL_STATE);
      }
      const item = prepared[index]!;
      this.assertClaimChannel(
        channel,
        item.claim.channelConfig,
        item.terms,
        requirements,
        ALL_CHANNEL_STATUSES,
      );
    }
  }

  private assertDepositChannel(
    channel: Channel,
    validated: ValidatedDeposit,
    requirements: PaymentRequirements,
  ): void {
    this.assertClaimChannel(
      channel,
      validated.payload.channelConfig,
      validated.terms,
      requirements,
      [ChannelStatus.Open],
    );
    if (channel.deposit !== validated.expectedDeposit) {
      throw new Error(`${BatchError.CHANNEL_STATE}: confirmed deposit mismatch`);
    }
  }

  private assertServerModeProof(
    payload: Extract<BatchPayload, { type: "authorization" | "deposit" }>,
    channelId: string,
    requirements: PaymentRequirements,
    proofBound: ProofAmountBound = "exact",
  ): Promise<void> {
    return checkServerModeProof(payload, channelId, requirements, proofBound);
  }

  private assertClaimChannel(
    channel: Channel,
    config: BatchChannelConfig,
    terms: Pick<BatchTerms, "feePayer" | "withdrawDelay">,
    requirements: PaymentRequirements,
    allowedStatuses: readonly ChannelStatus[],
  ): void {
    const expectedDistributionHash = getChannelDistributionHash([
      { bps: FULL_SPLIT_BPS, recipient: requirements.payTo },
    ]);
    if (
      channel.discriminator !== AccountDiscriminator.Channel ||
      !allowedStatuses.includes(channel.status as ChannelStatus) ||
      channel.payer !== config.payer ||
      channel.payee !== terms.feePayer ||
      channel.rentPayer !== terms.feePayer ||
      channel.authorizedSigner !== config.payerAuthorizer ||
      channel.mint !== requirements.asset ||
      channel.gracePeriod !== terms.withdrawDelay ||
      channel.salt !== BigInt(config.salt) ||
      channel.openSlot !== BigInt(config.openSlot) ||
      channel.distributionHash.length !== expectedDistributionHash.length ||
      channel.distributionHash.some((value, index) => value !== expectedDistributionHash[index])
    ) {
      throw new Error(BatchError.CHANNEL_STATE);
    }
  }

  private async distributeInstruction(
    channelId: string,
    channel: Channel,
    terms: BatchTerms,
    requirements: PaymentRequirements,
  ): Promise<ServerInstruction> {
    return buildDistributeInstruction({
      channelId,
      mint: channel.mint,
      network: requirements.network,
      payee: channel.payee,
      payer: channel.payer,
      rentPayer: channel.rentPayer,
      splits: [{ bps: FULL_SPLIT_BPS, recipient: requirements.payTo }],
      tokenProgram: terms.tokenProgram,
      treasuryOwner: treasuryOwnerOf(this.config, requirements.network),
    });
  }

  private distributionDependencies(): DistributionDependencies {
    return {
      assertClaimChannel: (channel, config, terms, requirements, allowed) =>
        this.assertClaimChannel(channel, config, terms, requirements, allowed),
      channelStorage: this.channelStorage,
      config: this.config,
      confirmedEvidence: (signature, network) => this.confirmedEvidence(signature, network),
      deriveChannelId: (config, feePayer) => this.deriveChannelId(config, feePayer),
      distributeInstruction: (channelId, channel, terms, requirements) =>
        this.distributeInstruction(channelId, channel, terms, requirements),
      fetchChannelOrClosed: (network, channelId, openSlot, slotCache) =>
        this.fetchChannelOrClosed(network, channelId, openSlot, slotCache),
      recovery: this.recovery,
      readChannel: (network, channelId) => this.readChannel(network, channelId),
      reconcileBroadcast: (key, signature, network, payer) =>
        this.reconcileBroadcast(key, signature, network, payer),
      rememberSlot: (network, slot) => this.rememberSlot(network, slot),
      resolveTerms: (config, requirements, binding) =>
        this.resolveTerms(config, requirements, binding),
      submitRedemption: this.submitRedemption.bind(this),
    };
  }

  private sealDependencies(): SealDependencies {
    return {
      assertClaimChannel: (channel, config, terms, requirements, allowed) =>
        this.assertClaimChannel(channel, config, terms as BatchTerms, requirements, allowed),
      attributeClose: this.attributeClose.bind(this),
      deriveChannelId: (config, feePayer) => this.deriveChannelId(config, feePayer),
      distributeInstruction: (channelId, channel, terms, requirements) =>
        this.distributeInstruction(channelId, channel, terms as BatchTerms, requirements),
      fetchChannel: (network, channelId) => this.fetchChannel(network, channelId),
      fetchChannelOrClosed: (network, channelId, openSlot) =>
        this.fetchChannelOrClosed(network, channelId, openSlot),
      nowSeconds: () => Math.floor(Date.now() / 1000),
      recovery: this.recovery,
      reconcileBroadcast: this.reconcileBroadcast.bind(this),
      isDelegatedAuthorizer: bound => isDelegatedAuthorizer(this.delegatedReceiverAuth, bound),
      readBinding: (network, channelId) =>
        readReceiverAuthorizer(
          this.channelStorage,
          this.receiverBindingHistoryReader,
          network,
          channelId,
        ),
      resolveDelegatedIdentity: ctx => resolveDelegatedIdentity(this.delegatedReceiverAuth, ctx),
      resolveTerms: (config, requirements, binding) =>
        this.resolveTerms(config, requirements, binding ?? "requirements"),
      submitRedemption: this.submitRedemption.bind(this),
    };
  }
}
