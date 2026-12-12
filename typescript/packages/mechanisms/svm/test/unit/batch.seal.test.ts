import { address, generateKeyPairSigner, type Signature } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import type { PaymentRequirements, SettleResponse } from "@x402/core/types";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { signCloseAuthorization } from "../../src/batch-settlement/closeAuthorization";
import { BatchError } from "../../src/batch-settlement/errors";
import { CHANNEL_READ_ATTEMPTS } from "../../src/batch-settlement/facilitator/constants";
import { InMemoryBatchPendingSettlementStore } from "../../src/batch-settlement/facilitator/recovery";
import { InMemoryPaymentChannelStorage } from "../../src/payment-channels/storage";
import { BatchSvmScheme } from "../../src/batch-settlement/facilitator/scheme";
import { encodeReceiverBindingMemo } from "../../src/batch-settlement/receiverBinding";
import {
  isBatchFacilitatorPayload,
  type BatchChannelConfig,
  type BatchSealPayload,
} from "../../src/batch-settlement/types";
import { SOLANA_DEVNET_CAIP2, TOKEN_PROGRAM_ADDRESS } from "../../src/constants";
import { USDC_DEVNET_ADDRESS, USDC_MAINNET_ADDRESS } from "../../src/defaultAssets";
import type { Channel } from "../../src/payment-channels/generated/accounts/channel";
import { getChannelDistributionHash } from "../../src/payment-channels/facilitator";
import { ChannelStatus } from "../../src/payment-channels/onchain";
import {
  buildOpenPaymentChannelTransaction,
  OPEN_SLOT_WINDOW,
} from "../../src/payment-channels/open";
import { signVoucher } from "../../src/payment-channels/voucher";
import type { FacilitatorConfirmedTransaction } from "../../src/signer";

const NETWORK = SOLANA_DEVNET_CAIP2;
const MINT = USDC_DEVNET_ADDRESS;
const RECEIVER = USDC_MAINNET_ADDRESS;
const SIGNATURE = USDC_DEVNET_ADDRESS as Signature;
const NOW = 1_800_000_000;

let payer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let feePayer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let authorizer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let channelId: string;
let channelConfig: BatchChannelConfig;
// The voucher of the latest close payload built, which the default attribution reads.
let closeCumulative: bigint;

beforeAll(async () => {
  payer = await generateKeyPairSigner();
  feePayer = await generateKeyPairSigner();
  authorizer = await generateKeyPairSigner();
  const open = await buildOpenPaymentChannelTransaction({
    authorizedSigner: payer.address,
    bindingMemo: encodeReceiverBindingMemo(authorizer.address),
    blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 0n },
    deposit: 10_000n,
    feePayer: feePayer.address,
    gracePeriod: 900,
    mint: MINT,
    openSlot: 1n,
    payee: feePayer.address,
    payer,
    recipients: [{ bps: 10_000, recipient: RECEIVER }],
    salt: 0n,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  channelId = open.channelId;
  channelConfig = {
    openSlot: 1,
    payer: payer.address,
    payerAuthorizer: payer.address,
    receiver: RECEIVER,
    receiverAuthorizer: authorizer.address,
    salt: "0",
    token: MINT,
    withdrawDelay: 900,
  };
});

function requirements(): PaymentRequirements {
  return {
    amount: "1000",
    asset: MINT,
    extra: {
      feePayer: feePayer.address,
      receiverAuthorizer: authorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    },
    maxTimeoutSeconds: 300,
    network: NETWORK,
    payTo: RECEIVER,
    scheme: "batch-settlement",
  };
}

function channel(overrides: Partial<Channel> = {}): Channel {
  return {
    authorizedSigner: address(payer.address),
    bump: 1,
    closureStartedAt: BigInt(NOW - 60),
    deposit: 10_000n,
    discriminator: 1,
    distributionHash: getChannelDistributionHash([{ bps: 10_000, recipient: RECEIVER }]),
    gracePeriod: 900,
    mint: address(MINT),
    openSlot: 1n,
    payee: address(feePayer.address),
    payer: address(payer.address),
    payerWithdrawnAt: 0n,
    rentPayer: address(feePayer.address),
    salt: 0n,
    settlement: { payoutWatermark: 500n, settled: 1_000n },
    status: ChannelStatus.Closing,
    version: 1,
    ...overrides,
  };
}

function signer(confirmed?: () => FacilitatorConfirmedTransaction | null) {
  return {
    getConfirmedTransaction: vi.fn(async () => confirmed?.() ?? null),
    confirmTransaction: vi.fn().mockResolvedValue(undefined),
    getAccountInfo: vi.fn().mockResolvedValue({ owner: TOKEN_PROGRAM_ADDRESS }),
    getAddresses: vi.fn(() => [feePayer.address]),
    getLatestBlockhash: vi.fn(),
    getSigner: vi.fn(() => feePayer),
    getSlot: vi.fn(),
    sendTransaction: vi.fn().mockResolvedValue(SIGNATURE),
    signTransaction: vi.fn().mockResolvedValue("signed"),
    simulateTransaction: vi.fn().mockResolvedValue(undefined),
  };
}

type Internals = {
  resolveTerms: ReturnType<typeof vi.fn>;
  deriveChannelId: ReturnType<typeof vi.fn>;
  fetchChannel: ReturnType<typeof vi.fn>;
  readChannel: ReturnType<typeof vi.fn>;
  distributeInstruction: ReturnType<typeof vi.fn>;
  submitRedemption: ReturnType<typeof vi.fn>;
  reconcileBroadcast: ReturnType<typeof vi.fn>;
  attributeClose: ReturnType<typeof vi.fn>;
  waitForChannelRead: ReturnType<typeof vi.fn>;
  sealDependencies(): { nowSeconds(): number };
};

async function sealPayload(cumulative: bigint, overrides: Partial<BatchSealPayload> = {}) {
  closeCumulative = cumulative;
  const signature = await signVoucher(payer, {
    channelId,
    cumulativeAmount: cumulative,
    expiresAt: 0n,
  });
  const closeAuthorization = await signCloseAuthorization(authorizer, {
    channelId,
    feePayer: feePayer.address,
    maxClaimableAmount: cumulative,
    network: NETWORK,
    validBefore: NOW + 120,
    voucherExpiresAt: 0n,
  });
  const payload: BatchSealPayload = {
    channelConfig,
    channelId,
    closeAuthorization,
    type: "seal",
    voucher: { channelId, expiresAt: 0, maxClaimableAmount: cumulative.toString(), signature },
    ...overrides,
  };
  return payload;
}

/**
 * Facilitator whose chain reads are stubbed and whose clock is pinned.
 *
 * @param options - Binding seed and live channel
 * @param options.live - The channel account the facilitator reads
 * @param options.bound - Whether the receiver authorizer was bound at deposit
 * @param options.confirmed - Confirmed close transaction the signer reports; closes are then
 * attributed from it, otherwise from the channel read before the close
 * @returns The scheme and its stubbed internals
 */
async function facilitator(
  options: {
    live?: Channel;
    bound?: boolean;
    confirmed?: () => FacilitatorConfirmedTransaction | null;
    onDistributionConfirmed?: ReturnType<typeof vi.fn>;
    pendingSettlementStore?: InMemoryBatchPendingSettlementStore;
  } = {},
) {
  const pending = options.pendingSettlementStore ?? new InMemoryBatchPendingSettlementStore();
  const live = options.live ?? channel();
  const store = new InMemoryPaymentChannelStorage();
  if (options.bound ?? true) {
    await store.recordOpen({
      callerIdentity: "",
      channelId,
      expiresAt: 0,
      lastActivityAt: Date.now(),
      network: NETWORK,
      payTo: RECEIVER,
      receiverAuthorizer: authorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
  }
  const scheme = new BatchSvmScheme(signer(options.confirmed) as never, {
    channelStorage: store,
    onDistributionConfirmed: options.onDistributionConfirmed,
    pendingSettlementStore: pending,
  });
  const api = scheme as unknown as Internals;
  api.resolveTerms = vi.fn().mockResolvedValue({
    feePayer: feePayer.address,
    feePayerSigner: feePayer,
    receiverAuthorizer: authorizer.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    voucherSigner: "client",
    withdrawDelay: 900,
  });
  api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
  api.fetchChannel = vi.fn().mockResolvedValue(live);
  api.readChannel = vi.fn().mockResolvedValue(undefined);
  api.distributeInstruction = vi.fn().mockResolvedValue({
    accounts: [],
    data: new Uint8Array([9]),
    programAddress: address(RECEIVER),
  });
  api.submitRedemption = vi.fn(async (_feePayer, _network, _instructions, key: string) => {
    // A broadcast stays recorded under its key until its close is completed.
    await pending.set(key, SIGNATURE);
    return { ok: true, replayed: false, signature: SIGNATURE };
  });
  if (options.confirmed) {
    api.waitForChannelRead = vi.fn().mockResolvedValue(undefined);
  } else {
    api.attributeClose = vi.fn(async () => ({
      paidToReceiver: closeCumulative - live.settlement.payoutWatermark,
      refundedToPayer: live.deposit - closeCumulative,
    }));
  }
  const original = api.sealDependencies.bind(scheme);
  api.sealDependencies = () => ({ ...original(), nowSeconds: () => NOW });
  return { api, pending, scheme, store };
}

const settle = (scheme: BatchSvmScheme, payload: BatchSealPayload) =>
  scheme.settle({ accepted: requirements(), payload, x402Version: 2 } as never, requirements());

describe("batch-settlement seal", () => {
  it("accepts only a well-formed seal payload", async () => {
    const payload = await sealPayload(3_000n);
    expect(isBatchFacilitatorPayload(payload)).toBe(true);
    expect(isBatchFacilitatorPayload({ ...payload, closeAuthorization: undefined })).toBe(true);
    expect(isBatchFacilitatorPayload({ ...payload, voucher: undefined })).toBe(false);
    expect(
      isBatchFacilitatorPayload({
        ...payload,
        closeAuthorization: { signature: "x", validBefore: 0 },
      }),
    ).toBe(false);
  });

  it("applies the final voucher with settle_and_seal and a sealed distribute in one transaction", async () => {
    const record = vi.fn().mockResolvedValue(undefined);
    const { api, scheme } = await facilitator({ onDistributionConfirmed: record });
    const response = await settle(scheme, await sealPayload(3_000n));
    expect(response).toMatchObject({
      // 3000 settled less the 500 already paid out reaches the receiver now.
      amount: "2500",
      extra: {
        channelState: {
          balance: "10000",
          channelId,
          totalClaimed: "3000",
          withdrawRequestedAt: 0,
        },
        paidToReceiver: "2500",
      },
      payer: payer.address,
      success: true,
      transaction: SIGNATURE,
    });
    const [feePayerArg, network, instructions, key] = api.submitRedemption.mock.calls[0]!;
    expect(feePayerArg).toBe(feePayer.address);
    expect(network).toBe(NETWORK);
    // Ed25519 precompile, settle_and_seal, distribute.
    expect(instructions).toHaveLength(3);
    expect(key).toBe(`batch:seal:${NETWORK}:${channelId}:3000`);
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith(response, requirements());
    expect(api.readChannel).not.toHaveBeenCalled();

    // The same close replays from the recorded result without a second broadcast.
    await expect(settle(scheme, await sealPayload(3_000n))).resolves.toMatchObject({
      amount: "2500",
      success: true,
    });
    expect(api.submitRedemption).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledOnce();
  });

  it("retries payout recording from the durable seal result without rebroadcasting", async () => {
    const record = vi
      .fn()
      .mockRejectedValueOnce(new Error("ledger unavailable"))
      .mockResolvedValue(undefined);
    const { api, scheme } = await facilitator({ onDistributionConfirmed: record });
    const payload = await sealPayload(3_000n);

    await expect(settle(scheme, payload)).resolves.toMatchObject({
      errorReason: "settlement_pending",
      success: false,
      transaction: SIGNATURE,
    });
    await expect(settle(scheme, payload)).resolves.toMatchObject({
      amount: "2500",
      success: true,
      transaction: SIGNATURE,
    });
    expect(api.submitRedemption).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledTimes(2);
    await expect(settle(scheme, payload)).resolves.toMatchObject({ success: true });
    expect(record).toHaveBeenCalledTimes(2);
  });

  it.each([
    { intent: "seal", fail: false },
    { intent: "refund", fail: false },
    { intent: "seal", fail: true },
    { intent: "refund", fail: true },
  ] as const)(
    "coalesces overlapping $intent accounting across schemes (callback failure: $fail)",
    async ({ intent, fail }) => {
      const pendingSettlementStore = new InMemoryBatchPendingSettlementStore();
      let release!: () => void;
      const accounting = new Promise<void>(resolve => (release = resolve));
      let entered!: () => void;
      const callbackEntered = new Promise<void>(resolve => (entered = resolve));
      const record = vi.fn(async () => {
        entered();
        await accounting;
        if (fail) throw new Error("ledger unavailable");
      });
      const options = {
        live:
          intent === "refund"
            ? channel({ closureStartedAt: 0n, status: ChannelStatus.Open })
            : channel(),
        onDistributionConfirmed: record,
        pendingSettlementStore,
      };
      const first = await facilitator(options);
      const second = await facilitator(options);
      const payment = {
        accepted: requirements(),
        payload: { ...(await sealPayload(3_000n)), type: intent },
        x402Version: 2,
      } as never;
      const original = first.scheme.settle(payment, requirements());
      await callbackEntered;

      // Start a retry from another scheme while the original callback is blocked.
      let read!: () => void;
      const replayRead = new Promise<void>(resolve => (read = resolve));
      const get = pendingSettlementStore.get.bind(pendingSettlementStore);
      vi.spyOn(pendingSettlementStore, "get").mockImplementation(async key => {
        const result = await get(key);
        if (key === `batch:${intent}:${NETWORK}:${channelId}:3000:result`) read();
        return result;
      });
      let finished = false;
      const overlapping = Promise.all([
        original,
        second.scheme.settle(payment, requirements()).then(response => {
          finished = true;
          return response;
        }),
      ]);
      await replayRead;
      await new Promise<void>(resolve => setImmediate(resolve));
      const callsWhilePending = record.mock.calls.length;
      const finishedBeforeAccounting = finished;
      release();
      const responses = await overlapping;

      expect(callsWhilePending).toBe(1);
      expect(finishedBeforeAccounting).toBe(false);
      expect(responses[0]).toEqual(responses[1]);
      expect(responses[0]).toMatchObject(
        fail
          ? { errorReason: "settlement_pending", success: false, transaction: SIGNATURE }
          : { amount: intent === "refund" ? "7000" : "2500", success: true },
      );
      expect(first.api.submitRedemption).toHaveBeenCalledOnce();
      expect(second.api.submitRedemption).not.toHaveBeenCalled();

      // A new scheme can retry a failed callback, or skip one durably recorded.
      record.mockResolvedValue(undefined);
      const restarted = await facilitator(options);
      const recovered = await restarted.scheme.settle(payment, requirements());
      expect(recovered).toMatchObject({
        amount: intent === "refund" ? "7000" : "2500",
        extra: { paidToReceiver: "2500" },
        success: true,
        transaction: SIGNATURE,
      });
      expect(record).toHaveBeenCalledTimes(fail ? 2 : 1);
      expect(record).toHaveBeenLastCalledWith({ ...recovered, amount: "2500" }, requirements());
      expect(restarted.api.submitRedemption).not.toHaveBeenCalled();
      await expect(restarted.scheme.settle(payment, requirements())).resolves.toEqual(recovered);
      expect(record).toHaveBeenCalledTimes(fail ? 2 : 1);
    },
  );

  it("seals at the current watermark without a precompile when the voucher equals settled", async () => {
    const { api, scheme } = await facilitator();
    const response = await settle(scheme, await sealPayload(1_000n));
    expect(response).toMatchObject({ amount: "500", success: true });
    expect(api.submitRedemption.mock.calls[0]![2]).toHaveLength(2);
  });

  it("refuses channels that are not closing or whose grace period has elapsed", async () => {
    const open = await facilitator({
      live: channel({ closureStartedAt: 0n, status: ChannelStatus.Open }),
    });
    await expect(settle(open.scheme, await sealPayload(3_000n))).resolves.toMatchObject({
      errorReason: BatchError.CLOSE_STATE,
      success: false,
    });
    const late = await facilitator({ live: channel({ closureStartedAt: BigInt(NOW - 900) }) });
    await expect(settle(late.scheme, await sealPayload(3_000n))).resolves.toMatchObject({
      errorReason: BatchError.CLOSE_STATE,
      success: false,
    });
    const behind = await facilitator();
    await expect(settle(behind.scheme, await sealPayload(999n))).resolves.toMatchObject({
      errorReason: BatchError.CLOSE_STATE,
      success: false,
    });
    const above = await facilitator();
    await expect(settle(above.scheme, await sealPayload(10_001n))).resolves.toMatchObject({
      errorReason: BatchError.CLOSE_STATE,
      success: false,
    });
    expect(open.api.submitRedemption).not.toHaveBeenCalled();
  });

  it("answers a voucher below settled with the closing channel state and no broadcast", async () => {
    const { api, scheme } = await facilitator();
    const response = await settle(scheme, await sealPayload(999n));
    expect(response).toMatchObject({
      errorReason: BatchError.CLOSE_STATE,
      payer: payer.address,
      success: false,
      transaction: "",
    });
    expect(response.extra).toEqual({
      channelStates: [
        {
          balance: "10000",
          channelId,
          payoutWatermark: "500",
          status: "closing",
          totalClaimed: "1000",
          withdrawRequestedAt: NOW - 60,
        },
      ],
    });
    expect(api.submitRedemption).not.toHaveBeenCalled();
  });

  it.each([
    ["open", ChannelStatus.Open],
    ["sealed", ChannelStatus.Sealed],
    ["distributed", ChannelStatus.Distributed],
  ])("answers a seal of a channel that is %s with that state", async (expected, status) => {
    const { api, scheme } = await facilitator({
      live: channel({
        closureStartedAt: 0n,
        settlement: { payoutWatermark: 3_000n, settled: 3_000n },
        status,
      }),
    });
    const response = await settle(scheme, await sealPayload(3_000n));
    expect(response).toMatchObject({
      errorMessage: `seal applies only to a Closing channel; observed status ${ChannelStatus[status]}`,
      errorReason: BatchError.CLOSE_STATE,
      payer: payer.address,
      success: false,
      transaction: "",
    });
    expect(response.extra).toEqual({
      channelStates: [
        {
          balance: "10000",
          channelId,
          payoutWatermark: "3000",
          status: expected,
          totalClaimed: "3000",
          withdrawRequestedAt: 0,
        },
      ],
    });
    expect(api.submitRedemption).not.toHaveBeenCalled();
  });

  it("rejects a channel that does not match the configuration before revealing its state", async () => {
    const { scheme } = await facilitator({
      live: channel({ payer: address(authorizer.address), status: ChannelStatus.Sealed }),
    });
    const response = await settle(scheme, await sealPayload(3_000n));
    expect(response).toMatchObject({ errorReason: BatchError.CHANNEL_STATE, success: false });
    expect(response.errorReason).not.toBe(BatchError.CLOSE_STATE);
    expect(response.extra).toBeUndefined();
  });

  it("authenticates the server through the receiver authorizer bound at deposit", async () => {
    const payload = await sealPayload(3_000n);
    const missing = await facilitator();
    await expect(
      missing.scheme.settle(
        {
          accepted: requirements(),
          payload: { ...payload, closeAuthorization: undefined },
          x402Version: 2,
        },
        requirements(),
      ),
    ).resolves.toMatchObject({ errorReason: BatchError.CLOSE_AUTHORIZATION, success: false });

    const forged = await facilitator();
    const impostor = await generateKeyPairSigner();
    const forgedAuthorization = await signCloseAuthorization(impostor, {
      channelId,
      feePayer: feePayer.address,
      maxClaimableAmount: 3_000n,
      network: NETWORK,
      validBefore: NOW + 120,
      voucherExpiresAt: 0n,
    });
    await expect(
      settle(forged.scheme, { ...payload, closeAuthorization: forgedAuthorization }),
    ).resolves.toMatchObject({ errorReason: BatchError.CLOSE_AUTHORIZATION, success: false });

    // A payer replaying an older voucher cannot freeze the watermark low: the
    // authorization binds the exact final amount.
    const stale = await facilitator();
    const older = await sealPayload(2_000n);
    await expect(
      settle(stale.scheme, { ...older, closeAuthorization: payload.closeAuthorization }),
    ).resolves.toMatchObject({ errorReason: BatchError.CLOSE_AUTHORIZATION, success: false });

    // No stored binding: fail closed.
    const unbound = await facilitator({ bound: false });
    await expect(settle(unbound.scheme, payload)).resolves.toMatchObject({
      errorReason: BatchError.RECEIVER_BINDING_UNAVAILABLE,
      success: false,
    });

    // A key other than the binding cannot authorize, even when validly signed.
    const rebound = await facilitator({ bound: false });
    await rebound.store.recordOpen({
      callerIdentity: "",
      channelId,
      expiresAt: 0,
      lastActivityAt: Date.now(),
      network: NETWORK,
      payTo: RECEIVER,
      receiverAuthorizer: payer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    await expect(settle(rebound.scheme, payload)).resolves.toMatchObject({
      errorReason: BatchError.RECEIVER_AUTHORIZER_MISMATCH,
      success: false,
    });
    expect(missing.api.submitRedemption).not.toHaveBeenCalled();
    expect(forged.api.submitRedemption).not.toHaveBeenCalled();
    expect(stale.api.submitRedemption).not.toHaveBeenCalled();
    expect(unbound.api.submitRedemption).not.toHaveBeenCalled();
  });

  it("refunds an open channel cooperatively with the server-authorized voucher", async () => {
    const open = channel({ closureStartedAt: 0n, status: ChannelStatus.Open });
    const refund = async (
      cumulative: bigint,
      onDistributionConfirmed?: ReturnType<typeof vi.fn>,
    ) => {
      const { closeAuthorization, voucher } = await sealPayload(cumulative);
      const { api, scheme } = await facilitator({ live: open, onDistributionConfirmed });
      const payment = {
        accepted: requirements(),
        payload: { channelConfig, closeAuthorization, type: "refund", voucher },
        x402Version: 2,
      } as never;
      const response = await scheme.settle(payment, requirements());
      return { api, payment, response, scheme };
    };

    const record = vi.fn().mockResolvedValue(undefined);
    const above = await refund(3_000n, record);
    expect(above.response).toMatchObject({
      amount: "7000",
      extra: {
        channelState: { channelId, withdrawRequestedAt: 0 },
        paidToReceiver: "2500",
      },
      success: true,
      transaction: SIGNATURE,
    });
    expect(record).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith({ ...above.response, amount: "2500" }, requirements());
    // Voucher bounds and closing-state reads before the broadcast; none after it.
    expect(above.api.readChannel).toHaveBeenCalledTimes(2);
    const [, , instructions, key] = above.api.submitRedemption.mock.calls[0]!;
    expect(instructions).toHaveLength(3);
    expect(key).toBe(`batch:refund:${NETWORK}:${channelId}:3000`);
    await expect(above.scheme.settle(above.payment, requirements())).resolves.toEqual(
      above.response,
    );
    expect(above.api.submitRedemption).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledOnce();

    // At the watermark the channel seals without a voucher precompile.
    const equal = await refund(1_000n);
    expect(equal.response).toMatchObject({ amount: "9000", success: true });
    expect(equal.api.submitRedemption.mock.calls[0]![2]).toHaveLength(2);

    // A closing channel cannot be refunded cooperatively through the seal path.
    const { closeAuthorization, voucher } = await sealPayload(3_000n);
    const closing = await facilitator();
    closing.api.readChannel = vi.fn().mockResolvedValue(undefined);
    closing.api.fetchChannel = vi.fn().mockResolvedValue(channel());
    const closingResponse = await closing.scheme.settle(
      {
        accepted: requirements(),
        payload: { channelConfig, closeAuthorization, type: "refund", voucher },
        x402Version: 2,
      } as never,
      requirements(),
    );
    expect(closingResponse).toMatchObject({
      errorMessage: `${BatchError.CLOSE_STATE}: ${channelId} is already closing`,
      errorReason: BatchError.CLOSE_STATE,
      success: false,
    });
    expect(closingResponse.extra).toBeUndefined();
  });

  it("recovers refund recording with the receiver amount without rebroadcasting", async () => {
    const record = vi
      .fn()
      .mockRejectedValueOnce(new Error("ledger unavailable"))
      .mockResolvedValue(undefined);
    const { api, scheme } = await facilitator({
      live: channel({ closureStartedAt: 0n, status: ChannelStatus.Open }),
      onDistributionConfirmed: record,
    });
    const { closeAuthorization, voucher } = await sealPayload(3_000n);
    const payment = {
      accepted: requirements(),
      payload: { channelConfig, closeAuthorization, type: "refund", voucher },
      x402Version: 2,
    } as never;

    await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
      errorReason: "settlement_pending",
      success: false,
      transaction: SIGNATURE,
    });
    const recovered = await scheme.settle(payment, requirements());
    expect(recovered).toMatchObject({
      amount: "7000",
      extra: { paidToReceiver: "2500" },
      success: true,
      transaction: SIGNATURE,
    });
    expect(record).toHaveBeenLastCalledWith({ ...recovered, amount: "2500" }, requirements());
    expect(record).toHaveBeenCalledTimes(2);
    expect(api.submitRedemption).toHaveBeenCalledOnce();
    await expect(scheme.settle(payment, requirements())).resolves.toEqual(recovered);
    expect(record).toHaveBeenCalledTimes(2);
  });

  describe("attributes a fresh close from its confirmed transaction", () => {
    const openChannel = () => channel({ closureStartedAt: 0n, status: ChannelStatus.Open });

    // A confirmed close that paid the receiver 2000 and returned 7000 to the payer.
    async function closeEvidence(): Promise<FacilitatorConfirmedTransaction> {
      const ata = async (owner: string) => {
        const [account] = await findAssociatedTokenPda({
          mint: address(MINT),
          owner: address(owner),
          tokenProgram: address(TOKEN_PROGRAM_ADDRESS),
        });
        return account;
      };
      const balance = (accountIndex: number, owner: string, amount: string) => ({
        accountIndex,
        mint: MINT,
        owner,
        uiTokenAmount: { amount },
      });
      return {
        slot: 100,
        meta: {
          err: null,
          preTokenBalances: [balance(0, RECEIVER, "200"), balance(1, payer.address, "50")],
          postTokenBalances: [balance(0, RECEIVER, "2200"), balance(1, payer.address, "7050")],
        },
        transaction: { message: { accountKeys: [await ata(RECEIVER), await ata(payer.address)] } },
      };
    }

    const closeCase = async (intent: "seal" | "refund") => {
      return {
        key: `batch:${intent}:${NETWORK}:${channelId}:3000`,
        live: intent === "refund" ? openChannel() : channel(),
        payment: {
          accepted: requirements(),
          payload: { ...(await sealPayload(3_000n)), type: intent },
          x402Version: 2,
        } as never,
      };
    };

    const stored = async (pending: InMemoryBatchPendingSettlementStore, key: string) => {
      const record = await pending.get(`${key}:result`);
      return record === undefined ? undefined : (JSON.parse(record) as SettleResponse);
    };

    it.each(["seal", "refund"] as const)(
      "pays and records a fresh %s from the confirmed transaction when a sweep moved the payout watermark after the channel read",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        const evidence = await closeEvidence();
        const record = vi
          .fn()
          .mockRejectedValueOnce(new Error("ledger unavailable"))
          .mockResolvedValue(undefined);
        const { api, pending, scheme } = await facilitator({
          confirmed: () => evidence,
          live,
          onDistributionConfirmed: record,
        });
        const wantAmount = intent === "seal" ? "2000" : "7000";

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          errorReason: "settlement_pending",
          success: false,
        });
        await expect(stored(pending, key)).resolves.toMatchObject({
          amount: wantAmount,
          extra: { paidToReceiver: "2000" },
        });

        const recovered = await scheme.settle(payment, requirements());
        expect(recovered).toMatchObject({
          amount: wantAmount,
          extra: { paidToReceiver: "2000" },
          success: true,
        });
        expect(record).toHaveBeenCalledTimes(2);
        for (const [response] of record.mock.calls) expect(response.amount).toBe("2000");
        expect(api.submitRedemption).toHaveBeenCalledOnce();
      },
    );

    it.each(["seal", "refund"] as const)(
      "reports the deposit and refund of a fresh %s from the confirmed transaction when a top-up raised the deposit after the channel read",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        const evidence = await closeEvidence();
        evidence.meta!.postTokenBalances = [
          evidence.meta!.postTokenBalances![0]!,
          { ...evidence.meta!.postTokenBalances![1]!, uiTokenAmount: { amount: "12050" } },
        ];
        const record = vi
          .fn()
          .mockRejectedValueOnce(new Error("ledger unavailable"))
          .mockResolvedValue(undefined);
        const { pending, scheme } = await facilitator({
          confirmed: () => evidence,
          live,
          onDistributionConfirmed: record,
        });
        const wantAmount = intent === "seal" ? "2000" : "12000";

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          errorReason: "settlement_pending",
          success: false,
        });
        await expect(stored(pending, key)).resolves.toMatchObject({
          amount: wantAmount,
          extra: { channelState: { balance: "15000" } },
        });

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          amount: wantAmount,
          extra: { channelState: { balance: "15000" }, paidToReceiver: "2000" },
          success: true,
        });
        expect(record).toHaveBeenCalledTimes(2);
      },
    );

    it.each(["seal", "refund"] as const)(
      "keeps a fresh %s pending while its transaction metadata is not visible and attributes it from the transaction on retry",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        let evidence: FacilitatorConfirmedTransaction | null = {
          slot: 100,
          meta: null,
          transaction: { message: { accountKeys: [] } },
        };
        const confirmed = vi.fn(() => evidence);
        const record = vi.fn().mockResolvedValue(undefined);
        const { api, pending, scheme } = await facilitator({
          confirmed,
          live,
          onDistributionConfirmed: record,
        });

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          errorReason: "settlement_pending",
          success: false,
          transaction: SIGNATURE,
        });
        expect(confirmed).toHaveBeenCalledTimes(CHANNEL_READ_ATTEMPTS);
        expect(record).not.toHaveBeenCalled();
        expect(await pending.get(key)).toBe(SIGNATURE);
        expect(await pending.get(`${key}:result`)).toBeUndefined();

        evidence = await closeEvidence();
        api.fetchChannel.mockRejectedValue(new Error("the closed channel is not read"));
        api.reconcileBroadcast = vi.fn().mockResolvedValue({
          ok: true,
          replayed: false,
          signature: SIGNATURE,
        });
        const recovered = await scheme.settle(payment, requirements());
        expect(recovered).toMatchObject({ extra: { paidToReceiver: "2000" }, success: true });
        expect(record).toHaveBeenCalledOnce();
        expect(record.mock.calls[0]![0].amount).toBe("2000");
        expect(api.submitRedemption).toHaveBeenCalledOnce();
        expect(await pending.get(key)).toBeUndefined();
      },
    );

    it.each(["seal", "refund"] as const)(
      "fails a fresh %s whose confirmed transaction cannot attribute the payout, without reporting one",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        const evidence = await closeEvidence();
        evidence.transaction.message.accountKeys = evidence.transaction.message.accountKeys.slice(
          0,
          1,
        );
        const record = vi.fn().mockResolvedValue(undefined);
        const { pending, scheme } = await facilitator({
          confirmed: () => evidence,
          live,
          onDistributionConfirmed: record,
        });

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          errorReason: BatchError.PAYOUT_ATTRIBUTION_AMBIGUOUS,
          success: false,
          transaction: SIGNATURE,
        });
        expect(record).not.toHaveBeenCalled();
        expect(await pending.get(key)).toBeUndefined();
        expect(await pending.get(`${key}:result`)).toBeUndefined();
      },
    );

    it.each(["seal", "refund"] as const)(
      "keeps a confirmed %s pending with its signature when its result cannot be stored, and finishes it from the transaction on retry",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        const evidence = await closeEvidence();
        const pendingSettlementStore = new InMemoryBatchPendingSettlementStore();
        const set = pendingSettlementStore.set.bind(pendingSettlementStore);
        let failed = false;
        vi.spyOn(pendingSettlementStore, "set").mockImplementation(async (name, value) => {
          if (name === `${key}:result` && !failed) {
            failed = true;
            throw new Error("store unavailable");
          }
          return set(name, value);
        });
        const record = vi.fn().mockResolvedValue(undefined);
        const { api, scheme } = await facilitator({
          confirmed: () => evidence,
          live,
          onDistributionConfirmed: record,
          pendingSettlementStore,
        });
        const wantAmount = intent === "seal" ? "2000" : "7000";

        // The payout landed: answer pending with its signature, not a bare failure.
        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          errorMessage: expect.stringContaining("store unavailable"),
          errorReason: "settlement_pending",
          success: false,
          transaction: SIGNATURE,
        });
        expect(record).not.toHaveBeenCalled();

        api.fetchChannel.mockRejectedValue(new Error("the closed channel is not read"));
        const recovered = await scheme.settle(payment, requirements());
        expect(recovered).toMatchObject({
          amount: wantAmount,
          extra: { paidToReceiver: "2000" },
          success: true,
          transaction: SIGNATURE,
        });
        expect(record).toHaveBeenCalledOnce();
        expect(record).toHaveBeenCalledWith({ ...recovered, amount: "2000" }, requirements());
        expect(api.submitRedemption).toHaveBeenCalledOnce();
        await expect(scheme.settle(payment, requirements())).resolves.toEqual(recovered);
        expect(record).toHaveBeenCalledOnce();
      },
    );

    it.each(["seal", "refund"] as const)(
      "finishes a %s completed before its result was stored from the confirmed transaction",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        const evidence = await closeEvidence();
        const pendingSettlementStore = new InMemoryBatchPendingSettlementStore();
        // The process stopped after completing the close and before storing its result.
        await pendingSettlementStore.set(`${key}:completed`, SIGNATURE);
        const record = vi.fn().mockResolvedValue(undefined);
        const { api, scheme } = await facilitator({
          confirmed: () => evidence,
          live,
          onDistributionConfirmed: record,
          pendingSettlementStore,
        });
        api.fetchChannel.mockRejectedValue(new Error("the closed channel is not read"));

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          amount: intent === "seal" ? "2000" : "7000",
          extra: { paidToReceiver: "2000" },
          success: true,
          transaction: SIGNATURE,
        });
        expect(record).toHaveBeenCalledOnce();
        expect(api.submitRedemption).not.toHaveBeenCalled();
        expect(await stored(pendingSettlementStore, key)).toMatchObject({
          extra: { paidToReceiver: "2000" },
        });
      },
    );

    it.each(["seal", "refund"] as const)(
      "keeps a recorded %s recoverable after a retry names a receiver its transaction did not pay",
      async intent => {
        const { key, live, payment } = await closeCase(intent);
        const evidence = await closeEvidence();
        const pendingSettlementStore = new InMemoryBatchPendingSettlementStore();
        // The process stopped after broadcasting the close and before completing it.
        await pendingSettlementStore.set(key, SIGNATURE);
        const record = vi.fn().mockResolvedValue(undefined);
        const { api, scheme } = await facilitator({
          confirmed: () => evidence,
          live,
          onDistributionConfirmed: record,
          pendingSettlementStore,
        });
        api.fetchChannel.mockRejectedValue(new Error("the closed channel is not read"));

        const elsewhere = { ...requirements(), payTo: authorizer.address };
        const misdirected = {
          accepted: elsewhere,
          payload: {
            ...(await sealPayload(3_000n)),
            channelConfig: { ...channelConfig, receiver: authorizer.address },
            type: intent,
          },
          x402Version: 2,
        } as never;
        await expect(scheme.settle(misdirected, elsewhere)).resolves.toMatchObject({
          errorReason: BatchError.PAYOUT_ATTRIBUTION_AMBIGUOUS,
          success: false,
          transaction: SIGNATURE,
        });
        expect(record).not.toHaveBeenCalled();

        await expect(scheme.settle(payment, requirements())).resolves.toMatchObject({
          extra: { paidToReceiver: "2000" },
          success: true,
          transaction: SIGNATURE,
        });
        expect(record).toHaveBeenCalledOnce();
        expect(record).toHaveBeenCalledWith(expect.anything(), requirements());
        expect(api.submitRedemption).not.toHaveBeenCalled();
      },
    );
  });

  it("rejects a claim against a closing channel with the dedicated code", async () => {
    const { scheme } = await facilitator();
    const signature = await signVoucher(payer, {
      channelId,
      cumulativeAmount: 3_000n,
      expiresAt: 0n,
    });
    const response = await scheme.settle(
      {
        accepted: requirements(),
        payload: {
          claims: [
            {
              channelConfig,
              channelId,
              voucher: { channelId, expiresAt: 0, maxClaimableAmount: "3000", signature },
            },
          ],
          type: "claim",
        },
        x402Version: 2,
      } as never,
      requirements(),
    );
    expect(response).toMatchObject({ errorReason: BatchError.CHANNEL_CLOSING, success: false });
  });

  it("fresh seal reports closed channelState only past open_slot + OPEN_SLOT_WINDOW and keeps refund plain", async () => {
    const setupAbsent = async (slot: bigint) => {
      const transport = signer();
      transport.getSlot.mockResolvedValue(slot);
      const store = new InMemoryPaymentChannelStorage();
      await store.recordOpen({
        callerIdentity: "",
        channelId,
        expiresAt: 0,
        lastActivityAt: Date.now(),
        network: NETWORK,
        payTo: RECEIVER,
        receiverAuthorizer: authorizer.address,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      const scheme = new BatchSvmScheme(transport as never, { channelStorage: store });
      const api = scheme as unknown as Internals;
      api.resolveTerms = vi.fn().mockResolvedValue({
        feePayer: feePayer.address,
        feePayerSigner: feePayer,
        receiverAuthorizer: authorizer.address,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        voucherSigner: "client",
        withdrawDelay: 900,
      });
      api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
      api.readChannel = vi.fn().mockResolvedValue(undefined);
      api.waitForChannelRead = vi.fn().mockResolvedValue(undefined);
      api.submitRedemption = vi.fn();
      const original = api.sealDependencies.bind(scheme);
      api.sealDependencies = () => ({ ...original(), nowSeconds: () => NOW });
      return { api, scheme };
    };

    const payload = await sealPayload(3_000n);
    const pastSlot = BigInt(channelConfig.openSlot) + OPEN_SLOT_WINDOW + 1n;
    const past = await setupAbsent(pastSlot);
    const pastResponse = await settle(past.scheme, payload);
    expect(pastResponse).toMatchObject({
      errorReason: BatchError.CHANNEL_STATE,
      extra: {
        channelStates: [
          {
            balance: "0",
            channelId,
            payoutWatermark: "0",
            status: "closed",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
          },
        ],
      },
      payer: payer.address,
      success: false,
    });
    expect(past.api.submitRedemption).not.toHaveBeenCalled();

    const inside = await setupAbsent(BigInt(channelConfig.openSlot) + OPEN_SLOT_WINDOW);
    const insideResponse = await settle(inside.scheme, payload);
    expect(insideResponse).toMatchObject({
      errorReason: BatchError.CHANNEL_STATE,
      success: false,
    });
    expect(insideResponse.extra).toBeUndefined();

    // Client-initiated refund past the close gate remains a plain CHANNEL_STATE error.
    const refundCase = await setupAbsent(pastSlot);
    const refundResponse = await refundCase.scheme.settle(
      {
        accepted: requirements(),
        payload: {
          channelConfig,
          closeAuthorization: payload.closeAuthorization,
          type: "refund",
          voucher: payload.voucher,
        },
        x402Version: 2,
      } as never,
      requirements(),
    );
    expect(refundResponse).toMatchObject({
      errorReason: BatchError.CHANNEL_STATE,
      success: false,
    });
    expect(refundResponse.extra).toBeUndefined();
  });
});
