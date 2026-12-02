import { findAssociatedTokenPda } from "@solana-program/token-2022";
import { address, generateKeyPairSigner, type Signature } from "@solana/kit";
import { InMemoryPendingSettlementStore } from "@x402/core/facilitator";
import type { PaymentPayloadV2, PaymentRequirementsV2, SettleResponse } from "@x402/core/types";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { signBatchVoucher } from "../../src/batch-settlement/client/channel";
import { BatchError } from "../../src/batch-settlement/errors";
import { InMemoryBatchPendingSettlementStore } from "../../src/batch-settlement/facilitator/recovery";
import { BatchSvmScheme } from "../../src/batch-settlement/facilitator/scheme";
import { InMemoryPaymentChannelStorage } from "../../src/payment-channels/storage";
import { prepareRefund } from "../../src/batch-settlement/facilitator/seal";
import type {
  BatchChannelConfig,
  BatchClaimPayload,
  BatchRefundPayload,
  BatchSettlePayload,
} from "../../src/batch-settlement/types";
import { SOLANA_DEVNET_CAIP2, TOKEN_PROGRAM_ADDRESS } from "../../src/constants";
import { USDC_DEVNET_ADDRESS, USDC_MAINNET_ADDRESS } from "../../src/defaultAssets";
import type { Channel } from "../../src/payment-channels/generated/accounts/channel";
import { getChannelDistributionHash } from "../../src/payment-channels/facilitator";
import { ChannelStatus } from "../../src/payment-channels/onchain";
import { OPEN_SLOT_WINDOW } from "../../src/payment-channels/open";

vi.mock("../../src/batch-settlement/facilitator/seal", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/batch-settlement/facilitator/seal")>()),
  prepareRefund: vi.fn(),
}));

const NETWORK = SOLANA_DEVNET_CAIP2;
const MINT = USDC_DEVNET_ADDRESS;
const RECEIVER = USDC_MAINNET_ADDRESS;
const TX = USDC_DEVNET_ADDRESS as Signature;

let payer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let feePayer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let channelId: string;
let channelConfig: BatchChannelConfig;

beforeAll(async () => {
  payer = await generateKeyPairSigner();
  feePayer = await generateKeyPairSigner();
  channelId = USDC_MAINNET_ADDRESS;
  channelConfig = {
    openSlot: 1,
    payer: payer.address,
    payerAuthorizer: payer.address,
    receiver: RECEIVER,
    receiverAuthorizer: RECEIVER,
    salt: "0",
    token: MINT,
    withdrawDelay: 900,
  };
});

function requirements(): PaymentRequirementsV2 {
  return {
    amount: "1000",
    asset: MINT,
    extra: {
      feePayer: feePayer.address,
      receiverAuthorizer: RECEIVER,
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
    closureStartedAt: 0n,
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
    settlement: { payoutWatermark: 0n, settled: 0n },
    status: ChannelStatus.Open,
    version: 1,
    ...overrides,
  };
}

function signer(confirmTransaction = vi.fn().mockResolvedValue(undefined)) {
  return {
    confirmTransaction,
    getAccountInfo: vi.fn(),
    getConfirmedTransaction: vi.fn(() => payoutEvidence()),
    getAddresses: vi.fn(() => [feePayer.address]),
    getLatestBlockhash: vi.fn(),
    getSigner: vi.fn(() => feePayer),
    getSlot: vi.fn(),
    sendTransaction: vi.fn().mockResolvedValue(TX),
    signTransaction: vi.fn().mockResolvedValue("signed"),
    simulateTransaction: vi.fn().mockResolvedValue(undefined),
  };
}

type RecoveryInternals = {
  broadcastDurably: ReturnType<typeof vi.fn>;
  completeOrPending(
    key: string,
    signature: string,
    network: typeof NETWORK,
    payer: string,
  ): Promise<SettleResponse | undefined>;
  deriveChannelId: ReturnType<typeof vi.fn>;
  distributeInstruction: ReturnType<typeof vi.fn>;
  fetchChannel: ReturnType<typeof vi.fn>;
  fetchChannelsUntil: ReturnType<typeof vi.fn>;
  fetchChannelUntil: ReturnType<typeof vi.fn>;
  forgetPending(key: string): Promise<void>;
  readChannel: ReturnType<typeof vi.fn>;
  reconcileBroadcast: ReturnType<typeof vi.fn>;
  resolveTerms: ReturnType<typeof vi.fn>;
  submitRedemption: ReturnType<typeof vi.fn>;
  trackChannel: ReturnType<typeof vi.fn>;
  waitForChannelRead: ReturnType<typeof vi.fn>;
  settleRefund(
    payment: PaymentPayloadV2,
    payload: BatchRefundPayload,
    requirements: PaymentRequirementsV2,
  ): Promise<SettleResponse>;
};

function configure(scheme: BatchSvmScheme): RecoveryInternals {
  const api = scheme as unknown as RecoveryInternals;
  api.resolveTerms = vi.fn().mockResolvedValue({
    feePayer: feePayer.address,
    feePayerSigner: feePayer,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    voucherSigner: "client",
    withdrawDelay: 900,
  });
  api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
  api.trackChannel = vi.fn().mockResolvedValue(undefined);
  api.distributeInstruction = vi.fn().mockResolvedValue({
    accounts: [],
    data: new Uint8Array([7]),
    programAddress: address(RECEIVER),
  });
  return api;
}

async function claimPayload(amount = 1_000n): Promise<BatchClaimPayload> {
  const signed = await signBatchVoucher(payer, {
    channelId,
    expiresAt: 0,
    maxClaimableAmount: amount,
  });
  return {
    claims: [
      {
        channelConfig,
        channelId,
        voucher: {
          channelId,
          expiresAt: 0,
          maxClaimableAmount: amount.toString(),
          signature: signed.signature,
        },
      },
    ],
    type: "claim",
  };
}

function payment(payload: unknown): PaymentPayloadV2 {
  return { accepted: requirements(), payload, x402Version: 2 } as PaymentPayloadV2;
}

describe("batch-settlement outcome recovery", () => {
  it("recovers a completed claim after cleanup without recreating its lifecycle record", async () => {
    const payload = await claimPayload();
    const store = new InMemoryPendingSettlementStore();
    await store.set(`batch:claim:${NETWORK}:${channelId}:1000:completed`, TX);
    for (let attempt = 0; attempt < 2; attempt++) {
      const transport = signer();
      const restarted = new BatchSvmScheme(transport as never, {
        channelStorage: new InMemoryPaymentChannelStorage(),
        pendingSettlementStore: store,
      });
      const api = configure(restarted);
      api.readChannel = vi.fn().mockResolvedValue(undefined);
      api.submitRedemption = vi.fn();
      expect(await restarted.settleClaims(payment(payload), payload, requirements())).toMatchObject(
        {
          success: true,
          transaction: TX,
        },
      );
      expect(api.trackChannel).not.toHaveBeenCalled();
      expect(api.readChannel).not.toHaveBeenCalled();
      expect(transport.getAccountInfo).not.toHaveBeenCalled();
      expect(transport.confirmTransaction).not.toHaveBeenCalled();
      expect(api.submitRedemption).not.toHaveBeenCalled();
      expect(transport.sendTransaction).not.toHaveBeenCalled();
    }
  });

  it("recovers a restart between preparation and broadcast using identical bytes", async () => {
    const store = new InMemoryPendingSettlementStore();
    const key = `batch:claim:${NETWORK}:${channelId}:1000`;
    await store.set(key, TX);
    await store.set(`batch:transaction:${NETWORK}:${TX}:wire`, "original-signed-bytes");
    const transport = signer(vi.fn().mockResolvedValue({ slot: 123n }));
    const restarted = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(restarted);
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 1000n } }));
    api.submitRedemption = vi.fn();
    const payload = await claimPayload();
    expect(await restarted.settleClaims(payment(payload), payload, requirements())).toMatchObject({
      success: true,
      transaction: TX,
    });
    expect(transport.sendTransaction).toHaveBeenCalledExactlyOnceWith(
      "original-signed-bytes",
      NETWORK,
    );
    expect(api.submitRedemption).not.toHaveBeenCalled();
  });

  it("constrains post-confirmation reads to the transaction slot and retries a lagging RPC", async () => {
    const store = new InMemoryPendingSettlementStore();
    const key = `batch:claim:${NETWORK}:${channelId}:1000`;
    await store.set(key, TX);
    const transport = signer(vi.fn().mockResolvedValue({ slot: 321n }));
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.waitForChannelRead = vi.fn();
    const { getChannelEncoder } = await import(
      "../../src/payment-channels/generated/accounts/channel"
    );
    transport.getAccountInfo
      .mockRejectedValueOnce(new Error("Minimum context slot has not been reached"))
      .mockResolvedValue({
        data: [
          Buffer.from(
            getChannelEncoder().encode(
              channel({ settlement: { payoutWatermark: 0n, settled: 1000n } }),
            ),
          ).toString("base64"),
          "base64",
        ],
      });
    const payload = await claimPayload();
    expect(await scheme.settleClaims(payment(payload), payload, requirements())).toMatchObject({
      success: true,
      transaction: TX,
    });
    expect(transport.getAccountInfo).toHaveBeenCalledTimes(2);
    for (const call of transport.getAccountInfo.mock.calls)
      expect(call[2]).toMatchObject({ commitment: "confirmed", minContextSlot: 321n });
  });

  it("keeps unknown transactions pending and never builds replacement bytes", async () => {
    const store = new InMemoryPendingSettlementStore();
    const key = `batch:claim:${NETWORK}:${channelId}:1000`;
    await store.set(key, TX);
    await store.set(`batch:transaction:${NETWORK}:${TX}:wire`, "original-signed-bytes");
    const transport = signer(vi.fn().mockRejectedValue(new Error("history unavailable")));
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.submitRedemption = vi.fn();
    const payload = await claimPayload();
    for (let i = 0; i < 2; i++) {
      expect(await scheme.settleClaims(payment(payload), payload, requirements())).toMatchObject({
        success: false,
        transaction: TX,
        errorReason: "settlement_pending",
      });
    }
    expect(await store.get(key)).toBe(TX);
    expect(api.submitRedemption).not.toHaveBeenCalled();
    expect(new Set(transport.sendTransaction.mock.calls.map(call => call[0]))).toEqual(
      new Set(["original-signed-bytes"]),
    );
  });

  it("retries a stale claim read after confirmation", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = configure(scheme);
    api.readChannel = vi
      .fn()
      .mockResolvedValueOnce(channel())
      .mockResolvedValueOnce(channel())
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } }));
    api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: TX });
    const payload = await claimPayload();

    await expect(
      scheme.settleClaims(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({
      extra: { accepts: [{ channelId, totalClaimed: "1000" }] },
      success: true,
      transaction: TX,
    });
    expect(api.readChannel).toHaveBeenCalledTimes(3);
    expect(api.submitRedemption).toHaveBeenCalledOnce();
  });

  it("recovers a lost claim response after restart and never credits an unrelated watermark", async () => {
    const payload = await claimPayload();
    const key = `batch:claim:${NETWORK}:${channelId}:1000`;
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const confirm = vi.fn().mockResolvedValue(undefined);
    const recovering = new BatchSvmScheme(signer(confirm) as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const recoveryApi = configure(recovering);
    recoveryApi.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } }));
    recoveryApi.submitRedemption = vi.fn();

    const recovered = await recovering.settleClaims(payment(payload), payload, requirements());
    expect(recovered).toMatchObject({ success: true, transaction: TX });
    expect(confirm).toHaveBeenCalledOnce();
    expect(recoveryApi.submitRedemption).not.toHaveBeenCalled();
    expect(await store.get(key)).toBeUndefined();
    expect(await store.get(`${key}:completed`)).toBe(TX);

    const restarted = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const restartedApi = configure(restarted);
    restartedApi.readChannel = vi.fn();
    restartedApi.submitRedemption = vi.fn();
    await expect(
      restarted.settleClaims(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({ extra: {}, success: true, transaction: TX });
    expect(restartedApi.readChannel).not.toHaveBeenCalled();
    expect(restartedApi.submitRedemption).not.toHaveBeenCalled();

    const unrelated = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const unrelatedApi = configure(unrelated);
    unrelatedApi.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 2_000n } }));
    unrelatedApi.submitRedemption = vi.fn();
    const rejected = await unrelated.settleClaims(payment(payload), payload, requirements());
    expect(rejected).toMatchObject({
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
      success: false,
      transaction: "",
    });
    expect(rejected.extra).toEqual({
      channelStates: [
        {
          balance: "10000",
          channelId,
          payoutWatermark: "0",
          status: "open",
          totalClaimed: "2000",
          withdrawRequestedAt: 0,
        },
      ],
    });
    expect(unrelatedApi.submitRedemption).not.toHaveBeenCalled();
  });

  it("coalesces distributions across managers sharing the same reference store", async () => {
    const store = new InMemoryBatchPendingSettlementStore();
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    await store.set(key, TX);
    const transport = signer();
    const first = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const second = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    configure(first);
    configure(second);
    const payload: BatchSettlePayload = {
      type: "settle",
      channels: [{ channelId, channelConfig }],
    };
    const results = await Promise.all(
      [first, second].map(scheme =>
        scheme.settleDistributions(payment(payload), payload, requirements()),
      ),
    );
    expect(results[0]).toEqual(results[1]);
    expect(transport.getConfirmedTransaction).toHaveBeenCalledOnce();
  });

  it("does not delete a successor transaction when an older completion finishes late", async () => {
    const store = new InMemoryBatchPendingSettlementStore();
    await store.set("key", "successor");
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    await api.completeOrPending("key", TX, NETWORK, payer.address);
    expect(await store.get("key")).toBe("successor");
  });

  it("recovers the actual payout after a lost response and restart without changing the request", async () => {
    const payload: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const firstSigner = signer();
    firstSigner.getConfirmedTransaction.mockResolvedValue(await payoutEvidence("200", "1700"));
    const first = new BatchSvmScheme(firstSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(first);
    api.submitRedemption = vi.fn();
    const response = await first.settleDistributions(payment(payload), payload, requirements());
    expect(response).toEqual({
      amount: "1500",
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
        channels: [channelId],
      },
      network: NETWORK,
      payer: "",
      success: true,
      transaction: TX,
    });
    expect(api.submitRedemption).not.toHaveBeenCalled();
    expect(await store.get(key)).toBeUndefined();

    const restarted = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const restartedApi = configure(restarted);
    restartedApi.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 1700n, settled: 1700n } }));
    restartedApi.submitRedemption = vi.fn();
    expect(await restarted.settleDistributions(payment(payload), payload, requirements())).toEqual({
      ...response,
      extra: {
        channels: [channelId],
        channelStates: [
          {
            balance: "10000",
            channelId,
            payoutWatermark: "1700",
            status: "open",
            totalClaimed: "1700",
            withdrawRequestedAt: 0,
          },
        ],
      },
    });
    expect(restartedApi.submitRedemption).not.toHaveBeenCalled();

    // The identical request can legitimately pay a later claim. No permanent
    // request-body cache may suppress it or return the old transaction.
    restartedApi.readChannel.mockResolvedValue(
      channel({ settlement: { payoutWatermark: 1700n, settled: 2200n } }),
    );
    restartedApi.submitRedemption.mockResolvedValue({ ok: true, signature: "second-transaction" });
    const next = await restarted.settleDistributions(payment(payload), payload, requirements());
    expect(next.transaction).toBe("second-transaction");
    expect(restartedApi.submitRedemption).toHaveBeenCalledOnce();
  });

  it("reports the onchain payout watermark of a recovered sweep that a later claim has passed", async () => {
    const payload: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const facilitatorSigner = signer();
    facilitatorSigner.getConfirmedTransaction.mockResolvedValue(
      await payoutEvidence("200", "1200"),
    );
    const scheme = new BatchSvmScheme(facilitatorSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.submitRedemption = vi.fn();
    // The timed-out sweep paid up to 1000; a claim then settled up to 3000.
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 1_000n, settled: 3_000n } }));
    const response = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(response).toMatchObject({ amount: "1000", success: true });
    expect(response.extra?.channelStates).toEqual([
      {
        balance: "10000",
        channelId,
        payoutWatermark: "1000",
        status: "open",
        totalClaimed: "3000",
        withdrawRequestedAt: 0,
      },
    ]);
    expect(api.submitRedemption).not.toHaveBeenCalled();

    // The confirmed sweep does not wait on the optional field.
    await store.set(key, TX);
    await store.delete(`batch:transaction:${NETWORK}:${TX}:result`);
    api.readChannel = vi.fn().mockRejectedValue(new Error("rpc unavailable"));
    const unread = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(unread).toMatchObject({ amount: "1000", success: true, transaction: TX });
    expect(unread.extra).toEqual({ channels: [channelId] });
    expect(await store.get(key)).toBeUndefined();

    // The stored result has no channel states. A caught-up read replays that
    // result with the states just read, and does not broadcast again.
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 3_000n, settled: 3_000n } }));
    api.submitRedemption = vi.fn();
    const refreshed = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(refreshed.transaction).toBe(unread.transaction);
    expect(refreshed.amount).toBe(unread.amount);
    expect(refreshed.extra?.channelStates).toEqual([
      {
        balance: "10000",
        channelId,
        payoutWatermark: "3000",
        status: "open",
        totalClaimed: "3000",
        withdrawRequestedAt: 0,
      },
    ]);
    expect(api.submitRedemption).not.toHaveBeenCalled();
    expect(facilitatorSigner.sendTransaction).not.toHaveBeenCalled();
    expect(JSON.parse((await store.get(`${key}:result`))!)).toEqual(refreshed);

    // Once the channel PDA is later absent onchain, replay reports it as closed
    // and persists the refreshed response.
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const closedReplay = await scheme.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(closedReplay).toEqual({
      ...unread,
      extra: {
        ...unread.extra,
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
    });
    expect(JSON.parse((await store.get(`${key}:result`))!)).toEqual(closedReplay);

    // An unrecognized status byte omits the field the same way.
    await store.set(key, TX);
    await store.delete(`batch:transaction:${NETWORK}:${TX}:result`);
    api.readChannel = vi.fn().mockResolvedValue(
      channel({
        settlement: { payoutWatermark: 1_000n, settled: 3_000n },
        status: 99 as ChannelStatus,
      }),
    );
    const unknown = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(unknown).toMatchObject({ amount: "1000", success: true, transaction: TX });
    expect(unknown.extra).toEqual({ channels: [channelId] });
    expect(await store.get(key)).toBeUndefined();
  });

  it("reports closed channelStates statelessly when a recovered sealed distribute deletes the account", async () => {
    const payload: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    const freshExpectedStates = [
      {
        balance: "10000",
        channelId,
        payoutWatermark: "3000",
        status: "distributed",
        totalClaimed: "3000",
        withdrawRequestedAt: 0,
      },
    ];
    const closedExpectedStates = [
      {
        balance: "0",
        channelId,
        payoutWatermark: "0",
        status: "closed",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
      },
    ];

    // 1. Fresh sealed distribute confirms and deallocates the PDA; a retry after
    // response loss replays the cached success with those pre-broadcast states.
    const freshStore = new InMemoryPendingSettlementStore();
    const freshSigner = signer();
    freshSigner.getConfirmedTransaction.mockResolvedValue(await payoutEvidence("0", "3000"));
    const fresh = new BatchSvmScheme(freshSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: freshStore,
    });
    const freshApi = configure(fresh);
    freshApi.fetchChannel = vi.fn().mockResolvedValue(
      channel({
        settlement: { payoutWatermark: 0n, settled: 3_000n },
        status: ChannelStatus.Sealed,
      }),
    );
    freshApi.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: TX });

    const settled = await fresh.settleDistributions(payment(payload), payload, requirements());
    expect(settled).toMatchObject({ amount: "3000", success: true, transaction: TX });
    expect(settled.extra?.channelStates).toEqual(freshExpectedStates);
    expect(await freshStore.get(`${key}:states`)).toBeUndefined();

    freshApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const replayed = await fresh.settleDistributions(payment(payload), payload, requirements());
    expect(replayed).toEqual(settled);
    expect(freshApi.submitRedemption).toHaveBeenCalledOnce();

    // 2. Timed-out sealed distribute deletes the PDA before recovery: recovery
    // emits status: "closed" with zero extra storage keys, caches it onto the
    // success result, and subsequent retries stop the loop.
    const pendingStore = new InMemoryPendingSettlementStore();
    const pendingSigner = signer();
    pendingSigner.getConfirmedTransaction.mockResolvedValue(await payoutEvidence("0", "3000"));
    const recovering = new BatchSvmScheme(pendingSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: pendingStore,
    });
    const recoveringApi = configure(recovering);
    recoveringApi.fetchChannel = vi.fn().mockResolvedValue(
      channel({
        settlement: { payoutWatermark: 0n, settled: 3_000n },
        status: ChannelStatus.Sealed,
      }),
    );
    recoveringApi.submitRedemption = vi.fn().mockImplementation(async () => {
      await pendingStore.set(key, TX);
      return {
        ok: false as const,
        response: {
          errorReason: "settlement_pending",
          network: NETWORK,
          payer: "",
          success: false,
          transaction: TX,
        },
      };
    });

    const pending = await recovering.settleDistributions(payment(payload), payload, requirements());
    expect(pending).toMatchObject({ errorReason: "settlement_pending", success: false });
    expect(await pendingStore.get(`${key}:states`)).toBeUndefined();

    recoveringApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const recovered = await recovering.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(recovered).toMatchObject({ amount: "3000", success: true, transaction: TX });
    expect(recovered.extra?.channelStates).toEqual(closedExpectedStates);
    expect(await pendingStore.get(key)).toBeUndefined();
    expect(await pendingStore.get(`${key}:states`)).toBeUndefined();

    const replayAfterRecovery = await recovering.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(replayAfterRecovery).toEqual(recovered);
    expect(recoveringApi.submitRedemption).toHaveBeenCalledOnce();
  });

  it("recovers a sealed distribute when the first post-confirmation read errors and replay reads absent", async () => {
    const payload: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    const closedExpectedStates = [
      {
        balance: "0",
        channelId,
        payoutWatermark: "0",
        status: "closed",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
      },
    ];

    // 1. Pending sealed distribute confirms, but the first post-confirmation read
    // errors so the cached response lacks channelStates. On replay, the absent
    // PDA is reported as closed and persisted to `${key}:result`.
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const transport = signer();
    transport.getConfirmedTransaction.mockResolvedValue(await payoutEvidence("0", "3000"));
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.submitRedemption = vi.fn();
    api.readChannel = vi.fn().mockRejectedValue(new Error("rpc unavailable"));

    const first = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(first).toMatchObject({ amount: "3000", success: true, transaction: TX });
    expect(first.extra).toEqual({ channels: [channelId] });
    expect(await store.get(key)).toBeUndefined();

    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const replayed = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(replayed).toMatchObject({ amount: "3000", success: true, transaction: TX });
    expect(replayed.extra?.channelStates).toEqual(closedExpectedStates);
    expect(JSON.parse((await store.get(`${key}:result`))!)).toEqual(replayed);
    expect(api.submitRedemption).not.toHaveBeenCalled();

    const third = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(third).toEqual(replayed);
    expect(api.submitRedemption).not.toHaveBeenCalled();

    // 1b. Without a persisted confirmation slot, a restarted facilitator fails
    // closed and does not infer closed from an unconstrained absent read.
    const unconstrainedStore = new InMemoryPendingSettlementStore();
    await unconstrainedStore.set(`${key}:result`, JSON.stringify(first));
    const unconstrainedScheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: unconstrainedStore,
    });
    const unconstrainedApi = configure(unconstrainedScheme);
    unconstrainedApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const unconstrained = await unconstrainedScheme.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(unconstrained).toEqual(first);
    expect(JSON.parse((await unconstrainedStore.get(`${key}:result`))!)).toEqual(first);

    // 2. When onDistributionConfirmed also failed on the first recovery attempt,
    // retrying finishDistribution refreshes the cached transaction result with
    // closed channelStates instead of returning the stale state-less cache.
    const hookStore = new InMemoryPendingSettlementStore();
    await hookStore.set(key, TX);
    const onDistributionConfirmed = vi
      .fn()
      .mockRejectedValueOnce(new Error("ledger unavailable"))
      .mockResolvedValue(undefined);
    const hookTransport = signer();
    hookTransport.getConfirmedTransaction.mockResolvedValue(await payoutEvidence("0", "3000"));
    const hookScheme = new BatchSvmScheme(hookTransport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      onDistributionConfirmed,
      pendingSettlementStore: hookStore,
    });
    const hookApi = configure(hookScheme);
    hookApi.readChannel = vi.fn().mockRejectedValueOnce(new Error("rpc unavailable"));

    const pending = await hookScheme.settleDistributions(payment(payload), payload, requirements());
    expect(pending).toMatchObject({ errorReason: "settlement_pending", success: false });
    expect(await hookStore.get(key)).toBe(TX);

    hookApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const recovered = await hookScheme.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(recovered).toMatchObject({ amount: "3000", success: true, transaction: TX });
    expect(recovered.extra?.channelStates).toEqual(closedExpectedStates);
    expect(onDistributionConfirmed).toHaveBeenLastCalledWith(recovered, requirements());
    expect(JSON.parse((await hookStore.get(`${key}:result`))!)).toEqual(recovered);
  });

  it("reports closed and live channelStates together when a recovered distribute closed one channel of a batch", async () => {
    const secondChannelId = USDC_DEVNET_ADDRESS;
    const secondConfig: BatchChannelConfig = { ...channelConfig, salt: "2" };
    const mixedPayload: BatchSettlePayload = {
      channels: [
        { channelConfig, channelId },
        { channelConfig: secondConfig, channelId: secondChannelId },
      ],
      type: "settle",
    };
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${[channelId, secondChannelId]
      .sort()
      .join(",")}`;
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const transport = signer();
    transport.getConfirmedTransaction.mockResolvedValue(await payoutEvidence("200", "1700"));
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.deriveChannelId = vi.fn(async (cfg: BatchChannelConfig) =>
      cfg.salt === "2" ? secondChannelId : channelId,
    );
    api.readChannel = vi.fn(async (_network: string, id: string) =>
      id === channelId
        ? undefined
        : channel({
            salt: 2n,
            settlement: { payoutWatermark: 1_700n, settled: 2_200n },
          }),
    );

    const response = await scheme.settleDistributions(
      payment(mixedPayload),
      mixedPayload,
      requirements(),
    );
    expect(response).toMatchObject({ amount: "1500", success: true, transaction: TX });
    expect(response.extra?.channelStates).toEqual([
      {
        balance: "0",
        channelId,
        payoutWatermark: "0",
        status: "closed",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
      },
      {
        balance: "10000",
        channelId: secondChannelId,
        payoutWatermark: "1700",
        status: "open",
        totalClaimed: "2200",
        withdrawRequestedAt: 0,
      },
    ]);
  });

  it("finishes a recovered claim whose channel was closed and deallocated after confirmation", async () => {
    const store = new InMemoryPendingSettlementStore();
    const key = `batch:claim:${NETWORK}:${channelId}:1000`;
    await store.set(key, TX);
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.waitForChannelRead = vi.fn().mockResolvedValue(undefined);
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const payload = await claimPayload(1_000n);

    const response = await scheme.settleClaims(payment(payload), payload, requirements());
    expect(response).toMatchObject({ success: true, transaction: TX });
    expect(await store.get(key)).toBeUndefined();
  });

  it("fresh claim and distribute report closed channelStates only past open_slot + OPEN_SLOT_WINDOW", async () => {
    const secondChannelId = USDC_DEVNET_ADDRESS;
    const secondConfig: BatchChannelConfig = { ...channelConfig, salt: "2" };
    const firstClaim = (await claimPayload(1_000n)).claims[0]!;
    const secondSigned = await signBatchVoucher(payer, {
      channelId: secondChannelId,
      expiresAt: 0,
      maxClaimableAmount: 1_000n,
    });
    const mixedClaim: BatchClaimPayload = {
      claims: [
        firstClaim,
        {
          channelConfig: secondConfig,
          channelId: secondChannelId,
          voucher: {
            channelId: secondChannelId,
            expiresAt: 0,
            maxClaimableAmount: "1000",
            signature: secondSigned.signature,
          },
        },
      ],
      type: "claim",
    };
    const mixedDistribute: BatchSettlePayload = {
      channels: [
        { channelConfig, channelId },
        { channelConfig: secondConfig, channelId: secondChannelId },
      ],
      type: "settle",
    };

    const setup = (slot: bigint | Error) => {
      const transport = signer();
      if (slot instanceof Error) {
        transport.getSlot.mockRejectedValue(slot);
      } else {
        transport.getSlot.mockResolvedValue(slot);
      }
      const scheme = new BatchSvmScheme(transport as never, {
        channelStorage: new InMemoryPaymentChannelStorage(),
      });
      const api = configure(scheme);
      api.waitForChannelRead = vi.fn().mockResolvedValue(undefined);
      api.deriveChannelId = vi.fn(async (cfg: BatchChannelConfig) =>
        cfg.salt === "2" ? secondChannelId : channelId,
      );
      api.readChannel = vi.fn(async (_network: string, id: string) =>
        id === channelId
          ? undefined
          : channel({
              salt: 2n,
              settlement: { payoutWatermark: 0n, settled: 500n },
            }),
      );
      api.submitRedemption = vi.fn();
      return { api, scheme, transport };
    };

    // Past open_slot + OPEN_SLOT_WINDOW -> CHANNEL_STATE resync failure with closed + live states.
    const pastSlot = BigInt(channelConfig.openSlot) + OPEN_SLOT_WINDOW + 1n;
    const expectedStates = [
      {
        balance: "0",
        channelId,
        payoutWatermark: "0",
        status: "closed",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
      },
      {
        balance: "10000",
        channelId: secondChannelId,
        payoutWatermark: "0",
        status: "open",
        totalClaimed: "500",
        withdrawRequestedAt: 0,
      },
    ];
    for (const run of [
      (s: BatchSvmScheme) => s.settle(payment(mixedClaim), requirements()),
      (s: BatchSvmScheme) => s.settle(payment(mixedDistribute), requirements()),
    ]) {
      const { api, scheme, transport } = setup(pastSlot);
      const response = await run(scheme);
      expect(response).toMatchObject({
        errorReason: BatchError.CHANNEL_STATE,
        extra: { channelStates: expectedStates },
        success: false,
      });
      expect(api.submitRedemption).not.toHaveBeenCalled();
      expect(transport.getSlot).toHaveBeenCalledOnce();
    }

    // Inside open_slot + OPEN_SLOT_WINDOW and on getSlot failure -> plain CHANNEL_STATE (no channelStates).
    for (const slot of [
      BigInt(channelConfig.openSlot) + OPEN_SLOT_WINDOW,
      new Error("rpc unavailable"),
    ]) {
      for (const run of [
        (s: BatchSvmScheme) => s.settle(payment(mixedClaim), requirements()),
        (s: BatchSvmScheme) => s.settle(payment(mixedDistribute), requirements()),
      ]) {
        const { api, scheme } = setup(slot);
        const response = await run(scheme);
        expect(response).toMatchObject({
          errorReason: BatchError.CHANNEL_STATE,
          success: false,
        });
        expect(response.extra).toBeUndefined();
        expect(api.submitRedemption).not.toHaveBeenCalled();
      }
    }
  });

  it("waits for transaction metadata instead of estimating payout from a stale snapshot", async () => {
    const transport = signer();
    transport.getConfirmedTransaction
      .mockResolvedValueOnce(null as never)
      .mockRejectedValueOnce(new Error("RPC catching up"))
      .mockResolvedValue(await payoutEvidence("200", "9000"));
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = configure(scheme);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 200n, settled: 1000n } }));
    api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: TX });
    api.waitForChannelRead = vi.fn();
    const payload: BatchSettlePayload = {
      type: "settle",
      channels: [{ channelId, channelConfig }],
    };
    const result = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(result.amount).toBe("8800");
    expect(transport.getConfirmedTransaction).toHaveBeenCalledTimes(3);
  });

  it("retains the distribution when recording its payout fails", async () => {
    const store = new InMemoryPendingSettlementStore();
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    await store.set(key, TX);
    const record = vi
      .fn()
      .mockRejectedValueOnce(new Error("ledger unavailable"))
      .mockResolvedValue(undefined);
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
      onDistributionConfirmed: record,
    });
    configure(scheme);
    const payload: BatchSettlePayload = {
      type: "settle",
      channels: [{ channelId, channelConfig }],
    };
    expect(
      await scheme.settleDistributions(payment(payload), payload, requirements()),
    ).toMatchObject({ success: false, errorReason: "settlement_pending", transaction: TX });
    expect(await store.get(key)).toBe(TX);
    expect(
      await scheme.settleDistributions(payment(payload), payload, requirements()),
    ).toMatchObject({ success: true, transaction: TX, amount: "800" });
    expect(await store.get(key)).toBeUndefined();
  });

  it("recovers request_close after stale reads and remains replayable after cleanup", async () => {
    const payload: BatchRefundPayload = {
      channelConfig,
      transaction: "signed-close",
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const key = `batch:refund:${NETWORK}:${channelId}:signed-close`;
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const recovering = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const recoveryApi = configure(recovering);
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: "signed-close",
      terms: await recoveryApi.resolveTerms(channelConfig, requirements()),
    });
    recoveryApi.readChannel = vi
      .fn()
      .mockResolvedValueOnce(channel())
      .mockResolvedValue(channel({ closureStartedAt: 20n, status: ChannelStatus.Closing }));

    await expect(
      recoveryApi.settleRefund(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({
      extra: { channelState: { withdrawRequestedAt: 20 } },
      success: true,
      transaction: TX,
    });
    expect(recoveryApi.readChannel).toHaveBeenCalledTimes(2);

    const completedReplay = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const completedReplayApi = configure(completedReplay);
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: "signed-close",
      terms: await completedReplayApi.resolveTerms(channelConfig, requirements()),
    });
    completedReplayApi.readChannel = vi
      .fn()
      .mockResolvedValueOnce(channel())
      .mockResolvedValue(channel({ closureStartedAt: 20n, status: ChannelStatus.Closing }));
    await expect(
      completedReplayApi.settleRefund(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({ extra: {}, success: true, transaction: TX });
    expect(completedReplayApi.readChannel).toHaveBeenCalledTimes(2);

    const restarted = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const restartedApi = configure(restarted);
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: "signed-close",
      terms: await restartedApi.resolveTerms(channelConfig, requirements()),
    });
    restartedApi.readChannel = vi.fn().mockResolvedValue(undefined);
    await expect(
      restartedApi.settleRefund(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({
      extra: {},
      success: true,
      transaction: TX,
    });
  });

  it("retains exact transaction identity when recovered postconditions are still stale", async () => {
    const claim = await claimPayload();
    const distribute: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const refund: BatchRefundPayload = {
      channelConfig,
      transaction: "signed-close",
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const store = new InMemoryPendingSettlementStore();
    await store.set(`batch:claim:${NETWORK}:${channelId}:1000`, TX);
    await store.set(`batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`, TX);
    await store.set(`batch:refund:${NETWORK}:${channelId}:signed-close`, TX);
    const transport = signer();
    transport.getConfirmedTransaction.mockResolvedValue(null as never);
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.waitForChannelRead = vi.fn();
    api.reconcileBroadcast = vi.fn().mockResolvedValue({
      ok: true,

      signature: TX,
    });
    api.fetchChannelsUntil = vi.fn().mockResolvedValue(undefined);
    api.fetchChannelUntil = vi.fn().mockResolvedValue(false);
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: "signed-close",
      terms: await api.resolveTerms(channelConfig, requirements()),
    });

    await expect(scheme.settleClaims(payment(claim), claim, requirements())).resolves.toMatchObject(
      {
        errorReason: "settlement_pending",
        transaction: TX,
      },
    );
    await expect(
      scheme.settleDistributions(payment(distribute), distribute, requirements()),
    ).resolves.toMatchObject({ errorReason: "settlement_pending", transaction: TX });
    await expect(api.settleRefund(payment(refund), refund, requirements())).resolves.toMatchObject({
      errorReason: "settlement_pending",
      transaction: TX,
    });
  });

  it("propagates terminal reconciliation responses for every recovered operation", async () => {
    const claim = await claimPayload();
    const distribute: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const refund: BatchRefundPayload = {
      channelConfig,
      transaction: "signed-close",
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const store = new InMemoryPendingSettlementStore();
    await store.set(`batch:claim:${NETWORK}:${channelId}:1000`, TX);
    await store.set(`batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`, TX);
    await store.set(`batch:refund:${NETWORK}:${channelId}:signed-close`, TX);
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    const failure = {
      errorReason: "transaction_failed",
      network: NETWORK,
      success: false,
      transaction: TX,
    } as SettleResponse;
    api.reconcileBroadcast = vi.fn().mockResolvedValue({ ok: false, response: failure });
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: "signed-close",
      terms: await api.resolveTerms(channelConfig, requirements()),
    });

    await expect(scheme.settleClaims(payment(claim), claim, requirements())).resolves.toBe(failure);
    await expect(
      scheme.settleDistributions(payment(distribute), distribute, requirements()),
    ).resolves.toBe(failure);
    await expect(api.settleRefund(payment(refund), refund, requirements())).resolves.toBe(failure);
  });

  it("handles a concurrent completion race without rebuilding or rebroadcasting", async () => {
    const claim = await claimPayload();
    const distribute: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const refund: BatchRefundPayload = {
      channelConfig,
      transaction: "signed-close",
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = configure(scheme);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValueOnce(channel())
      .mockResolvedValueOnce(channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } }))
      .mockResolvedValueOnce(channel());
    api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, replayed: true, signature: TX });
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: "signed-close",
      terms: await api.resolveTerms(channelConfig, requirements()),
    });
    api.broadcastDurably = vi.fn().mockResolvedValue({ ok: true, replayed: true, signature: TX });

    await expect(scheme.settleClaims(payment(claim), claim, requirements())).resolves.toMatchObject(
      {
        extra: {},
        transaction: TX,
      },
    );
    await expect(
      scheme.settleDistributions(payment(distribute), distribute, requirements()),
    ).resolves.toMatchObject({ amount: "800", extra: {}, transaction: TX });
    await expect(api.settleRefund(payment(refund), refund, requirements())).resolves.toMatchObject({
      extra: {},
      transaction: TX,
    });
  });

  it("returns pending when completion storage fails and bounds postcondition polling", async () => {
    const store = {
      delete: vi.fn().mockRejectedValue(new Error("delete unavailable")),
      get: vi.fn().mockResolvedValue(undefined),
      set: vi.fn().mockRejectedValue(new Error("write unavailable")),
    };
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    await expect(api.completeOrPending("key", TX, NETWORK, payer.address)).resolves.toMatchObject({
      errorReason: "settlement_pending",
      transaction: TX,
    });
    await expect(api.forgetPending("key")).resolves.toBeUndefined();

    api.readChannel = vi.fn().mockResolvedValue(channel());
    api.waitForChannelRead = vi.fn().mockResolvedValue(undefined);
    await expect(api.fetchChannelUntil(NETWORK, channelId, () => false)).resolves.toBe(false);
    await expect(
      api.fetchChannelsUntil(NETWORK, [channelId], () => false),
    ).resolves.toBeUndefined();
    expect(api.waitForChannelRead).toHaveBeenCalledTimes(8);
  });
});

async function payoutEvidence(before = "200", after = "1000") {
  const [recipient] = await findAssociatedTokenPda({
    mint: address(MINT),
    owner: address(RECEIVER),
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const [escrow] = await findAssociatedTokenPda({
    mint: address(MINT),
    owner: address(channelId),
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const token = (accountIndex: number, owner: string, amount: string) => ({
    accountIndex,
    mint: MINT,
    owner,
    uiTokenAmount: { amount },
  });
  return {
    slot: 100n,
    transaction: { message: { accountKeys: [recipient, escrow] } },
    meta: {
      err: null,
      preTokenBalances: [token(0, RECEIVER, before), token(1, channelId, "9800")],
      postTokenBalances: [token(0, RECEIVER, after), token(1, channelId, "9000")],
    },
  };
}
