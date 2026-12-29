import { findAssociatedTokenPda } from "@solana-program/token-2022";
import { address, generateKeyPairSigner, type Signature } from "@solana/kit";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { settlementAtaReader } from "./helpers/tokenAccount";

import { signBatchAuthorization } from "../../src/batch-settlement/authorization";
import {
  buildDepositPayload,
  buildRefundPayload,
  signBatchVoucher,
} from "../../src/batch-settlement/client/channel";
import { BatchError } from "../../src/batch-settlement/errors";
import { InMemoryPaymentChannelStorage } from "../../src/payment-channels/storage";
import { MAX_CHANNELS_PER_SETTLE_TX } from "../../src/batch-settlement/facilitator/constants";
import {
  completeStates,
  distributedSnapshot,
  redemptionSnapshot,
} from "../../src/batch-settlement/facilitator/responses";
import { assertRefundable } from "../../src/batch-settlement/facilitator/seal";
import { assertDepositProof } from "../../src/batch-settlement/facilitator/voucherMode";
import {
  BatchSvmScheme,
  calculateDistributionAmount,
} from "../../src/batch-settlement/facilitator/scheme";
import type {
  BatchChannelConfig,
  BatchClaimPayload,
  BatchSettlePayload,
} from "../../src/batch-settlement/types";
import {
  SOLANA_DEVNET_CAIP2,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "../../src/constants";
import { USDC_DEVNET_ADDRESS, USDC_MAINNET_ADDRESS } from "../../src/defaultAssets";
import type { Channel } from "../../src/payment-channels/generated/accounts/channel";
import { ChannelStatus, getPaymentChannelsTreasuryOwner } from "../../src/payment-channels/onchain";
import { getChannelDistributionHash } from "../../src/payment-channels/facilitator";
import { ChannelBroadcastConfirmationError } from "../../src/payment-channels/facilitator";
import { TransactionOnchainFailureError } from "../../src/utils";
import * as paymentChannelsOpen from "../../src/payment-channels/open";

const NETWORK = SOLANA_DEVNET_CAIP2;
const MINT = USDC_DEVNET_ADDRESS;
const RECEIVER = USDC_MAINNET_ADDRESS;
const SIGNATURE = USDC_DEVNET_ADDRESS as Signature;

let payer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let feePayer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let receiverAuthorizer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let channelId: string;
let channelConfig: BatchChannelConfig;
let actualChannelId: string;
let actualDeposit: Awaited<ReturnType<typeof buildDepositPayload>>["payload"];

beforeAll(async () => {
  payer = await generateKeyPairSigner();
  feePayer = await generateKeyPairSigner();
  receiverAuthorizer = await generateKeyPairSigner();
  channelId = USDC_MAINNET_ADDRESS;
  channelConfig = {
    openSlot: 1,
    payer: payer.address,
    payerAuthorizer: payer.address,
    receiver: RECEIVER,
    receiverAuthorizer: receiverAuthorizer.address,
    salt: "0",
    token: MINT,
    withdrawDelay: 900,
  };
  const built = await buildDepositPayload({
    blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 1n },
    depositAmount: 10_000n,
    feePayer: feePayer.address,
    firstCharge: 1_000n,
    mint: MINT,
    openSlot: 123n,
    payer,
    receiver: RECEIVER,
    receiverAuthorizer: receiverAuthorizer.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    withdrawDelay: 900,
  });
  actualChannelId = built.channelId;
  actualDeposit = built.payload;
});

function requirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    amount: "1000",
    asset: MINT,
    extra: {
      feePayer: feePayer.address,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    },
    maxTimeoutSeconds: 300,
    network: NETWORK,
    payTo: RECEIVER,
    scheme: "batch-settlement",
    ...overrides,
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

function signer(overrides: Record<string, unknown> = {}) {
  return {
    confirmTransaction: vi.fn().mockResolvedValue(undefined),
    getAccountInfo: vi.fn().mockImplementation(
      settlementAtaReader({
        mint: MINT,
        owners: () => [payer.address, RECEIVER, getPaymentChannelsTreasuryOwner(NETWORK)],
      }),
    ),
    getConfirmedTransaction: vi.fn(() => payoutEvidence()),
    getAddresses: vi.fn(() => [feePayer.address]),
    getLatestBlockhash: vi.fn(),
    getSigner: vi.fn(() => feePayer),
    getSlot: vi.fn(),
    sendTransaction: vi.fn().mockResolvedValue(SIGNATURE),
    signTransaction: vi.fn().mockResolvedValue("signed"),
    simulateTransaction: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

type FacilitatorInternals = {
  resolveTerms(
    config: BatchChannelConfig,
    requirements: PaymentRequirements,
    binding?: "requirements" | "payload",
  ): Promise<{
    feePayer: string;
    feePayerSigner: typeof feePayer;
    tokenProgram: string;
    voucherSigner: "client" | "server";
    withdrawDelay: number;
  }>;
  deriveChannelId: ReturnType<typeof vi.fn>;
  fetchChannel: ReturnType<typeof vi.fn>;
  fetchChannelUntil: ReturnType<typeof vi.fn>;
  fetchChannelsUntil: ReturnType<typeof vi.fn>;
  trackChannel: ReturnType<typeof vi.fn>;
  submitRedemption: ReturnType<typeof vi.fn>;
  distributeInstruction: ReturnType<typeof vi.fn>;
  broadcastDurably(
    key: string,
    network: typeof NETWORK,
    payerAddress: string,
    broadcast: (onBroadcast: (signature: string) => Promise<void>) => Promise<string>,
  ): Promise<unknown>;
  validateDeposit: ReturnType<typeof vi.fn>;
  validateVoucherOnly: ReturnType<typeof vi.fn>;
  settleDeposit(
    payment: PaymentPayload,
    payload: unknown,
    requirements: PaymentRequirements,
  ): Promise<unknown>;
  settleRefund(
    payment: PaymentPayload,
    payload: unknown,
    requirements: PaymentRequirements,
  ): Promise<unknown>;
  settleVoucher(
    payment: PaymentPayload,
    payload: unknown,
    requirements: PaymentRequirements,
  ): Promise<unknown>;
  reconcileBroadcast(
    key: string,
    signature: string,
    network: typeof NETWORK,
    payer: string,
  ): Promise<unknown>;
  assertExpiry(expiresAt: number): void;
  assertClaimChannel: ReturnType<typeof vi.fn>;
  assertServerModeProof(
    payload: unknown,
    channelId: string,
    requirements: PaymentRequirements,
    proofBound?: "exact" | "ceiling",
  ): Promise<void>;
  assertSettlementAccounts(
    requirements: PaymentRequirements,
    payer: string,
    tokenProgram: string,
    deposit: bigint,
  ): Promise<void>;
  readChannel: ReturnType<typeof vi.fn>;
  settlementCache: {
    delete: ReturnType<typeof vi.fn>;
    isDuplicate: ReturnType<typeof vi.fn>;
  };
};

function internals(scheme: BatchSvmScheme): FacilitatorInternals {
  return scheme as unknown as FacilitatorInternals;
}

describe("batch facilitator lifecycle", () => {
  it("requires a usable managed signer", () => {
    expect(
      () =>
        new BatchSvmScheme({ getAddresses: () => [feePayer.address] } as never, {
          channelStorage: new InMemoryPaymentChannelStorage(),
        }),
    ).toThrow(/requires getSigner/);
    expect(
      () =>
        new BatchSvmScheme(
          {
            getAccountInfo: vi.fn(),
            getAddresses: () => [],
            getConfirmedTransaction: vi.fn(),
            getLatestBlockhash: vi.fn(),
            getSigner: vi.fn(),
            getSlot: vi.fn(),
          } as never,
          {
            channelStorage: new InMemoryPaymentChannelStorage(),
          },
        ),
    ).toThrow(/at least one fee payer/);
  });

  it.each([
    ["payer", 0],
    ["recipient", 1],
    ["payment-channel treasury", 2],
  ])("identifies a missing %s settlement ATA", async (label, missingIndex) => {
    let readIndex = 0;
    const healthy = settlementAtaReader({
      mint: MINT,
      owners: () => [payer.address, RECEIVER, getPaymentChannelsTreasuryOwner(NETWORK)],
    });
    const getAccountInfo = vi.fn().mockImplementation(async (ata: string) => {
      const exists = readIndex !== missingIndex;
      readIndex += 1;
      return exists ? healthy(ata) : null;
    });
    const api = internals(
      new BatchSvmScheme(signer({ getAccountInfo }) as never, {
        channelStorage: new InMemoryPaymentChannelStorage(),
      }),
    );

    await expect(
      api.assertSettlementAccounts(requirements(), payer.address, TOKEN_PROGRAM_ADDRESS, 1n),
    ).rejects.toThrow(`missing ${label} ATA`);
    expect(getAccountInfo).toHaveBeenCalledTimes(missingIndex + 1);
  });

  it("identifies a settlement ATA owned by the wrong token program", async () => {
    const api = internals(
      new BatchSvmScheme(
        signer({
          getAccountInfo: vi.fn().mockResolvedValue({ owner: TOKEN_2022_PROGRAM_ADDRESS }),
        }) as never,
        { channelStorage: new InMemoryPaymentChannelStorage() },
      ),
    );

    await expect(
      api.assertSettlementAccounts(requirements(), payer.address, TOKEN_PROGRAM_ADDRESS, 1n),
    ).rejects.toThrow(new RegExp(`payer ATA \\w+ is not owned by ${TOKEN_PROGRAM_ADDRESS}`));
  });

  it("requires account reads for settlement-path preflight", async () => {
    expect(
      () =>
        new BatchSvmScheme(signer({ getAccountInfo: undefined }) as never, {
          channelStorage: new InMemoryPaymentChannelStorage(),
        }),
    ).toThrow("requires getAccountInfo");
  });

  it("requires confirmed transaction reads for payout attribution", () => {
    expect(
      () =>
        new BatchSvmScheme(signer({ getConfirmedTransaction: undefined }) as never, {
          channelStorage: new InMemoryPaymentChannelStorage(),
        }),
    ).toThrow("BatchSvmScheme requires getConfirmedTransaction on the signer.");
  });

  it("rejects a deposit during verify when its settlement path is unavailable", async () => {
    const getAccountInfo = vi
      .fn()
      .mockResolvedValueOnce({ owner: TOKEN_PROGRAM_ADDRESS })
      .mockResolvedValueOnce(null);
    const scheme = new BatchSvmScheme(signer({ getAccountInfo }) as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const paymentRequirements = requirements();

    await expect(
      scheme.verify(
        {
          accepted: paymentRequirements,
          payload: actualDeposit,
          x402Version: 2,
        },
        paymentRequirements,
      ),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: BatchError.SETTLEMENT_SIMULATION,
    });
  });

  it("resolves valid channel terms and rejects malformed requirements", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    await expect(
      internals(scheme).resolveTerms(channelConfig, requirements()),
    ).resolves.toMatchObject({
      feePayer: feePayer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });

    await expect(
      internals(scheme).resolveTerms(channelConfig, requirements({ extra: undefined })),
    ).rejects.toThrow(BatchError.PAYMENT_FLOW);
    await expect(
      internals(scheme).resolveTerms(channelConfig, {
        ...requirements(),
        extra: { ...requirements().extra, feePayer: undefined },
      }),
    ).rejects.toThrow(BatchError.FEE_PAYER_MISMATCH);
    await expect(
      internals(scheme).resolveTerms(channelConfig, {
        ...requirements(),
        extra: { ...requirements().extra, withdrawDelay: 10 },
      }),
    ).rejects.toThrow(BatchError.WITHDRAW_DELAY_OUT_OF_RANGE);
    await expect(
      internals(scheme).resolveTerms({ ...channelConfig, receiver: payer.address }, requirements()),
    ).rejects.toThrow(BatchError.CHANNEL_STATE);
    await expect(
      internals(scheme).resolveTerms(channelConfig, {
        ...requirements(),
        extra: { ...requirements().extra, tokenProgram: payer.address },
      }),
    ).rejects.toThrow(BatchError.TOKEN_PROGRAM);
  });

  it("covers every facilitator term and channel-binding boundary", async () => {
    const resolve = (scheme: BatchSvmScheme, config = channelConfig, req = requirements()) =>
      internals(scheme).resolveTerms(config, req);
    const validSigner = signer();
    const valid = new BatchSvmScheme(validSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const token2022 = new BatchSvmScheme(
      signer({
        getAccountInfo: vi.fn().mockResolvedValue({ owner: TOKEN_2022_PROGRAM_ADDRESS }),
      }) as never,
      { channelStorage: new InMemoryPaymentChannelStorage() },
    );
    const receiverAuthorizer = payer.address;
    await expect(
      resolve(
        token2022,
        { ...channelConfig, receiverAuthorizer },
        {
          ...requirements(),
          extra: {
            ...requirements().extra,
            memo: "invoice",
            receiverAuthorizer,
            tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
          },
        },
      ),
    ).resolves.toMatchObject({ memo: "invoice", receiverAuthorizer });

    const cases: Array<[BatchChannelConfig, PaymentRequirements]> = [
      [
        channelConfig,
        { ...requirements(), extra: { ...requirements().extra, paymentFlow: "upfront" } },
      ],
      [{ ...channelConfig, payer: feePayer.address }, requirements()],
      [{ ...channelConfig, payerAuthorizer: feePayer.address }, requirements()],
      [
        channelConfig,
        { ...requirements(), extra: { ...requirements().extra, withdrawDelay: 900.5 } },
      ],
      [
        channelConfig,
        { ...requirements(), extra: { ...requirements().extra, withdrawDelay: 2_592_001 } },
      ],
      [channelConfig, { ...requirements(), maxTimeoutSeconds: 901 }],
      [{ ...channelConfig, withdrawDelay: 901 }, requirements()],
      [{ ...channelConfig, receiverAuthorizer }, requirements()],
      [
        channelConfig,
        { ...requirements(), extra: { ...requirements().extra, receiverAuthorizer } },
      ],
      [
        { ...channelConfig, receiverAuthorizer },
        {
          ...requirements(),
          extra: { ...requirements().extra, receiverAuthorizer: feePayer.address },
        },
      ],
      [channelConfig, { ...requirements(), extra: { ...requirements().extra, memo: 3 } }],
    ];
    for (const [config, req] of cases) await expect(resolve(valid, config, req)).rejects.toThrow();

    expect(
      () =>
        new BatchSvmScheme(signer({ getAccountInfo: undefined }) as never, {
          channelStorage: new InMemoryPaymentChannelStorage(),
        }),
    ).toThrow(/requires getAccountInfo/);
    const missingMint = new BatchSvmScheme(
      signer({ getAccountInfo: vi.fn().mockResolvedValue(undefined) }) as never,
      { channelStorage: new InMemoryPaymentChannelStorage() },
    );
    await expect(resolve(missingMint)).rejects.toThrow(BatchError.TOKEN_PROGRAM);

    const terms = {
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    };
    const assert = (value: Channel, config = channelConfig, allowed = [ChannelStatus.Open]) =>
      internals(
        new BatchSvmScheme(signer() as never, {
          channelStorage: new InMemoryPaymentChannelStorage(),
        }),
      ).assertClaimChannel(value, config, terms, requirements(), allowed);
    const mutations: Channel[] = [
      channel({ discriminator: 0 }),
      channel({ status: ChannelStatus.Closing }),
      channel({ payer: address(feePayer.address) }),
      channel({ payee: address(payer.address) }),
      channel({ rentPayer: address(payer.address) }),
      channel({ authorizedSigner: address(feePayer.address) }),
      channel({ mint: address(RECEIVER) }),
      channel({ gracePeriod: 901 }),
      channel({ salt: 1n }),
      channel({ openSlot: 2n }),
      channel({ distributionHash: new Uint8Array() }),
      channel({ distributionHash: new Uint8Array(32).fill(1) }),
    ];
    for (const value of mutations) expect(() => assert(value)).toThrow(BatchError.CHANNEL_STATE);
    expect(() => assert(channel())).not.toThrow();
  });

  it("verifies scheme and network envelopes before channel reads", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const voucher = await signBatchVoucher(payer, {
      channelId,
      expiresAt: 0,
      maxClaimableAmount: 1_000n,
    });
    const payment = {
      accepted: requirements(),
      payload: { channelConfig, type: "voucher", voucher },
      x402Version: 2,
    } as PaymentPayload;
    await expect(
      scheme.verify(payment, { ...requirements(), scheme: "exact" }),
    ).resolves.toMatchObject({ isValid: false, invalidReason: "unsupported_scheme" });
    await expect(
      scheme.verify(
        { ...payment, accepted: { ...requirements(), scheme: "exact" } },
        requirements(),
      ),
    ).resolves.toMatchObject({ isValid: false, invalidReason: "unsupported_scheme" });
    // Spec 4.5: `accepted` must equal the requirements in every payment field.
    const mismatches: Partial<PaymentRequirements>[] = [
      { network: "solana:other" },
      { amount: "999" },
      { asset: RECEIVER },
      { payTo: MINT },
      { maxTimeoutSeconds: 301 },
      { extra: { ...requirements().extra, withdrawDelay: 901 } },
      { extra: { ...requirements().extra, memo: "extra" } },
    ];
    for (const overrides of mismatches) {
      await expect(scheme.verify(payment, requirements(overrides))).resolves.toMatchObject({
        isValid: false,
        invalidReason: "invalid_payment_requirements",
        payer: payer.address,
      });
    }
    // Fields a server regenerates per 402 are not part of the comparison, and
    // key order is not either.
    const api = internals(scheme);
    api.resolveTerms = vi.fn().mockResolvedValue({ feePayer: feePayer.address });
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    api.validateVoucherOnly = vi.fn().mockResolvedValue(channel());
    const { extra, ...core } = requirements();
    await expect(
      scheme.verify(
        {
          ...payment,
          accepted: {
            ...requirements(),
            extra: { ...extra, lastValidBlockHeight: "1", recentSlot: "1" },
          },
        },
        {
          extra: { recentBlockhash: "fresh", lastValidBlockHeight: "2", recentSlot: "2", ...extra },
          ...core,
        },
      ),
    ).resolves.toMatchObject({ isValid: true });
    await expect(
      scheme.verify({ ...payment, accepted: { ...core } }, { ...core, extra: {} }),
    ).resolves.toMatchObject({ isValid: true });
    // The facilitator's redemption capacity is not compared either: each
    // server process copies it from `/supported` at its own time.
    const larger = { ...core, extra: { ...extra, maxClaimChannels: 18, maxSettleChannels: 13 } };
    for (const accepted of [
      { ...core, extra },
      { ...core, extra: { ...extra, maxClaimChannels: 4, maxSettleChannels: 4 } },
    ]) {
      await expect(scheme.verify({ ...payment, accepted }, larger)).resolves.toMatchObject({
        isValid: true,
      });
      await expect(
        scheme.verify({ ...payment, accepted: larger }, accepted),
      ).resolves.toMatchObject({ isValid: true });
    }
  });

  it("routes verify variants and classifies validation failures", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    const voucher = await signBatchVoucher(payer, {
      channelId,
      expiresAt: 0,
      maxClaimableAmount: 1_000n,
    });
    const deposit = {
      channelConfig,
      deposit: { amount: "10000", transaction: "setup" },
      type: "deposit" as const,
      voucher,
    };
    api.validateDeposit = vi.fn().mockResolvedValue({
      channelId,
      isTopUp: false,
      terms: { receiverAuthorizer: feePayer.address },
    });
    await expect(
      scheme.verify({ accepted: requirements(), payload: deposit, x402Version: 2 }, requirements()),
    ).resolves.toMatchObject({ isValid: true, extra: { channelId } });

    api.resolveTerms = vi.fn().mockResolvedValue({ feePayer: feePayer.address });
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    api.validateVoucherOnly = vi.fn().mockResolvedValue(channel());
    await expect(
      scheme.verify(
        {
          accepted: requirements(),
          payload: { channelConfig, type: "voucher", voucher },
          x402Version: 2,
        },
        requirements(),
      ),
    ).resolves.toMatchObject({ isValid: true, extra: { channelId } });

    api.deriveChannelId = vi.fn().mockResolvedValue(payer.address);
    await expect(
      scheme.verify(
        {
          accepted: requirements(),
          payload: { channelConfig, type: "voucher", voucher },
          x402Version: 2,
        },
        requirements(),
      ),
    ).resolves.toMatchObject({ isValid: false, invalidReason: BatchError.CHANNEL_ID_MISMATCH });

    api.validateDeposit = vi.fn().mockRejectedValue(new Error(BatchError.VOUCHER_SIGNATURE));
    await expect(
      scheme.verify({ accepted: requirements(), payload: deposit, x402Version: 2 }, requirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: BatchError.VOUCHER_SIGNATURE,
      invalidMessage: BatchError.VOUCHER_SIGNATURE,
    });
    api.validateDeposit = vi.fn().mockRejectedValue("plain validation failure");
    await expect(
      scheme.verify({ accepted: requirements(), payload: deposit, x402Version: 2 }, requirements()),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: "transaction_failed",
      invalidMessage: "plain validation failure",
    });
    await expect(
      scheme.verify(
        { accepted: requirements(), payload: { nope: true }, x402Version: 2 } as never,
        requirements(),
      ),
    ).resolves.toMatchObject({ isValid: false, invalidReason: BatchError.PAYLOAD_TYPE });
  });

  it("requires client vouchers to advance beyond the settled watermark", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    api.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 500n } }));
    const verifyVoucher = async (
      maxClaimableAmount: bigint,
      req: PaymentRequirements = requirements({ amount: "100" }),
    ) => {
      const voucher = await signBatchVoucher(payer, {
        channelId,
        expiresAt: 0,
        maxClaimableAmount,
      });
      return scheme.verify(
        {
          accepted: req,
          payload: { channelConfig, type: "voucher", voucher },
          x402Version: 2,
        },
        req,
      );
    };

    await expect(verifyVoucher(599n)).resolves.toMatchObject({
      isValid: false,
      invalidReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    });
    await expect(verifyVoucher(600n)).resolves.toMatchObject({ isValid: true });
    await expect(verifyVoucher(601n)).resolves.toMatchObject({ isValid: true });
    await expect(verifyVoucher(500n, requirements({ amount: "0" }))).resolves.toMatchObject({
      isValid: false,
      invalidReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    });
    await expect(verifyVoucher(501n, requirements({ amount: "0" }))).resolves.toMatchObject({
      isValid: true,
    });
    await expect(verifyVoucher(499n, requirements({ amount: "0" }))).resolves.toMatchObject({
      isValid: false,
      invalidReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    });

    for (const amount of ["-1", "abc", "18446744073709551616"]) {
      await expect(verifyVoucher(600n, requirements({ amount }))).resolves.toMatchObject({
        isValid: false,
      });
    }

    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 500n } }));
    api.assertSettlementAccounts = vi.fn().mockResolvedValue(undefined);
    const topUpSpy = vi
      .spyOn(paymentChannelsOpen, "verifyTopUpTransaction")
      .mockResolvedValue(undefined);
    const validateDeposit = (
      scheme as unknown as {
        validateDeposit: (
          payload: {
            channelConfig: BatchChannelConfig;
            deposit: { amount: string; transaction: string };
            type: "deposit";
            voucher: Awaited<ReturnType<typeof signBatchVoucher>>;
          },
          requirements: PaymentRequirements,
          bound: "exact" | "ceiling",
        ) => Promise<unknown>;
      }
    ).validateDeposit.bind(scheme);
    const topUpDeposit = async (maxClaimableAmount: bigint, amount = "100") => {
      const voucher = await signBatchVoucher(payer, {
        channelId,
        expiresAt: 0,
        maxClaimableAmount,
      });
      return validateDeposit(
        {
          channelConfig,
          deposit: { amount: "1000", transaction: "topup-tx" },
          type: "deposit",
          voucher,
        },
        requirements({ amount }),
        "exact",
      );
    };
    await expect(topUpDeposit(599n)).rejects.toThrow(BatchError.CUMULATIVE_AMOUNT_MISMATCH);
    await expect(topUpDeposit(600n)).resolves.toBeDefined();
    await expect(topUpDeposit(500n, "0")).rejects.toThrow(BatchError.CUMULATIVE_AMOUNT_MISMATCH);
    await expect(topUpDeposit(501n, "0")).resolves.toBeDefined();
    topUpSpy.mockRestore();
  });

  it("verifies the payer proof behind server-mode payloads", async () => {
    const operator = await generateKeyPairSigner();
    const store = new InMemoryPaymentChannelStorage();
    await store.recordOpen({
      callerIdentity: "",
      channelId,
      expiresAt: 0,
      lastActivityAt: Date.now(),
      network: NETWORK,
      payTo: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const scheme = new BatchSvmScheme(signer() as never, { channelStorage: store });
    const api = internals(scheme);
    const serverConfig: BatchChannelConfig = {
      ...channelConfig,
      payerAuthorizer: operator.address,
      voucherSigner: "server",
    };
    const serverRequirements = requirements({
      extra: {
        ...requirements().extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    });
    api.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      voucherSigner: "server",
      withdrawDelay: 900,
    });
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(channel({ authorizedSigner: address(operator.address) }));
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const proof = await signBatchAuthorization(
      payer,
      channelId,
      operator.address,
      "request-1",
      1_000n,
      expiresAt,
    );
    const verify = (authorization: unknown) =>
      scheme.verify(
        {
          accepted: serverRequirements,
          payload: { authorization, channelConfig: serverConfig, type: "authorization" },
          x402Version: 2,
        } as never,
        serverRequirements,
      );
    await expect(verify(proof)).resolves.toMatchObject({
      isValid: true,
      extra: { channelId },
    });
    // Every binding the resource server relies on is re-checked here, so a
    // facilitator used as a standalone verifier cannot be fed a forged,
    // re-priced, re-targeted, or expired proof.
    const forged = [
      { ...proof, authorizedAmount: "2000" },
      { ...proof, channelId: payer.address },
      { ...proof, payer: feePayer.address },
      { ...proof, requestId: "request-2" },
      { ...proof, expiresAt: expiresAt - 1200 },
      { ...proof, signature: proof.signature.replace(/^./, c => (c === "1" ? "2" : "1")) },
      await signBatchAuthorization(
        payer,
        channelId,
        feePayer.address,
        "request-1",
        1_000n,
        expiresAt,
      ),
    ];
    for (const authorization of forged) {
      await expect(verify(authorization)).resolves.toMatchObject({
        isValid: false,
        invalidReason: BatchError.VOUCHER_SIGNATURE,
      });
    }
    // Structurally invalid proofs never reach the signature check.
    for (const authorization of [{ ...proof, requestId: "" }, undefined]) {
      await expect(verify(authorization)).resolves.toMatchObject({
        isValid: false,
        invalidReason: BatchError.PAYLOAD_TYPE,
      });
    }
    // Server-mode deposits carry the same proof and get the same check.
    const deposit = {
      authorization: proof,
      channelConfig: serverConfig,
      deposit: { amount: "10000", transaction: "setup" },
      type: "deposit" as const,
    };
    await expect(
      api.assertServerModeProof(deposit, channelId, serverRequirements),
    ).resolves.toBeUndefined();
    await expect(
      api.assertServerModeProof(
        { ...deposit, authorization: undefined },
        channelId,
        serverRequirements,
      ),
    ).rejects.toThrow(/payer proof missing/);
  });

  it("treats a server-mode payer proof as a ceiling only at settle", async () => {
    const operator = await generateKeyPairSigner();
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    const serverConfig: BatchChannelConfig = {
      ...channelConfig,
      payerAuthorizer: operator.address,
      voucherSigner: "server",
    };
    const serverRequirements = requirements({
      extra: {
        ...requirements().extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    });
    api.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      voucherSigner: "server",
      withdrawDelay: 900,
    });
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const proof = await signBatchAuthorization(
      payer,
      channelId,
      operator.address,
      "request-1",
      1_000n,
      expiresAt,
    );
    const deposit = {
      authorization: proof,
      channelConfig: serverConfig,
      deposit: { amount: "10000", transaction: "setup" },
      type: "deposit" as const,
    };
    const payment = { accepted: serverRequirements, payload: deposit, x402Version: 2 } as never;
    const verify = (amount: string) =>
      scheme.verify(
        { accepted: { ...serverRequirements, amount }, payload: deposit, x402Version: 2 },
        { ...serverRequirements, amount },
      );
    const settle = (amount: string) => scheme.settle(payment, { ...serverRequirements, amount });

    // Verify still requires the proof to equal the advertised ceiling, even
    // when the signature itself is valid for a different amount.
    await expect(verify("1000")).resolves.toMatchObject({
      invalidReason: expect.not.stringMatching(BatchError.VOUCHER_SIGNATURE),
      isValid: false,
    });
    await expect(verify("500")).resolves.toMatchObject({
      invalidReason: BatchError.VOUCHER_SIGNATURE,
      isValid: false,
    });
    const higher = await signBatchAuthorization(
      payer,
      channelId,
      operator.address,
      "request-1",
      2_000n,
      expiresAt,
    );
    await expect(
      scheme.verify(
        { ...payment, payload: { ...deposit, authorization: higher } },
        serverRequirements,
      ),
    ).resolves.toMatchObject({
      invalidReason: BatchError.VOUCHER_SIGNATURE,
      isValid: false,
    });

    // Settle accepts a metered charge below the proof and rejects one above it.
    await expect(settle("500")).resolves.toMatchObject({
      errorReason: expect.not.stringMatching(BatchError.VOUCHER_SIGNATURE),
      success: false,
    });
    await expect(settle("1000")).resolves.toMatchObject({
      errorReason: expect.not.stringMatching(BatchError.VOUCHER_SIGNATURE),
      success: false,
    });
    await expect(settle("1001")).resolves.toMatchObject({
      errorReason: BatchError.VOUCHER_SIGNATURE,
      success: false,
    });

    // Client-signed deposits stay fixed-price: a lower settle amount is not a ceiling.
    api.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      voucherSigner: "client",
      withdrawDelay: 900,
    });
    api.deriveChannelId = vi.fn().mockResolvedValue(actualChannelId);
    await expect(
      scheme.settle(
        { accepted: requirements(), payload: actualDeposit, x402Version: 2 },
        { ...requirements(), amount: "500" },
      ),
    ).resolves.toMatchObject({
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
      success: false,
    });
  });

  it("redeems a client-signed channel when the worker requirements are server-signed", async () => {
    const operator = await generateKeyPairSigner();
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const serverRequirements = requirements({
      extra: {
        ...requirements().extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    });
    const voucher = {
      channelId,
      expiresAt: 0,
      maxClaimableAmount: "1",
      signature: "x",
    };
    await expect(
      internals(scheme).resolveTerms(channelConfig, serverRequirements, "payload"),
    ).resolves.toMatchObject({ voucherSigner: "client" });
    await expect(internals(scheme).resolveTerms(channelConfig, serverRequirements)).rejects.toThrow(
      BatchError.CHANNEL_STATE,
    );

    const settled = async (payload: unknown) =>
      scheme.settle(
        { accepted: serverRequirements, payload, x402Version: 2 } as never,
        serverRequirements,
      );
    for (const payload of [
      {
        claims: [{ channelConfig, channelId, voucher }],
        type: "claim",
      },
      {
        channels: [{ channelConfig, channelId }],
        type: "settle",
      },
      {
        channelConfig,
        channelId,
        type: "seal",
        voucher,
      },
    ]) {
      await expect(settled(payload)).resolves.toMatchObject({
        errorReason: expect.not.stringMatching(BatchError.CHANNEL_STATE),
        success: false,
      });
    }
  });

  it("maps setup-transaction failures to their spec codes", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const verifyDeposit = (payload = actualDeposit, req = requirements()) =>
      scheme.verify({ accepted: req, payload, x402Version: 2 }, req);

    // A transaction that does not even decode fails the sponsor checks.
    await expect(
      verifyDeposit({
        ...actualDeposit,
        deposit: { ...actualDeposit.deposit, transaction: "AAAA" },
      }),
    ).resolves.toMatchObject({ invalidReason: BatchError.SETUP_TRANSACTION, isValid: false });

    const failures: [unknown, string][] = [
      [
        new Error(
          "verifyOpenTransaction: the receiver binding Memo names another receiver authorizer",
        ),
        BatchError.RECEIVER_AUTHORIZER_MISMATCH,
      ],
      [
        new Error("verifyOpenTransaction: expected exactly one receiver-binding Memo, found 0"),
        BatchError.SETUP_TRANSACTION,
      ],
      [
        new Error("verifyOpenTransaction: gracePeriod 901 != expected withdrawDelay 900"),
        BatchError.WITHDRAW_DELAY_MISMATCH,
      ],
      [
        new Error(
          "unsupported_transaction_version: verifyOpenTransaction: transaction message version 2 is not accepted",
        ),
        "unsupported_transaction_version",
      ],
      [
        new Error(
          "verifyOpenTransaction: transaction is 4097 bytes, above the 4096-byte limit for version 1",
        ),
        BatchError.SETUP_TRANSACTION,
      ],
      ["not an Error", BatchError.SETUP_TRANSACTION],
    ];
    const openSpy = vi.spyOn(paymentChannelsOpen, "verifyOpenTransaction");
    for (const [failure, reason] of failures) {
      openSpy.mockRejectedValueOnce(failure);
      await expect(verifyDeposit()).resolves.toMatchObject({
        invalidReason: reason,
        isValid: false,
      });
    }
    openSpy.mockRestore();

    api.readChannel = vi.fn().mockResolvedValue(channel());
    api.assertClaimChannel = vi.fn();
    api.assertSettlementAccounts = vi.fn().mockResolvedValue(undefined);
    const topUpSpy = vi.spyOn(paymentChannelsOpen, "verifyTopUpTransaction");
    for (const [failure, reason] of [
      [new Error("verifyTopUpTransaction: top-up amount mismatch"), BatchError.SETUP_TRANSACTION],
      [
        new Error(
          "verifyTopUpTransaction: transaction is 1300 bytes, above the 1232-byte limit for version 0",
        ),
        BatchError.SETUP_TRANSACTION,
      ],
      [
        new Error("unsupported_transaction_version: verifyTopUpTransaction: version 2"),
        "unsupported_transaction_version",
      ],
    ] as const) {
      topUpSpy.mockRejectedValueOnce(failure);
      await expect(verifyDeposit()).resolves.toMatchObject({
        invalidReason: reason,
        isValid: false,
      });
    }
    topUpSpy.mockRestore();
  });

  it("splits cumulative mismatches from deposits that cannot cover the proof", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const verifyDeposit = (amount: string, req = requirements()) =>
      scheme.verify(
        {
          accepted: req,
          payload: { ...actualDeposit, deposit: { ...actualDeposit.deposit, amount } },
          x402Version: 2,
        },
        req,
      );
    // Open: a first voucher above the deposit, and one that is not the charge.
    await expect(verifyDeposit("999")).resolves.toMatchObject({
      invalidReason: BatchError.CUMULATIVE_EXCEEDS_DEPOSIT,
    });
    await expect(verifyDeposit("10000", requirements({ amount: "999" }))).resolves.toMatchObject({
      invalidReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    });
    // Top-up: a voucher behind the watermark, and one above the topped-up deposit.
    api.assertClaimChannel = vi.fn();
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } }));
    await expect(verifyDeposit("10000")).resolves.toMatchObject({
      invalidReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    });
    api.readChannel = vi.fn().mockResolvedValue(channel({ deposit: 0n }));
    await expect(verifyDeposit("999")).resolves.toMatchObject({
      invalidReason: BatchError.CUMULATIVE_EXCEEDS_DEPOSIT,
    });

    // Server mode bounds the charge by the deposit, open or top-up.
    for (const settled of [undefined, 0n]) {
      expect(() =>
        assertDepositProof("server", { charge: 2n, deposit: 1n, proof: 2n, settled }),
      ).toThrow(BatchError.CUMULATIVE_EXCEEDS_DEPOSIT);
      expect(() =>
        assertDepositProof("server", { charge: 1n, deposit: 1n, proof: 1n, settled }),
      ).not.toThrow();
    }
  });

  it("refuses refunds of channels past Closing with the close-state code", async () => {
    const store = new InMemoryPaymentChannelStorage();
    const scheme = new BatchSvmScheme(signer() as never, { channelStorage: store });
    const api = internals(scheme);
    const refundArgs = {
      channelConfig: actualDeposit.channelConfig,
      channelId: actualChannelId,
      feePayer: feePayer.address,
      payer,
      voucher: actualDeposit.voucher,
    };
    const fallback = await buildRefundPayload({
      ...refundArgs,
      blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 1n },
    });
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    for (const status of [ChannelStatus.Sealed, ChannelStatus.Distributed]) {
      const closed = channel({ authorizedSigner: address(payer.address), openSlot: 123n, status });
      api.fetchChannel = vi.fn().mockResolvedValue(closed);
      await expect(
        scheme.verify(
          { accepted: requirements(), payload: fallback, x402Version: 2 },
          requirements(),
        ),
      ).resolves.toMatchObject({ invalidReason: BatchError.CLOSE_STATE, isValid: false });
      await expect(
        scheme.settle(
          { accepted: requirements(), payload: fallback, x402Version: 2 },
          requirements(),
        ),
      ).resolves.toMatchObject({ errorReason: BatchError.CLOSE_STATE, success: false });
    }
    expect(() => assertRefundable(channel(), actualChannelId)).not.toThrow();
    expect(() =>
      assertRefundable(channel({ status: ChannelStatus.Closing }), actualChannelId),
    ).not.toThrow();
  });

  it("validates real open, voucher, and refund transactions", async () => {
    const store = new InMemoryPaymentChannelStorage();
    const scheme = new BatchSvmScheme(signer() as never, { channelStorage: store });
    const api = internals(scheme);
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    await expect(
      scheme.verify(
        { accepted: requirements(), payload: actualDeposit, x402Version: 2 },
        requirements(),
      ),
    ).resolves.toMatchObject({ isValid: true, extra: { channelId: actualChannelId } });

    await store.recordOpen({
      callerIdentity: "",
      channelId: actualChannelId,
      expiresAt: 0,
      lastActivityAt: Date.now(),
      network: NETWORK,
      payTo: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const voucherPayment = {
      channelConfig: actualDeposit.channelConfig,
      type: "voucher" as const,
      voucher: actualDeposit.voucher,
    };
    api.assertClaimChannel = vi.fn();
    api.fetchChannel = vi.fn().mockResolvedValue(
      channel({
        authorizedSigner: address(payer.address),
        openSlot: 123n,
      }),
    );
    const verifiedVoucher = await scheme.verify(
      { accepted: requirements(), payload: voucherPayment, x402Version: 2 },
      requirements(),
    );
    expect(verifiedVoucher).toMatchObject({ isValid: true });
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(
        channel({ authorizedSigner: address(payer.address), deposit: 999n, openSlot: 123n }),
      );
    await expect(
      scheme.verify(
        { accepted: requirements(), payload: voucherPayment, x402Version: 2 },
        requirements(),
      ),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: BatchError.CUMULATIVE_EXCEEDS_DEPOSIT,
    });

    const refundArgs = {
      channelConfig: actualDeposit.channelConfig,
      channelId: actualChannelId,
      feePayer: feePayer.address,
      payer,
      voucher: actualDeposit.voucher,
    };
    const refund = await buildRefundPayload(refundArgs);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(channel({ authorizedSigner: address(payer.address), openSlot: 123n }));
    const verifyRefund = (payload: typeof refund) =>
      scheme.verify({ accepted: requirements(), payload, x402Version: 2 }, requirements());
    await expect(verifyRefund(refund)).resolves.toMatchObject({ isValid: true });

    // Without a stored binding only a payer-signed request_close is accepted.
    await store.delete(NETWORK, actualChannelId);
    await expect(verifyRefund(refund)).resolves.toMatchObject({
      invalidReason: BatchError.RECEIVER_BINDING_UNAVAILABLE,
      isValid: false,
    });
    const fallback = await buildRefundPayload({
      ...refundArgs,
      blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 1n },
    });
    await expect(verifyRefund(fallback)).resolves.toMatchObject({ isValid: true });
  });

  it("routes facilitator settlement variants and converts thrown errors", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme) as FacilitatorInternals &
      Record<string, ReturnType<typeof vi.fn>>;
    const cases = [
      ["deposit", "settleDeposit"],
      ["voucher", "settleVoucher"],
      ["refund", "settleRefund"],
      ["claim", "settleClaims"],
      ["settle", "settleDistributions"],
    ] as const;
    for (const [type, method] of cases) {
      api[method] = vi.fn().mockResolvedValue({ success: true, transaction: type });
      const payload =
        type === "claim"
          ? {
              claims: [
                {
                  channelConfig,
                  channelId,
                  voucher: {
                    channelId,
                    expiresAt: 0,
                    maxClaimableAmount: "1",
                    signature: "x",
                  },
                },
              ],
              type,
            }
          : type === "settle"
            ? {
                channels: [{ channelConfig, channelId }],
                type,
              }
            : type === "refund"
              ? {
                  channelConfig,
                  type,
                  voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1", signature: "x" },
                }
              : type === "deposit"
                ? {
                    channelConfig,
                    deposit: { amount: "1", transaction: "x" },
                    type,
                    voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1", signature: "x" },
                  }
                : {
                    channelConfig,
                    type,
                    voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1", signature: "x" },
                  };
      await expect(
        scheme.settle(
          { accepted: requirements(), payload, x402Version: 2 } as never,
          requirements(),
        ),
      ).resolves.toMatchObject({ success: true, transaction: type });
    }

    api.settleVoucher = vi.fn().mockRejectedValue("rpc down");
    await expect(
      scheme.settle(
        {
          accepted: requirements(),
          payload: {
            channelConfig,
            type: "voucher",
            voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1", signature: "x" },
          },
          x402Version: 2,
        } as never,
        requirements(),
      ),
    ).resolves.toMatchObject({ success: false, errorReason: "transaction_failed" });
    api.settleVoucher = vi.fn().mockRejectedValue(new Error(BatchError.VOUCHER_SIGNATURE));
    await expect(
      scheme.settle(
        {
          accepted: requirements(),
          payload: {
            channelConfig,
            type: "voucher",
            voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1", signature: "x" },
          },
          x402Version: 2,
        } as never,
        requirements(),
      ),
    ).resolves.toMatchObject({
      success: false,
      errorReason: BatchError.VOUCHER_SIGNATURE,
      errorMessage: BatchError.VOUCHER_SIGNATURE,
    });
    api.settleVoucher = vi.fn().mockRejectedValue(new Error("duplicate_settlement: channel busy"));
    await expect(
      scheme.settle(
        {
          accepted: requirements(),
          payload: {
            channelConfig,
            type: "voucher",
            voucher: { channelId, expiresAt: 0, maxClaimableAmount: "1", signature: "x" },
          },
          x402Version: 2,
        } as never,
        requirements(),
      ),
    ).resolves.toMatchObject({ success: false, errorReason: "duplicate_settlement" });
    await expect(
      scheme.settle(
        { accepted: requirements(), payload: { type: "bad" }, x402Version: 2 } as never,
        requirements(),
      ),
    ).resolves.toMatchObject({ success: false, errorReason: BatchError.PAYLOAD_TYPE });
  });

  it("settles top-ups, idempotent opens, vouchers, and refunds", async () => {
    const facilitatorSigner = signer();
    const store = new InMemoryPaymentChannelStorage();
    const scheme = new BatchSvmScheme(facilitatorSigner as never, {
      channelStorage: store,
    });
    const api = internals(scheme);
    const voucher = await signBatchVoucher(payer, {
      channelId,
      expiresAt: 0,
      maxClaimableAmount: 1_000n,
    });
    const deposit = {
      channelConfig,
      deposit: { amount: "1000", transaction: "setup" },
      type: "deposit" as const,
      voucher,
    };
    const terms = {
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    };
    api.validateDeposit = vi.fn().mockResolvedValue({
      channelId,
      deposit: 1_000n,
      expectedDeposit: 11_000n,
      isTopUp: true,
      payload: deposit,
      terms,
    });
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    api.broadcastDurably = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
    api.fetchChannel = vi.fn().mockResolvedValue(channel({ deposit: 11_000n }));
    api.assertClaimChannel = vi.fn();
    await expect(
      api.settleDeposit(
        { accepted: requirements(), payload: deposit, x402Version: 2 },
        deposit,
        requirements(),
      ),
    ).resolves.toMatchObject({ success: true, amount: "1000", transaction: SIGNATURE });
    expect(facilitatorSigner.simulateTransaction).toHaveBeenCalledWith("setup", NETWORK);

    api.validateDeposit = vi.fn().mockResolvedValue({
      channelId,
      deposit: 1_000n,
      expectedDeposit: 10_000n,
      isTopUp: false,
      payload: deposit,
      terms,
    });
    api.readChannel = vi.fn().mockResolvedValue(channel());
    api.fetchChannel = vi.fn().mockResolvedValue(channel());
    await expect(
      api.settleDeposit(
        { accepted: requirements(), payload: deposit, x402Version: 2 },
        deposit,
        requirements(),
      ),
    ).resolves.toMatchObject({ success: true, transaction: "" });

    await expect(
      api.settleVoucher(
        {
          accepted: requirements(),
          payload: { channelConfig, type: "voucher", voucher },
          x402Version: 2,
        },
        { channelConfig, type: "voucher", voucher },
        requirements(),
      ),
    ).resolves.toMatchObject({ success: false, errorReason: BatchError.PAYLOAD_TYPE });

    const refund = { channelConfig, type: "refund" as const, voucher };
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    // The top-up above indexed the channel without a binding. Replace that
    // row so this refund sees the receiver authorizer.
    await store.delete(NETWORK, channelId);
    await store.recordOpen({
      callerIdentity: "",
      channelId,
      expiresAt: 0,
      lastActivityAt: Date.now(),
      network: NETWORK,
      payTo: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    // A cooperative refund of a channel already closing reports its state without a broadcast.
    api.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ closureStartedAt: 20n, status: ChannelStatus.Closing }));
    await expect(
      api.settleRefund(
        { accepted: requirements(), payload: refund, x402Version: 2 } as never,
        refund,
        requirements(),
      ),
    ).resolves.toMatchObject({
      success: true,
      transaction: "",
      extra: { channelState: { withdrawRequestedAt: 20 } },
    });

    // An unbound channel falls back to the payer-signed request_close.
    await store.delete(NETWORK, channelId);
    const fallback = await buildRefundPayload({
      blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 1n },
      channelConfig,
      channelId,
      feePayer: feePayer.address,
      payer,
      voucher,
    });
    api.readChannel = vi.fn().mockResolvedValue(channel());
    api.fetchChannel = vi.fn().mockResolvedValue(channel());
    api.broadcastDurably = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
    api.fetchChannelUntil = vi
      .fn()
      .mockResolvedValue(channel({ closureStartedAt: 20n, status: ChannelStatus.Closing }));
    await expect(
      api.settleRefund(
        { accepted: requirements(), payload: fallback, x402Version: 2 } as never,
        fallback,
        requirements(),
      ),
    ).resolves.toMatchObject({
      extra: { channelState: { withdrawRequestedAt: 20 } },
      success: true,
      transaction: SIGNATURE,
    });
    await expect(
      api.settleRefund(
        { accepted: requirements(), payload: refund, x402Version: 2 } as never,
        refund,
        requirements(),
      ),
    ).rejects.toThrow(BatchError.RECEIVER_BINDING_UNAVAILABLE);
  });

  it("serializes opens by channel and releases the lock before broadcast failures", async () => {
    const facilitatorSigner = signer();
    const scheme = new BatchSvmScheme(facilitatorSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    const terms = {
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    };
    const deposit = {
      channelConfig,
      deposit: { amount: "1000", transaction: "open-a" },
      type: "deposit" as const,
      voucher: await signBatchVoucher(payer, {
        channelId,
        expiresAt: 0,
        maxClaimableAmount: 1_000n,
      }),
    };
    api.validateDeposit = vi.fn().mockResolvedValue({
      channelId,
      deposit: 1_000n,
      expectedDeposit: 1_000n,
      isTopUp: false,
      payload: deposit,
      terms,
    });
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    const isDuplicate = vi.fn().mockReturnValue(true);
    api.settlementCache = { delete: vi.fn(), isDuplicate };

    for (const transaction of ["open-a", "open-b"]) {
      await expect(
        api.settleDeposit(
          { accepted: requirements(), payload: deposit, x402Version: 2 },
          { ...deposit, deposit: { amount: "1000", transaction } },
          requirements(),
        ),
      ).resolves.toMatchObject({ errorReason: "duplicate_settlement", success: false });
    }
    expect(isDuplicate.mock.calls.map(([key]) => key)).toEqual([
      `batch:deposit:${NETWORK}:${channelId}`,
      `batch:deposit:${NETWORK}:${channelId}`,
    ]);

    const simulation = new BatchSvmScheme(
      signer({
        simulateTransaction: vi.fn().mockRejectedValue(new Error("bad simulation")),
      }) as never,
      { channelStorage: new InMemoryPaymentChannelStorage() },
    );
    const simulationApi = internals(simulation);
    simulationApi.validateDeposit = vi.fn().mockResolvedValue({
      channelId,
      deposit: 1_000n,
      expectedDeposit: 11_000n,
      isTopUp: true,
      payload: deposit,
      terms,
    });
    simulationApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const simulationDelete = vi.fn();
    simulationApi.settlementCache = {
      delete: simulationDelete,
      isDuplicate: vi.fn().mockReturnValue(false),
    };
    await expect(
      simulationApi.settleDeposit(
        { accepted: requirements(), payload: deposit, x402Version: 2 },
        deposit,
        requirements(),
      ),
    ).rejects.toThrow(BatchError.SETTLEMENT_SIMULATION);
    expect(simulationDelete).toHaveBeenCalledWith(`batch:topup:${NETWORK}:open-a`);

    const classifiedSimulation = new BatchSvmScheme(
      signer({
        simulateTransaction: vi
          .fn()
          .mockRejectedValue(
            new Error(`${BatchError.SETTLEMENT_SIMULATION}: missing treasury ATA`),
          ),
      }) as never,
      { channelStorage: new InMemoryPaymentChannelStorage() },
    );
    const classifiedApi = internals(classifiedSimulation);
    classifiedApi.validateDeposit = simulationApi.validateDeposit;
    classifiedApi.readChannel = vi.fn().mockResolvedValue(undefined);
    classifiedApi.settlementCache = {
      delete: vi.fn(),
      isDuplicate: vi.fn().mockReturnValue(false),
    };
    await expect(
      classifiedApi.settleDeposit(
        { accepted: requirements(), payload: deposit, x402Version: 2 },
        deposit,
        requirements(),
      ),
    ).rejects.toThrow(`${BatchError.SETTLEMENT_SIMULATION}: missing treasury ATA`);

    const indexingStorage = new InMemoryPaymentChannelStorage();
    vi.spyOn(indexingStorage, "recordActivity").mockRejectedValue(new Error("storage unavailable"));
    const indexing = new BatchSvmScheme(signer() as never, {
      channelStorage: indexingStorage,
    });
    const indexingApi = internals(indexing);
    indexingApi.validateDeposit = simulationApi.validateDeposit;
    indexingApi.readChannel = vi.fn().mockResolvedValue(undefined);
    const indexingDelete = vi.fn();
    indexingApi.settlementCache = {
      delete: indexingDelete,
      isDuplicate: vi.fn().mockReturnValue(false),
    };
    await expect(
      indexingApi.settleDeposit(
        { accepted: requirements(), payload: deposit, x402Version: 2 },
        deposit,
        requirements(),
      ),
    ).rejects.toThrow("storage unavailable");
    expect(indexingDelete).toHaveBeenCalledWith(`batch:topup:${NETWORK}:open-a`);
  });

  it("prepares and confirms a voucher claim batch", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const privateApi = internals(scheme);
    privateApi.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    privateApi.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    privateApi.fetchChannel = vi.fn().mockResolvedValue(channel());
    privateApi.fetchChannelsUntil = vi
      .fn()
      .mockResolvedValue([channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } })]);
    const recordActivity = vi.spyOn(scheme.getChannelStorage(), "recordActivity");
    privateApi.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });

    const signed = await signBatchVoucher(payer, {
      channelId,
      expiresAt: 0,
      maxClaimableAmount: 1_000n,
    });
    const payload: BatchClaimPayload = {
      type: "claim",
      claims: [
        {
          channelConfig,
          channelId,
          voucher: {
            channelId,
            expiresAt: 0,
            maxClaimableAmount: "1000",
            signature: signed.signature,
          },
        },
      ],
    };
    await expect(
      scheme.settleClaims(
        { accepted: requirements(), payload, x402Version: 2 } as never,
        payload,
        requirements(),
      ),
    ).resolves.toMatchObject({
      success: true,
      transaction: SIGNATURE,
      extra: { accepts: [{ channelId, totalClaimed: "1000" }] },
    });
    expect(recordActivity).toHaveBeenCalledOnce();
    expect(privateApi.submitRedemption).toHaveBeenCalledOnce();
  });

  it("rejects invalid claim batches at each lifecycle boundary", async () => {
    const signed = await signBatchVoucher(payer, {
      channelId,
      expiresAt: 0,
      maxClaimableAmount: 1_000n,
    });
    const claim = (overrides: Record<string, unknown> = {}): BatchClaimPayload => ({
      type: "claim",
      claims: [
        {
          channelConfig,
          channelId,
          voucher: {
            channelId,
            expiresAt: 0,
            maxClaimableAmount: "1000",
            ...overrides,
            signature: signed.signature,
          },
        },
      ],
    });
    const configured = () => {
      const scheme = new BatchSvmScheme(signer() as never, {
        channelStorage: new InMemoryPaymentChannelStorage(),
      });
      const api = internals(scheme);
      api.resolveTerms = vi.fn().mockResolvedValue({
        feePayer: feePayer.address,
        feePayerSigner: feePayer,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: 900,
      });
      api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
      api.fetchChannel = vi.fn().mockResolvedValue(channel());
      api.fetchChannelsUntil = vi
        .fn()
        .mockResolvedValue([channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } })]);
      api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
      return { api, scheme };
    };
    const settle = (scheme: BatchSvmScheme, payload: BatchClaimPayload) =>
      scheme.settleClaims(
        { accepted: requirements(), payload, x402Version: 2 } as never,
        payload,
        requirements(),
      );

    const mismatch = configured();
    mismatch.api.deriveChannelId = vi.fn().mockResolvedValue(payer.address);
    await expect(settle(mismatch.scheme, claim())).rejects.toThrow(BatchError.CHANNEL_ID_MISMATCH);

    const signedClaim = async (value: bigint) => {
      const boundedClaim = claim({ maxClaimableAmount: value.toString() });
      boundedClaim.claims[0]!.voucher.signature = (
        await signBatchVoucher(payer, {
          channelId,
          expiresAt: 0,
          maxClaimableAmount: value,
        })
      ).signature;
      return boundedClaim;
    };
    await expect(settle(configured().scheme, await signedClaim(10_001n))).rejects.toThrow(
      BatchError.CUMULATIVE_AMOUNT_MISMATCH,
    );
    const applied = configured();
    await expect(settle(applied.scheme, await signedClaim(0n))).resolves.toMatchObject({
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
      extra: { channelStates: [expect.objectContaining({ channelId })] },
      success: false,
    });
    expect(applied.api.submitRedemption).not.toHaveBeenCalled();
    const signature = configured();
    await expect(settle(signature.scheme, claim({ maxClaimableAmount: "1001" }))).rejects.toThrow(
      BatchError.VOUCHER_SIGNATURE,
    );

    const rejected = configured();
    rejected.api.submitRedemption = vi.fn().mockResolvedValue({
      ok: false,
      response: { errorReason: "settlement_pending", success: false },
    });
    await expect(settle(rejected.scheme, claim())).resolves.toMatchObject({
      errorReason: "settlement_pending",
      success: false,
    });

    const unconfirmed = configured();
    unconfirmed.api.fetchChannelsUntil = vi.fn().mockResolvedValue(undefined);
    await expect(settle(unconfirmed.scheme, claim())).resolves.toMatchObject({
      errorReason: "settlement_pending",
      success: false,
      transaction: SIGNATURE,
    });

    const split = configured();
    split.api.assertClaimChannel = vi.fn();
    split.api.resolveTerms = vi
      .fn()
      .mockResolvedValueOnce({
        feePayer: feePayer.address,
        feePayerSigner: feePayer,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: 900,
      })
      .mockResolvedValueOnce({
        feePayer: payer.address,
        feePayerSigner: payer,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: 900,
      });
    const two = claim();
    two.claims.push({ ...two.claims[0] });
    await expect(settle(split.scheme, two)).rejects.toThrow(BatchError.FEE_PAYER_MISMATCH);
  });

  it("prepares and confirms a distribution batch", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const privateApi = internals(scheme);
    privateApi.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    privateApi.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    privateApi.fetchChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 200n, settled: 1_000n } }));
    privateApi.fetchChannelsUntil = vi
      .fn()
      .mockResolvedValue([channel({ settlement: { payoutWatermark: 1_000n, settled: 1_000n } })]);
    privateApi.distributeInstruction = vi.fn().mockResolvedValue({
      accounts: [],
      data: new Uint8Array([7]),
      programAddress: address(USDC_MAINNET_ADDRESS),
    });
    privateApi.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
    const recordActivity = vi.spyOn(scheme.getChannelStorage(), "recordActivity");
    const payload: BatchSettlePayload = {
      type: "settle",
      channels: [{ channelConfig, channelId }],
    };
    await expect(
      scheme.settleDistributions(
        { accepted: requirements(), payload, x402Version: 2 } as never,
        payload,
        requirements(),
      ),
    ).resolves.toMatchObject({
      amount: "800",
      extra: {
        channelStates: [
          {
            balance: "10000",
            channelId,
            payoutWatermark: "1000",
            status: "open",
            totalClaimed: "1000",
            withdrawRequestedAt: 0,
          },
        ],
      },
      success: true,
      transaction: SIGNATURE,
    });
    // Activity is recorded before the sweep is submitted.
    expect(recordActivity).toHaveBeenCalledOnce();
    expect(recordActivity).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId,
        expiresAt: 0,
        network: NETWORK,
        payTo: RECEIVER,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      }),
    );

    // Replaying a sweep that is already fully paid is not new activity.
    recordActivity.mockClear();
    privateApi.readChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 1_000n, settled: 1_000n } }));
    await expect(
      scheme.settleDistributions(
        { accepted: requirements(), payload, x402Version: 2 } as never,
        payload,
        requirements(),
      ),
    ).resolves.toMatchObject({ amount: "800", success: true, transaction: SIGNATURE });
    expect(recordActivity).not.toHaveBeenCalled();
  });

  it("rejects invalid distribution batches at each lifecycle boundary", async () => {
    const payload: BatchSettlePayload = {
      type: "settle",
      channels: [{ channelConfig, channelId }],
    };
    const configured = () => {
      const scheme = new BatchSvmScheme(signer() as never, {
        channelStorage: new InMemoryPaymentChannelStorage(),
      });
      const api = internals(scheme);
      api.resolveTerms = vi.fn().mockResolvedValue({
        feePayer: feePayer.address,
        feePayerSigner: feePayer,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: 900,
      });
      api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
      api.fetchChannel = vi
        .fn()
        .mockResolvedValue(channel({ settlement: { payoutWatermark: 0n, settled: 1_000n } }));
      api.fetchChannelsUntil = vi
        .fn()
        .mockResolvedValue([channel({ settlement: { payoutWatermark: 1_000n, settled: 1_000n } })]);
      api.distributeInstruction = vi.fn().mockResolvedValue({
        accounts: [],
        data: new Uint8Array([7]),
        programAddress: address(RECEIVER),
      });
      api.submitRedemption = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
      return { api, scheme };
    };
    const settle = (scheme: BatchSvmScheme, value = payload) =>
      scheme.settleDistributions(
        { accepted: requirements(), payload: value, x402Version: 2 } as never,
        value,
        requirements(),
      );
    const mismatch = configured();
    mismatch.api.deriveChannelId = vi.fn().mockResolvedValue(payer.address);
    await expect(settle(mismatch.scheme)).rejects.toThrow(BatchError.CHANNEL_ID_MISMATCH);

    const rejected = configured();
    rejected.api.submitRedemption = vi.fn().mockResolvedValue({
      ok: false,
      response: { errorReason: "settlement_pending", success: false },
    });
    await expect(settle(rejected.scheme)).resolves.toMatchObject({ success: false });

    const unconfirmed = configured();
    unconfirmed.api.fetchChannelsUntil = vi.fn().mockResolvedValue(undefined);
    await expect(settle(unconfirmed.scheme)).resolves.toMatchObject({
      amount: "800",
      success: true,
      transaction: SIGNATURE,
    });

    const split = configured();
    split.api.assertClaimChannel = vi.fn();
    split.api.resolveTerms = vi
      .fn()
      .mockResolvedValueOnce({
        feePayer: feePayer.address,
        feePayerSigner: feePayer,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: 900,
      })
      .mockResolvedValueOnce({
        feePayer: payer.address,
        feePayerSigner: payer,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: 900,
      });
    await expect(
      settle(split.scheme, { ...payload, channels: [...payload.channels, ...payload.channels] }),
    ).rejects.toThrow(BatchError.PAYLOAD_TYPE);
  });

  it("rejects a distribution with nothing left to sweep and reports the channel state", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    api.resolveTerms = vi.fn().mockResolvedValue({
      feePayer: feePayer.address,
      feePayerSigner: feePayer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(channel({ settlement: { payoutWatermark: 1_000n, settled: 1_000n } }));
    api.submitRedemption = vi.fn();
    const payload: BatchSettlePayload = {
      type: "settle",
      channels: [{ channelConfig, channelId }],
    };
    const response = await scheme.settleDistributions(
      { accepted: requirements(), payload, x402Version: 2 } as never,
      payload,
      requirements(),
    );
    expect(response).toMatchObject({
      errorReason: BatchError.CUMULATIVE_AMOUNT_MISMATCH,
      success: false,
      transaction: "",
    });
    expect(response.extra).toEqual({
      channelStates: [
        {
          balance: "10000",
          channelId,
          payoutWatermark: "1000",
          status: "open",
          totalClaimed: "1000",
          withdrawRequestedAt: 0,
        },
      ],
    });
    expect(api.submitRedemption).not.toHaveBeenCalled();
  });

  it("reports redemption channel states from the decoded channel", () => {
    const sealed = channel({
      settlement: { payoutWatermark: 0n, settled: 2_000n },
      status: ChannelStatus.Sealed,
    });
    const open = channel({ settlement: { payoutWatermark: 1_000n, settled: 3_000n } });
    expect([distributedSnapshot("a", open), distributedSnapshot("b", sealed)]).toEqual([
      {
        balance: "10000",
        channelId: "a",
        payoutWatermark: "3000",
        status: "open",
        totalClaimed: "3000",
        withdrawRequestedAt: 0,
      },
      {
        balance: "10000",
        channelId: "b",
        payoutWatermark: "2000",
        status: "distributed",
        totalClaimed: "2000",
        withdrawRequestedAt: 0,
      },
    ]);
    expect(redemptionSnapshot("b", sealed)).toMatchObject({
      payoutWatermark: "0",
      status: "sealed",
    });
    const closing = redemptionSnapshot(
      "c",
      channel({ closureStartedAt: 7n, status: ChannelStatus.Closing }),
    );
    expect(closing).toMatchObject({ status: "closing", withdrawRequestedAt: 7 });
  });

  it("reports no channel states when a status byte is unrecognized", () => {
    const unknown = channel({ status: 99 as ChannelStatus });
    expect(redemptionSnapshot("a", unknown)).toBeUndefined();
    expect(distributedSnapshot("a", unknown)).toBeUndefined();
    expect(
      completeStates(
        [{ channelId: "a" }, { channelId: "b" }],
        [channel(), unknown],
        redemptionSnapshot,
      ),
    ).toBeUndefined();
  });

  it("rejects empty and oversized redemption batches", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const emptyClaims: BatchClaimPayload = { claims: [], type: "claim" };
    await expect(
      scheme.settleClaims(
        { accepted: requirements(), payload: emptyClaims, x402Version: 2 } as never,
        emptyClaims,
        requirements(),
      ),
    ).rejects.toThrow(BatchError.FEE_PAYER_MISMATCH);

    const oversized: BatchSettlePayload = {
      type: "settle",
      channels: Array.from({ length: MAX_CHANNELS_PER_SETTLE_TX + 1 }, () => ({
        channelConfig,
        channelId,
        payoutWatermark: "0",
        settled: "1",
      })),
    };
    await expect(
      scheme.settleDistributions(
        { accepted: requirements(), payload: oversized, x402Version: 2 } as never,
        oversized,
        requirements(),
      ),
    ).rejects.toThrow(/invalid channel batch/);
  });

  it("persists, reconciles, and forgets durable broadcast signatures", async () => {
    const facilitatorSigner = signer();
    const scheme = new BatchSvmScheme(facilitatorSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const privateApi = internals(scheme);
    const first = await privateApi.broadcastDurably(
      "key",
      NETWORK,
      payer.address,
      async onBroadcast => {
        await onBroadcast(SIGNATURE, "signed-wire");
        return SIGNATURE;
      },
    );
    expect(first).toMatchObject({ ok: true, signature: SIGNATURE });

    const pendingStore = {
      delete: vi.fn().mockResolvedValue(undefined),
      get: vi
        .fn()
        .mockImplementation(async (key: string) =>
          key.endsWith(":completed") ? undefined : SIGNATURE,
        ),
      set: vi.fn().mockResolvedValue(undefined),
    };
    const recovering = new BatchSvmScheme(facilitatorSigner as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
      pendingSettlementStore: pendingStore,
    });
    await expect(
      internals(recovering).broadcastDurably("key", NETWORK, payer.address, vi.fn()),
    ).resolves.toMatchObject({ ok: true, signature: SIGNATURE });
    expect(facilitatorSigner.confirmTransaction).toHaveBeenCalledWith(SIGNATURE, NETWORK, {
      searchTransactionHistory: true,
    });
    expect(pendingStore.delete).not.toHaveBeenCalled();
  });

  it("distinguishes pre-broadcast, pending, and onchain-terminal failures", async () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme);
    await expect(
      api.broadcastDurably("ordinary", NETWORK, payer.address, async () => {
        throw new Error("send failed");
      }),
    ).rejects.toThrow("send failed");
    await expect(
      api.broadcastDurably("pending", NETWORK, payer.address, async () => {
        throw new ChannelBroadcastConfirmationError(SIGNATURE, new Error("timeout"));
      }),
    ).resolves.toMatchObject({
      ok: false,
      response: { errorReason: "settlement_pending", transaction: SIGNATURE },
    });

    const terminalStore = {
      delete: vi.fn().mockResolvedValue(undefined),
      get: vi
        .fn()
        .mockImplementation(async (key: string) =>
          key.endsWith(":completed") ? undefined : SIGNATURE,
        ),
      set: vi.fn().mockResolvedValue(undefined),
    };
    const terminal = new BatchSvmScheme(
      signer({
        confirmTransaction: vi.fn().mockRejectedValue(new TransactionOnchainFailureError("failed")),
      }) as never,
      {
        channelStorage: new InMemoryPaymentChannelStorage(),
        pendingSettlementStore: terminalStore,
      },
    );
    await expect(
      internals(terminal).broadcastDurably("terminal", NETWORK, payer.address, vi.fn()),
    ).resolves.toMatchObject({
      ok: false,
      response: { errorReason: "transaction_failed", transaction: SIGNATURE },
    });
    expect(terminalStore.delete).toHaveBeenCalled();

    const retryStore = {
      delete: vi.fn().mockRejectedValue(new Error("delete failed")),
      get: vi
        .fn()
        .mockImplementation(async (key: string) =>
          key.endsWith(":completed") ? undefined : SIGNATURE,
        ),
      set: vi.fn().mockResolvedValue(undefined),
    };
    const retry = new BatchSvmScheme(
      signer({ confirmTransaction: vi.fn().mockRejectedValue(new Error("timeout")) }) as never,
      {
        channelStorage: new InMemoryPaymentChannelStorage(),
        pendingSettlementStore: retryStore,
      },
    );
    await expect(
      internals(retry).broadcastDurably("retry", NETWORK, payer.address, vi.fn()),
    ).resolves.toMatchObject({ ok: false, response: { errorReason: "settlement_pending" } });
  });

  it("rejects invalid expiry, fee payer, deposit, and distribution arithmetic", () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: new InMemoryPaymentChannelStorage(),
    });
    const api = internals(scheme) as FacilitatorInternals & {
      resolveFeePayer(value: string): unknown;
      assertDepositChannel(value: Channel, validated: unknown, req: PaymentRequirements): void;
    };
    expect(() => api.assertExpiry(1)).toThrow(BatchError.VOUCHER_EXPIRY);
    expect(() => api.resolveFeePayer(payer.address)).toThrow(BatchError.FEE_PAYER_MISMATCH);
    expect(() =>
      api.assertDepositChannel(
        channel({ deposit: 1n }),
        {
          expectedDeposit: 2n,
          payload: { channelConfig },
          terms: {
            feePayer: feePayer.address,
            feePayerSigner: feePayer,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
            withdrawDelay: 900,
          },
        },
        requirements(),
      ),
    ).toThrow(/confirmed deposit mismatch/);
    expect(() => calculateDistributionAmount([{ payoutWatermark: 2n, settled: 1n }])).toThrow(
      /payout watermark exceeds/,
    );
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
