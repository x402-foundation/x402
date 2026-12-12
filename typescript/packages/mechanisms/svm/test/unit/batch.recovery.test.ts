import { findAssociatedTokenPda } from "@solana-program/token-2022";
import { address, generateKeyPairSigner, type Signature } from "@solana/kit";
import { InMemoryPendingSettlementStore } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { buildRequestCloseTransaction } from "../../src/payment-channels/close";
import { signBatchVoucher } from "../../src/batch-settlement/client/channel";
import { BatchError } from "../../src/batch-settlement/errors";
import {
  BatchRecovery,
  InMemoryBatchPendingSettlementStore,
  InMemoryDuplicateSettlementStore,
} from "../../src/batch-settlement/facilitator/recovery";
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
let signedClose: string;

beforeAll(async () => {
  payer = await generateKeyPairSigner();
  feePayer = await generateKeyPairSigner();
  channelId = USDC_MAINNET_ADDRESS;
  signedClose = await buildRequestCloseTransaction({
    payer,
    channelId,
    feePayer: feePayer.address,
    blockhash: { blockhash: MINT, lastValidBlockHeight: 1n },
  });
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

function requirements(): PaymentRequirements {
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
  recovery: BatchRecovery;
  deriveChannelId: ReturnType<typeof vi.fn>;
  distributeInstruction: ReturnType<typeof vi.fn>;
  fetchChannel: ReturnType<typeof vi.fn>;
  fetchChannelsUntil: ReturnType<typeof vi.fn>;
  fetchChannelUntil: ReturnType<typeof vi.fn>;
  readChannel: ReturnType<typeof vi.fn>;
  reconcileBroadcast: ReturnType<typeof vi.fn>;
  resolveTerms: ReturnType<typeof vi.fn>;
  submitRedemption: ReturnType<typeof vi.fn>;
  trackChannel: ReturnType<typeof vi.fn>;
  waitForChannelRead: ReturnType<typeof vi.fn>;
  settleRefund(
    payment: PaymentPayload,
    payload: BatchRefundPayload,
    requirements: PaymentRequirements,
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

function payment(payload: unknown): PaymentPayload {
  return { accepted: requirements(), payload, x402Version: 2 } as PaymentPayload;
}

describe("batch-settlement outcome recovery", () => {
  it("ignores old completed markers and reports closed channels without recreating records", async () => {
    const payload = await claimPayload();
    const store = new InMemoryPendingSettlementStore();
    const key = `batch:claim:${NETWORK}:${channelId}:1000`;
    await store.set(`${key}:completed`, TX);
    // The previous worker stopped after writing completion but before pending cleanup.
    await store.set(key, TX);
    await store.set(`batch:transaction:${NETWORK}:${TX}:wire`, "old-signed-bytes");
    for (let attempt = 0; attempt < 2; attempt++) {
      const transport = signer();
      transport.getSlot.mockResolvedValue(OPEN_SLOT_WINDOW + 1000n);
      const restarted = new BatchSvmScheme(transport as never, {
        channelStorage: new InMemoryPaymentChannelStorage(),
        pendingSettlementStore: store,
      });
      const api = configure(restarted);
      api.readChannel = vi.fn().mockResolvedValue(undefined);
      api.submitRedemption = vi.fn();
      expect(await restarted.settleClaims(payment(payload), payload, requirements())).toMatchObject(
        {
          success: false,
          errorReason: BatchError.CHANNEL_STATE,
          extra: { channelStates: [{ channelId, status: "closed" }] },
        },
      );
      expect(await store.get(key)).toBeUndefined();
      expect(await store.get(`batch:transaction:${NETWORK}:${TX}:wire`)).toBeUndefined();
      expect(api.trackChannel).not.toHaveBeenCalled();
      expect(api.readChannel).toHaveBeenCalledOnce();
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
    expect(await store.get(`${key}:completed`)).toBeUndefined();

    const restarted = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const restartedApi = configure(restarted);
    restartedApi.readChannel = recoveryApi.readChannel.mockClear();
    restartedApi.submitRedemption = vi.fn();
    await expect(
      restarted.settleClaims(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({
      success: false,
      transaction: "",
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
      extra: { channelStates: [{ channelId, totalClaimed: "1000" }] },
    });
    expect(restartedApi.readChannel).toHaveBeenCalledOnce();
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

  it("rejects a concurrent retry of an unresolved distribution across replicas", async () => {
    const store = new InMemoryBatchPendingSettlementStore();
    const key = `batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`;
    await store.set(key, TX);
    const transport = signer();
    const duplicateSettlementStore = new InMemoryDuplicateSettlementStore();
    const first = new BatchSvmScheme(transport as never, {
      duplicateSettlementStore,
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const second = new BatchSvmScheme(transport as never, {
      duplicateSettlementStore,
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
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ success: true, transaction: TX }),
        expect.objectContaining({ success: false, errorReason: "duplicate_settlement" }),
      ]),
    );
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
    await api.recovery.forget("key", TX, NETWORK);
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
    expect(
      await restarted.settleDistributions(payment(payload), payload, requirements()),
    ).toMatchObject({
      success: false,
      transaction: "",
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
      extra: {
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
    api.readChannel = vi.fn().mockRejectedValue(new Error("rpc unavailable"));
    const unread = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(unread).toMatchObject({ amount: "1000", success: true, transaction: TX });
    expect(unread.extra).toEqual({ channels: [channelId] });
    expect(await store.get(key)).toBeUndefined();

    // A caught-up read reports current states without claiming credit for a past sweep.
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 3_000n, settled: 3_000n } }));
    api.submitRedemption = vi.fn();
    const refreshed = await scheme.settleDistributions(payment(payload), payload, requirements());
    expect(refreshed).toMatchObject({
      success: false,
      transaction: "",
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    });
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
    expect(await store.get(`${key}:result`)).toBeUndefined();
    facilitatorSigner.getSlot.mockResolvedValue(OPEN_SLOT_WINDOW + 1000n);
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const closedReplay = await scheme.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(closedReplay).toMatchObject({
      success: false,
      errorReason: BatchError.CHANNEL_STATE,
      extra: { channelStates: [{ channelId, status: "closed" }] },
    });

    // An unrecognized status byte omits the field the same way.
    await store.set(key, TX);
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
    // response loss resyncs closed channels from the chain.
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

    Reflect.deleteProperty(freshApi, "fetchChannel");
    freshSigner.getSlot.mockResolvedValue(OPEN_SLOT_WINDOW + 1000n);
    freshApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const replayed = await fresh.settleDistributions(payment(payload), payload, requirements());
    expect(replayed).toMatchObject({
      success: false,
      errorReason: BatchError.CHANNEL_STATE,
      extra: { channelStates: closedExpectedStates },
    });
    expect(freshApi.submitRedemption).toHaveBeenCalledOnce();

    // 2. Timed-out sealed distribute deletes the PDA before recovery: recovery
    // emits status "closed" without any completed result cache.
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

    Reflect.deleteProperty(recoveringApi, "fetchChannel");
    pendingSigner.getSlot.mockResolvedValue(OPEN_SLOT_WINDOW + 1000n);
    const replayAfterRecovery = await recovering.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(replayAfterRecovery).toMatchObject({
      success: false,
      errorReason: BatchError.CHANNEL_STATE,
      extra: { channelStates: closedExpectedStates },
    });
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

    // A retry after the ledger was unavailable must recover the actual receiver amount.
    const payouts = new InMemoryPendingSettlementStore();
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
      payoutStore: payouts,
    });
    const hookApi = configure(hookScheme);
    hookApi.readChannel = vi.fn().mockRejectedValueOnce(new Error("rpc unavailable"));

    const pending = await hookScheme.settleDistributions(payment(payload), payload, requirements());
    expect(pending).toMatchObject({ errorReason: "settlement_pending", success: false });
    expect(await hookStore.get(key)).toBeUndefined();
    expect(await payouts.get(`${key}:payout`)).toBeDefined();

    hookApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const recovered = await hookScheme.settleDistributions(
      payment(payload),
      payload,
      requirements(),
    );
    expect(recovered).toMatchObject({ amount: "3000", success: true, transaction: TX });
    expect(recovered.extra?.channelStates).toEqual(closedExpectedStates);
    expect(onDistributionConfirmed).toHaveBeenLastCalledWith(recovered, requirements());
    expect(await payouts.get(`${key}:payout`)).toBeUndefined();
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
    expect(await store.get(key)).toBeUndefined();
    expect(
      await scheme.settleDistributions(payment(payload), payload, requirements()),
    ).toMatchObject({ success: true, transaction: TX, amount: "800" });
    expect(await store.get(key)).toBeUndefined();
  });

  it("uses the same pending identity for signature variants of one request_close message", async () => {
    const store = new InMemoryPendingSettlementStore();
    const transport = signer(
      vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(undefined),
    );
    const scheme = new BatchSvmScheme(transport as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const api = configure(scheme);
    api.fetchChannel = vi.fn().mockResolvedValue(channel());
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ closureStartedAt: 20n, status: ChannelStatus.Closing }));
    // Replace only the fee payer slot, preserving the payer's signature and message.
    const bytes = Buffer.from(signedClose, "base64");
    bytes.fill(1, 1, 65);
    const variant = bytes.toString("base64");
    transport.signTransaction.mockResolvedValue(variant);
    const terms = await api.resolveTerms(channelConfig, requirements());
    const settle = (transaction: string) => {
      vi.mocked(prepareRefund).mockResolvedValue({
        channelId,
        requestClose: transaction,
        cumulative: 1000n,
        terms,
      });
      const refund: BatchRefundPayload = {
        type: "refund",
        channelConfig,
        transaction,
        voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
      };
      return api.settleRefund(payment(refund), refund, requirements());
    };
    const timeout = await settle(signedClose);
    expect(timeout.errorReason).toBe("settlement_pending");
    expect(Object.keys(store.entriesSnapshot())).toHaveLength(1);
    const confirmed = await settle(variant);
    expect(confirmed).toMatchObject({ success: true, transaction: timeout.transaction });
    expect(transport.signTransaction).toHaveBeenCalledOnce();
    expect(transport.sendTransaction.mock.calls).toEqual([
      [variant, NETWORK],
      [variant, NETWORK],
    ]);
    expect(store.entriesSnapshot()).toEqual({});
  });

  it("recovers request_close after stale reads once, then rejects the closing state", async () => {
    const payload: BatchRefundPayload = {
      channelConfig,
      transaction: signedClose,
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const key = `batch:refund:${NETWORK}:${channelId}:${signedClose}`;
    const store = new InMemoryPendingSettlementStore();
    await store.set(key, TX);
    const recovering = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: store,
    });
    const recoveryApi = configure(recovering);
    vi.mocked(prepareRefund).mockResolvedValue({
      channelId,
      requestClose: signedClose,
      cumulative: 1000n,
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
      requestClose: signedClose,
      cumulative: 1000n,
      terms: await completedReplayApi.resolveTerms(channelConfig, requirements()),
    });
    completedReplayApi.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ closureStartedAt: 20n, status: ChannelStatus.Closing }));
    await expect(
      completedReplayApi.settleRefund(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({
      errorReason: BatchError.CLOSE_STATE,
      success: false,
      transaction: "",
    });
    expect(completedReplayApi.readChannel).toHaveBeenCalledOnce();
  });

  it("finishes confirmed claims and refunds on stale reads but waits for missing payout evidence", async () => {
    const claim = await claimPayload();
    const distribute: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const refund: BatchRefundPayload = {
      channelConfig,
      transaction: signedClose,
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const store = new InMemoryPendingSettlementStore();
    await store.set(`batch:claim:${NETWORK}:${channelId}:1000`, TX);
    await store.set(`batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`, TX);
    await store.set(`batch:refund:${NETWORK}:${channelId}:${signedClose}`, TX);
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
      requestClose: signedClose,
      cumulative: 1000n,
      terms: await api.resolveTerms(channelConfig, requirements()),
    });

    await expect(scheme.settleClaims(payment(claim), claim, requirements())).resolves.toMatchObject(
      {
        success: true,
        transaction: TX,
      },
    );
    await expect(
      scheme.settleDistributions(payment(distribute), distribute, requirements()),
    ).resolves.toMatchObject({ errorReason: "settlement_pending", transaction: TX });
    await expect(api.settleRefund(payment(refund), refund, requirements())).resolves.toMatchObject({
      success: true,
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
      transaction: signedClose,
      type: "refund",
      voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1000", signature: "signature" },
    };
    const store = new InMemoryPendingSettlementStore();
    await store.set(`batch:claim:${NETWORK}:${channelId}:1000`, TX);
    await store.set(`batch:distribute:${NETWORK}:${MINT}:${RECEIVER}:${channelId}`, TX);
    await store.set(`batch:refund:${NETWORK}:${channelId}:${signedClose}`, TX);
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
      requestClose: signedClose,
      cumulative: 1000n,
      terms: await api.resolveTerms(channelConfig, requirements()),
    });

    await expect(scheme.settleClaims(payment(claim), claim, requirements())).resolves.toBe(failure);
    await expect(
      scheme.settleDistributions(payment(distribute), distribute, requirements()),
    ).resolves.toBe(failure);
    await expect(api.settleRefund(payment(refund), refund, requirements())).resolves.toBe(failure);
  });

  it("does not overlap payout evidence reads with a newer distribution on the same channels", async () => {
    const payload: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const duplicateSettlementStore = new InMemoryDuplicateSettlementStore();
    const config = {
      duplicateSettlementStore,
      channelStorage: new InMemoryPaymentChannelStorage(),
    };
    let resume!: () => void;
    const paused = new Promise<void>(resolve => (resume = resolve));
    let reached!: () => void;
    const evidence = new Promise<void>(resolve => (reached = resolve));
    const transport = signer();
    transport.getConfirmedTransaction.mockImplementation(async () => {
      reached();
      await paused;
      return payoutEvidence();
    });
    const first = new BatchSvmScheme(transport as never, config);
    const second = new BatchSvmScheme(signer() as never, config);
    const original = configure(first);
    const next = configure(second);
    for (const [api, settled] of [
      [original, 1000n],
      [next, 2000n],
    ] as const) {
      api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: TX });
      api.fetchChannel = vi
        .fn()
        .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled } }));
    }
    const run = first.settleDistributions(payment(payload), payload, requirements());
    await evidence;
    const duplicate = await second.settleDistributions(payment(payload), payload, requirements());
    resume();
    expect(duplicate).toMatchObject({
      success: false,
      errorReason: "duplicate_settlement",
      transaction: "",
    });
    expect(next.submitRedemption).not.toHaveBeenCalled();
    await expect(run).resolves.toMatchObject({ success: true });
    await expect(
      second.settleDistributions(payment(payload), payload, requirements()),
    ).resolves.toMatchObject({ success: true });
    expect(next.submitRedemption).toHaveBeenCalledOnce();
  });

  it("keeps undelivered payouts until deletion succeeds, ignoring old completed results", async () => {
    const store = new InMemoryPendingSettlementStore();
    const key = "batch:seal:test";
    const response = { transaction: TX, network: NETWORK, success: true, amount: "950" };
    await store.set(`${key}:result`, JSON.stringify(response));
    const record = vi.fn().mockResolvedValue(undefined);
    const recovery = new BatchRecovery({
      payoutStore: store,
      pendingSettlementStore: store,
      onDistributionConfirmed: record,
    });
    expect(await recovery.retryPayout(key, requirements())).toBeUndefined();
    expect(record).not.toHaveBeenCalled();
    vi.spyOn(store, "delete").mockRejectedValueOnce(new Error("delete failed"));
    await expect(
      recovery.deliver(key, requirements(), response, { recovered: false }),
    ).resolves.toMatchObject({
      success: false,
      errorReason: "settlement_pending",
      transaction: TX,
    });
    expect(await store.get(`${key}:payout`)).toBeDefined();
    await expect(recovery.retryPayout(key, requirements())).resolves.toEqual(response);
    expect(await store.get(`${key}:payout`)).toBeUndefined();
    expect(await recovery.retryPayout(key, requirements())).toBeUndefined();
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("retains a confirmed signature when delivery reservation is unavailable", async () => {
    const store = new InMemoryPendingSettlementStore();
    const record = vi.fn();
    const recovery = new BatchRecovery({
      pendingSettlementStore: store,
      onDistributionConfirmed: record,
      duplicateSettlementStore: {
        reserve: vi.fn().mockRejectedValue(new Error("unavailable")),
        release: vi.fn(),
      },
    });
    await expect(
      recovery.deliver(
        "key",
        requirements(),
        { success: true, network: NETWORK, transaction: TX },
        { recovered: false },
      ),
    ).resolves.toMatchObject({ errorReason: "settlement_pending", transaction: TX });
    expect(await store.get("key")).toBe(TX);
    expect(record).not.toHaveBeenCalled();
  });

  it("reserves each distribution watermark independently, keeping a stable pending key", async () => {
    const payload: BatchSettlePayload = {
      channels: [{ channelConfig, channelId }],
      type: "settle",
    };
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = configure(scheme);
    api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: TX });
    for (const settled of [1_000n, 2_000n]) {
      api.fetchChannel = vi
        .fn()
        .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled } }));
      await scheme.settleDistributions(payment(payload), payload, requirements());
    }
    const [a, b] = api.submitRedemption.mock.calls;
    expect(a![3]).toBe(b![3]);
    expect(a![5]).toBe(`${a![3]}:pass:${channelId}:1000`);
    expect(b![5]).toBe(`${a![3]}:pass:${channelId}:2000`);
  });

  it("reports a failed pending write with the transaction identity and bounds postcondition polling", async () => {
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
    await expect(
      api.recovery.record(
        "key",
        { signature: TX, wire: "private" },
        NETWORK,
        payer.address,
        "timeout",
      ),
    ).resolves.toMatchObject({
      errorReason: "transaction_failed",
      transaction: TX,
    });
    store.get.mockResolvedValue(TX);
    await expect(api.recovery.forget("key", TX, NETWORK)).rejects.toThrow("delete unavailable");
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
