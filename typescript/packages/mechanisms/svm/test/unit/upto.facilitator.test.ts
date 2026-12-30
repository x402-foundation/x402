import { address, generateKeyPairSigner } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token-2022";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const channelMocks = vi.hoisted(() => ({
  broadcastOpen: vi.fn(),
  channelExists: vi.fn(),
  fetchAndVerifyOpenChannel: vi.fn(),
  simulateOpenSettleDistribute: vi.fn(),
  submitChannelTransactionWithSigner: vi.fn(),
}));

const chain = vi.hoisted(() => ({ readAccount: vi.fn() }));

vi.mock("../../src/payment-channels/facilitator", async () => {
  const actual = await vi.importActual<typeof import("../../src/payment-channels/facilitator")>(
    "../../src/payment-channels/facilitator",
  );
  return {
    ...actual,
    broadcastOpen: channelMocks.broadcastOpen,
    channelExists: channelMocks.channelExists,
    fetchAndVerifyOpenChannel: channelMocks.fetchAndVerifyOpenChannel,
    simulateOpenSettleDistribute: channelMocks.simulateOpenSettleDistribute,
    submitChannelTransactionWithSigner: channelMocks.submitChannelTransactionWithSigner,
  };
});

vi.mock("../../src/utils", async () => {
  const actual = await vi.importActual<typeof import("../../src/utils")>("../../src/utils");
  return {
    ...actual,
    createRpcClient: () => ({
      getSlot: () => ({ send: async () => 123_456_789n }),
      getLatestBlockhash: () => ({
        send: async () => ({
          value: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 1n },
        }),
      }),
      getAccountInfo: (account: string) => ({
        send: async () => ({ value: await chain.readAccount(account) }),
      }),
      getProgramAccounts: () => ({ send: async () => [] }),
      simulateTransaction: () => ({ send: async () => ({ value: { err: null } }) }),
      sendTransaction: () => ({ send: async () => USDC_MAINNET_ADDRESS }),
      getSignatureStatuses: () => ({
        send: async () => ({ value: [{ err: null, confirmationStatus: "confirmed" }] }),
      }),
    }),
  };
});

import { TOKEN_PROGRAM_ADDRESS, SOLANA_DEVNET_CAIP2 } from "../../src/constants";
import { USDC_DEVNET_ADDRESS, USDC_MAINNET_ADDRESS } from "../../src/defaultAssets";
import { buildOpenPaymentChannelTransaction } from "../../src/payment-channels/open";
import { signVoucher } from "../../src/payment-channels/voucher";
import { toFacilitatorSvmSigner } from "../../src/signer";
import type { FacilitatorSvmSigner } from "../../src/signer";
import {
  ERR_AUTHORIZER_ADDRESS_MISMATCH,
  ERR_AUTHORIZER_NOT_CONFIGURED,
  ERR_CHANNEL_ALREADY_OPEN,
  ERR_CHANNEL_BROADCAST,
  ERR_DELEGATED_AUTH_STORE,
  ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
  ERR_EXPIRES_AT_MISMATCH,
  ERR_CHANNEL_LIFETIME_EXCEEDED,
  ERR_PAYLOAD_TYPE,
  ERR_UNEXPECTED_VOUCHER,
  UptoSvmScheme,
} from "../../src/upto/facilitator/scheme";
import { ErrSettlementPending } from "../../src/exact/facilitator/errors";
import {
  ChannelSimulationError as SettlementSimulationError,
  SettlementConfirmationTimeoutError,
} from "../../src/payment-channels/facilitator";
import {
  InMemoryPaymentChannelStorage,
  type PaymentChannelRecord,
  type PaymentChannelStorage,
} from "../../src/payment-channels/storage";
import {
  DEFAULT_FACILITATOR_TRANSACTION_VERSION,
  resolveFacilitatorTransactionVersion,
  UptoSvmRentCleanupManager,
} from "../../src/upto/facilitator/rentCleanupManager";
import type { UptoSvmPayloadV2 } from "../../src/types";
import { peekWireTransactionVersion } from "../../src/utils";
import { tokenAccountInfo } from "./helpers/tokenAccount";
import { challengeExpiresAt, depositAtaReader, MAX_TIMEOUT_SECONDS } from "./upto.testUtils";

const OPEN_SLOT = 123_456_789n;
const WITHDRAW_DELAY = 900;

function channelStorage(overrides: Partial<PaymentChannelStorage> = {}): PaymentChannelStorage {
  return {
    delete: vi.fn(),
    get: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    recordActivity: vi.fn(),
    recordOpen: vi.fn(async (record: PaymentChannelRecord) => ({ record, revertToken: "1" })),
    revertOpen: vi.fn(),
    ...overrides,
  };
}

describe("facilitatorTransactionVersion", () => {
  it("defaults an unset version to v1 and passes 0 or 1 through", () => {
    expect(resolveFacilitatorTransactionVersion(undefined)).toBe(
      DEFAULT_FACILITATOR_TRANSACTION_VERSION,
    );
    expect(resolveFacilitatorTransactionVersion(0)).toBe(0);
    expect(resolveFacilitatorTransactionVersion(1)).toBe(1);
  });

  it.each([-1, 2, 3])("throws at construction for invalid version %d", async version => {
    const feePayer = await generateKeyPairSigner();
    const signer = toFacilitatorSvmSigner(feePayer);

    expect(
      () => new UptoSvmScheme(signer, { facilitatorTransactionVersion: version as never }),
    ).toThrow("facilitatorTransactionVersion must be 0 or 1");
    expect(
      () =>
        new UptoSvmRentCleanupManager({
          facilitatorTransactionVersion: version as never,
          network: SOLANA_DEVNET_CAIP2,
          signer,
          storage: new InMemoryPaymentChannelStorage(),
        }),
    ).toThrow("facilitatorTransactionVersion must be 0 or 1");
  });
});

describe("UptoSvmScheme facilitator channel lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    channelMocks.channelExists.mockResolvedValue(false);
    channelMocks.simulateOpenSettleDistribute.mockResolvedValue(undefined);
    channelMocks.broadcastOpen.mockResolvedValue(USDC_MAINNET_ADDRESS);
    channelMocks.submitChannelTransactionWithSigner.mockResolvedValue(USDC_MAINNET_ADDRESS);
  });

  async function buildFixture(
    config: ConstructorParameters<typeof UptoSvmScheme>[1] = {},
    keys?: { receiverAuthorizer?: Awaited<ReturnType<typeof generateKeyPairSigner>> },
  ) {
    const payer = await generateKeyPairSigner();
    const feePayer = await generateKeyPairSigner();
    const receiverAuthorizer = keys?.receiverAuthorizer ?? (await generateKeyPairSigner());
    const open = await buildOpenPaymentChannelTransaction({
      authorizedSigner: receiverAuthorizer.address,
      blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 0n },
      deposit: 1_000_000n,
      feePayer: feePayer.address,
      gracePeriod: WITHDRAW_DELAY,
      mint: USDC_DEVNET_ADDRESS,
      openSlot: OPEN_SLOT,
      payee: feePayer.address,
      payer,
      recipients: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const requirements: PaymentRequirements = {
      scheme: "upto",
      network: SOLANA_DEVNET_CAIP2,
      asset: USDC_DEVNET_ADDRESS,
      amount: "1000000",
      payTo: receiverAuthorizer.address,
      maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
      extra: {
        feePayer: feePayer.address,
        recentSlot: OPEN_SLOT.toString(),
        receiverAuthorizer: receiverAuthorizer.address,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
        withdrawDelay: WITHDRAW_DELAY,
      },
    };
    const uptoPayload: UptoSvmPayloadV2 = {
      authorizedSigner: receiverAuthorizer.address,
      channelId: open.channelId,
      deposit: "1000000",
      expiresAt: challengeExpiresAt(),
      from: payer.address,
      maxAmount: "1000000",
      nonce: open.salt.toString(),
      openSlot: OPEN_SLOT.toString(),
      openTransaction: open.transaction,
      validAfter: 0,
    };
    const payload: PaymentPayload = {
      x402Version: 2,
      accepted: requirements,
      payload: uptoPayload as unknown as Record<string, unknown>,
    };
    channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
      authorizedSigner: receiverAuthorizer.address,
      channelId: open.channelId,
      deposit: 1_000_000n,
      mint: requirements.asset,
      openSlot: OPEN_SLOT,
      payee: feePayer.address,
      payer: payer.address,
      rentPayer: feePayer.address,
      splits: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
    });
    chain.readAccount.mockImplementation(
      depositAtaReader(payer.address, receiverAuthorizer.address),
    );
    const facilitator = new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), config);
    return { facilitator, feePayer, payload, requirements, receiverAuthorizer, uptoPayload };
  }

  it("settles without a prior verify on the same instance when the channel is open", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture();

    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        {
          ...payload,
          payload: { ...uptoPayload, voucherSignature },
        },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({ success: true, amount: "0" });

    expect(channelMocks.fetchAndVerifyOpenChannel).toHaveBeenCalledTimes(1);
    expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
  });

  it("passes the configured settle compute budget through to submitSettle", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture({
        computeUnitPriceMicroLamports: 7,
        settleComputeUnitLimit: 123_456,
      });

    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        {
          ...payload,
          payload: { ...uptoPayload, voucherSignature },
        },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({ success: true });

    expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      SOLANA_DEVNET_CAIP2,
      expect.anything(),
      expect.objectContaining({
        computeUnitLimit: 123_456,
        computeUnitPriceMicroLamports: 7,
      }),
    );
  });

  it.each([
    ["unset defaults to v1", undefined, 1],
    ["explicit v1", 1, 1],
    ["explicit v0", 0, 0],
  ] as const)(
    "claim settle builds the configured facilitator transaction version: %s",
    async (_name, facilitatorTransactionVersion, wantVersion) => {
      const { feePayer, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      const actual = await vi.importActual<typeof import("../../src/payment-channels/facilitator")>(
        "../../src/payment-channels/facilitator",
      );
      channelMocks.submitChannelTransactionWithSigner.mockImplementation(
        actual.submitChannelTransactionWithSigner,
      );
      const sendTransaction = vi.fn().mockResolvedValue(USDC_MAINNET_ADDRESS);
      const signer = {
        ...toFacilitatorSvmSigner(feePayer),
        getLatestBlockhash: async () => ({
          blockhash: USDC_MAINNET_ADDRESS,
          lastValidBlockHeight: 1n,
        }),
        simulateTransaction: vi.fn().mockResolvedValue(undefined),
        sendTransaction,
        confirmTransaction: vi.fn().mockResolvedValue(undefined),
      };
      const facilitator = new UptoSvmScheme(signer, { facilitatorTransactionVersion });

      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      await expect(
        facilitator.settle(
          {
            ...payload,
            payload: { ...uptoPayload, voucherSignature },
          },
          { ...requirements, amount: "0" },
        ),
      ).resolves.toMatchObject({ success: true });

      expect(sendTransaction).toHaveBeenCalledOnce();
      expect(peekWireTransactionVersion(sendTransaction.mock.calls[0]![0])).toBe(wantVersion);
    },
  );

  it("passes the configured channel-read policy through to fetchAndVerifyOpenChannel", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture({
        channelReadMaxAttempts: 8,
        channelReadBackoffStepMs: 50,
      });

    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        {
          ...payload,
          payload: { ...uptoPayload, voucherSignature },
        },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({ success: true });

    expect(channelMocks.fetchAndVerifyOpenChannel).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { maxAttempts: 8, backoffStepMs: 50 },
    );
  });

  it("rejects settlement that exceeds the signed ceiling without touching the chain", async () => {
    const { facilitator, payload, requirements } = await buildFixture();

    await expect(
      facilitator.settle(payload, { ...requirements, amount: "1000001" }),
    ).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_payload_settlement_exceeds_amount",
    });
    expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
  });

  it("verify is read-only and never broadcasts", async () => {
    const { facilitator, payload, requirements } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(false);

    await expect(facilitator.verify(payload, requirements)).resolves.toMatchObject({
      isValid: true,
    });
    await expect(facilitator.verify(payload, requirements)).resolves.toMatchObject({
      isValid: true,
    });
    expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    // The channel-exists read is the deposit settle's own refusal, run read-only.
    expect(channelMocks.channelExists).toHaveBeenCalledTimes(2);
    expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    expect(channelMocks.simulateOpenSettleDistribute).not.toHaveBeenCalled();
  });

  it("verify accepts openSlot as the JSON number the scheme types it as", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(false);
    await expect(
      facilitator.verify(
        { ...payload, payload: { ...uptoPayload, openSlot: Number(uptoPayload.openSlot) } },
        requirements,
      ),
    ).resolves.toMatchObject({ isValid: true });
    for (const openSlot of [-1, 1.5, null]) {
      await expect(
        facilitator.verify({ ...payload, payload: { ...uptoPayload, openSlot } }, requirements),
      ).resolves.toMatchObject({ invalidReason: "unsupported_payload_type", isValid: false });
    }
  });

  it("advertises its configured accepted set and refuses an invalid one", async () => {
    const signer = toFacilitatorSvmSigner(await generateKeyPairSigner());
    const narrowed = new UptoSvmScheme(signer, { transactionVersions: [0] });
    expect(narrowed.getExtra(SOLANA_DEVNET_CAIP2)).toMatchObject({ transactionVersions: [0] });
    expect(() => new UptoSvmScheme(signer, { transactionVersions: [2] as never })).toThrow(
      /non-empty list of 0 and\/or 1/,
    );
  });

  it("verify refuses an open whose channel already exists", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(true);

    await expect(facilitator.verify(payload, requirements)).resolves.toEqual({
      isValid: false,
      invalidReason: ERR_CHANNEL_ALREADY_OPEN,
      payer: uptoPayload.from,
    });
    expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
  });

  it("rejects maxTimeoutSeconds above maxChannelLifetimeSecs", async () => {
    const { facilitator, payload, requirements } = await buildFixture();
    await expect(
      facilitator.verify(payload, { ...requirements, maxTimeoutSeconds: 7_200 }),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ERR_CHANNEL_LIFETIME_EXCEEDED,
    });
  });

  it("rejects expiresAt remaining above maxChannelLifetimeSecs", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    await expect(
      facilitator.verify(
        {
          ...payload,
          payload: { ...uptoPayload, expiresAt: challengeExpiresAt(4_000) },
        },
        requirements,
      ),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ERR_CHANNEL_LIFETIME_EXCEEDED,
    });
  });

  it("rejects expiresAt beyond maxTimeoutSeconds", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    await expect(
      facilitator.verify(
        {
          ...payload,
          payload: {
            ...uptoPayload,
            expiresAt: challengeExpiresAt(MAX_TIMEOUT_SECONDS + 600),
          },
        },
        requirements,
      ),
    ).resolves.toMatchObject({
      isValid: false,
      invalidReason: ERR_EXPIRES_AT_MISMATCH,
    });
  });

  it("rejects when maxTimeoutSeconds exceeds a tighter maxChannelLifetimeSecs", async () => {
    const { facilitator, payload, requirements } = await buildFixture({
      maxChannelLifetimeSecs: 120,
    });
    await expect(facilitator.verify(payload, requirements)).resolves.toMatchObject({
      isValid: false,
      invalidReason: ERR_CHANNEL_LIFETIME_EXCEEDED,
    });
  });

  it("rejects deposit settle when the channel already exists", async () => {
    const { facilitator, payload, requirements } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(true);

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: false,
      errorReason: ERR_CHANNEL_ALREADY_OPEN,
    });
    expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    expect(channelMocks.simulateOpenSettleDistribute).not.toHaveBeenCalled();
    expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
  });

  it("rejects concurrent deposit settles for the same channel", async () => {
    const { facilitator, payload, requirements } = await buildFixture();

    const results = await Promise.all([
      facilitator.settle(payload, requirements),
      facilitator.settle(payload, requirements),
    ]);

    const successes = results.filter(r => r.success);
    const duplicates = results.filter(r => r.errorReason === "duplicate_settlement");
    expect(successes).toHaveLength(1);
    expect(duplicates).toHaveLength(1);
    expect(channelMocks.broadcastOpen).toHaveBeenCalledTimes(1);
  });

  it("does not let a successful deposit claim-cache-block the later claim settle", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture();

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: true,
    });
    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        { ...payload, payload: { ...uptoPayload, voucherSignature } },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({ success: true, amount: "0" });
    expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
  });

  it("indexes the channel on deposit settle and retains it after claim", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture();

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: true,
    });
    const stored = await facilitator
      .getChannelStorage()
      .get(SOLANA_DEVNET_CAIP2, uptoPayload.channelId);
    expect(stored).toMatchObject({
      channelId: uptoPayload.channelId,
      payTo: requirements.payTo,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      network: requirements.network,
      expiresAt: uptoPayload.expiresAt,
    });
    const lastActivityAt = stored!.lastActivityAt;
    const expiresAt = stored!.expiresAt;

    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        { ...payload, payload: { ...uptoPayload, voucherSignature } },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({ success: true });

    const afterSettle = await facilitator
      .getChannelStorage()
      .get(SOLANA_DEVNET_CAIP2, uptoPayload.channelId);
    expect(afterSettle).toBeDefined();
    expect(afterSettle!.lastActivityAt).toBe(lastActivityAt);
    expect(afterSettle!.expiresAt).toBe(expiresAt);
  });

  it("simulates open + settle + distribute before broadcasting a fresh open on deposit settle", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(false);

    const callOrder: string[] = [];
    channelMocks.simulateOpenSettleDistribute.mockImplementation(async () => {
      callOrder.push("simulateOpenSettleDistribute");
    });
    channelMocks.broadcastOpen.mockImplementation(async () => {
      callOrder.push("broadcastOpen");
      return USDC_MAINNET_ADDRESS as never;
    });

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: true,
      transaction: USDC_MAINNET_ADDRESS,
      amount: "1000000",
    });

    expect(callOrder).toEqual(["simulateOpenSettleDistribute", "broadcastOpen"]);
    expect(channelMocks.simulateOpenSettleDistribute).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      SOLANA_DEVNET_CAIP2,
      expect.objectContaining({
        openTransactionBase64: uptoPayload.openTransaction,
        channel: expect.objectContaining({
          channelId: uptoPayload.channelId,
          payer: uptoPayload.from,
        }),
      }),
    );
  });

  it("does not broadcast open when composite settlement simulation fails on deposit", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(false);
    channelMocks.simulateOpenSettleDistribute.mockRejectedValue(
      new Error("zero-charge settlement simulation failed: missing treasury ATA"),
    );

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_settlement_simulation",
    });
    expect(channelMocks.simulateOpenSettleDistribute).toHaveBeenCalledTimes(1);
    expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    expect(
      await facilitator.getChannelStorage().get(SOLANA_DEVNET_CAIP2, uptoPayload.channelId),
    ).toBeUndefined();
  });

  it.each([
    ["missing", null, /missing recipient ATA/],
    ["frozen", { state: 2 }, /recipient ATA \w+ is frozen/],
    ["unreadable", "429", /read recipient ATA \w+: 429/],
  ])(
    "refuses the deposit while the payTo token account is %s, then accepts it once usable",
    async (_label, override, message) => {
      const { facilitator, payload, requirements } = await buildFixture();
      const healthy = chain.readAccount.getMockImplementation()!;
      const [payToAta] = await findAssociatedTokenPda({
        mint: address(requirements.asset),
        owner: address(requirements.payTo),
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      chain.readAccount.mockImplementation(async (account: string) => {
        if (account !== payToAta) return healthy(account);
        if (typeof override === "string") throw new Error(override);
        return (
          override &&
          tokenAccountInfo({ mint: requirements.asset, owner: requirements.payTo, ...override })
        );
      });

      await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
        success: false,
        errorReason: "invalid_upto_svm_settlement_simulation",
        errorMessage: expect.stringMatching(message),
      });
      expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();

      chain.readAccount.mockImplementation(healthy);
      await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
        success: true,
      });
      expect(channelMocks.broadcastOpen).toHaveBeenCalledTimes(1);
    },
  );

  it("reverts the channel row when open broadcast is rejected and retries", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    channelMocks.channelExists.mockResolvedValue(false);
    channelMocks.broadcastOpen.mockRejectedValueOnce(new Error("sendTransaction failed"));

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_channel_broadcast",
    });
    expect(channelMocks.simulateOpenSettleDistribute).toHaveBeenCalledTimes(1);
    expect(channelMocks.broadcastOpen).toHaveBeenCalledTimes(1);
    expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    expect(
      await facilitator.getChannelStorage().get(SOLANA_DEVNET_CAIP2, uptoPayload.channelId),
    ).toBeUndefined();

    channelMocks.broadcastOpen.mockResolvedValue(USDC_MAINNET_ADDRESS as never);
    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: true,
    });
    expect(channelMocks.broadcastOpen).toHaveBeenCalledTimes(2);
  });

  it("keeps the channel indexed when post-open rebind fails and allows deposit retry", async () => {
    const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
    channelMocks.fetchAndVerifyOpenChannel.mockRejectedValueOnce(
      new Error("channel deposit 0 != expected 1000000"),
    );

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_channel_state",
    });
    expect(
      await facilitator.getChannelStorage().get(SOLANA_DEVNET_CAIP2, uptoPayload.channelId),
    ).toMatchObject({
      channelId: uptoPayload.channelId,
    });

    await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
      success: true,
    });
  });

  it("returns state_mismatch at claim settle when the channel cannot be rebound", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture();
    channelMocks.fetchAndVerifyOpenChannel.mockRejectedValue(new Error("channel is not open"));
    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });

    await expect(
      facilitator.settle(
        { ...payload, payload: { ...uptoPayload, voucherSignature } },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_channel_state",
    });
  });

  it("rejects a missing voucher signature on non-deposit settle", async () => {
    const { facilitator, payload, requirements } = await buildFixture();
    await expect(
      facilitator.settle(payload, { ...requirements, amount: "0" }),
    ).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_payload_missing_voucher",
    });
    expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
  });

  it("rejects a forged voucher signature at claim settle", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture();
    const forged = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 1n, // wrong amount vs settle requirements
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        { ...payload, payload: { ...uptoPayload, voucherSignature: forged } },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({
      success: false,
      errorReason: "invalid_upto_svm_payload_voucher_signature",
    });
  });

  it("accepts a zero-amount claim settle with an explicit voucher for 0", async () => {
    const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
      await buildFixture();
    const voucherSignature = await signVoucher(receiverAuthorizer, {
      channelId: uptoPayload.channelId,
      cumulativeAmount: 0n,
      expiresAt: BigInt(uptoPayload.expiresAt),
    });
    await expect(
      facilitator.settle(
        { ...payload, payload: { ...uptoPayload, voucherSignature } },
        { ...requirements, amount: "0" },
      ),
    ).resolves.toMatchObject({ success: true, amount: "0" });
    // Zero-charge path: no voucher is submitted onchain (has_voucher = 0).
    expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalled();
  });

  describe("payout accounts at claim", () => {
    async function claimFixture(amount: bigint) {
      const fixture = await buildFixture();
      const { payload, receiverAuthorizer, requirements, uptoPayload } = fixture;
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: amount,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      const claim = () =>
        fixture.facilitator.settle(
          { ...payload, payload: { ...uptoPayload, voucherSignature } },
          { ...requirements, amount: amount.toString() },
        );
      const healthy = chain.readAccount.getMockImplementation()!;
      const breakAccount = async (owner: string, override: { state: number } | string | null) => {
        const [ata] = await findAssociatedTokenPda({
          mint: address(requirements.asset),
          owner: address(owner),
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        });
        chain.readAccount.mockImplementation(async (account: string) => {
          if (account !== ata) return healthy(account);
          if (typeof override === "string") throw new Error(override);
          return override && tokenAccountInfo({ mint: requirements.asset, owner, ...override });
        });
      };
      const repair = () => chain.readAccount.mockImplementation(healthy);
      return { ...fixture, breakAccount, claim, repair };
    }

    it.each([
      ["missing", null, /missing recipient ATA/],
      ["frozen", { state: 2 }, /recipient ATA \w+ is frozen/],
      ["unreadable", "429", /read recipient ATA \w+: 429/],
    ])(
      "refuses the claim while the payTo token account is %s, then settles it once usable",
      async (_label, override, message) => {
        const { breakAccount, claim, repair, requirements } = await claimFixture(1858n);
        await breakAccount(requirements.payTo, override);

        await expect(claim()).resolves.toMatchObject({
          success: false,
          errorReason: "invalid_upto_svm_settlement_simulation",
          errorMessage: expect.stringMatching(message),
        });
        expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();

        repair();
        await expect(claim()).resolves.toMatchObject({ success: true, amount: "1858" });
        expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
      },
    );

    it("settles the claim when the payer has closed their own token account", async () => {
      const { breakAccount, claim, uptoPayload } = await claimFixture(1858n);
      await breakAccount(uptoPayload.from, null);
      await expect(claim()).resolves.toMatchObject({ success: true, amount: "1858" });
    });

    it("refunds a zero charge without a usable payTo token account", async () => {
      const { breakAccount, claim, requirements } = await claimFixture(0n);
      await breakAccount(requirements.payTo, null);
      await expect(claim()).resolves.toMatchObject({ success: true, amount: "0" });
    });
  });

  describe("duplicate settlement cache", () => {
    async function settleWithAmount(
      facilitator: UptoSvmScheme,
      payload: PaymentPayload,
      requirements: PaymentRequirements,
      receiverAuthorizer: Awaited<ReturnType<typeof generateKeyPairSigner>>,
      uptoPayload: UptoSvmPayloadV2,
      amount: string,
    ) {
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: BigInt(amount),
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      return facilitator.settle(
        { ...payload, payload: { ...uptoPayload, voucherSignature } },
        { ...requirements, amount },
      );
    }

    it("rejects a replayed settle for the same channel after the first claim", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();

      await expect(
        settleWithAmount(facilitator, payload, requirements, receiverAuthorizer, uptoPayload, "0"),
      ).resolves.toMatchObject({ success: true, amount: "0" });
      await expect(
        settleWithAmount(facilitator, payload, requirements, receiverAuthorizer, uptoPayload, "0"),
      ).resolves.toMatchObject({
        success: false,
        errorReason: "duplicate_settlement",
      });
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
    });

    it("rejects concurrent settles with different valid amounts after one claim", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();

      const results = await Promise.all([
        settleWithAmount(
          facilitator,
          payload,
          requirements,
          receiverAuthorizer,
          uptoPayload,
          "100",
        ),
        settleWithAmount(
          facilitator,
          payload,
          requirements,
          receiverAuthorizer,
          uptoPayload,
          "200",
        ),
      ]);

      const successes = results.filter(r => r.success);
      const duplicates = results.filter(r => r.errorReason === "duplicate_settlement");
      expect(successes).toHaveLength(1);
      expect(duplicates).toHaveLength(1);
      expect(["100", "200"]).toContain(successes[0]?.amount);
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
    });

    it("does not claim the cache for an invalid voucher", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      const forged = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 1n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });

      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, voucherSignature: forged } },
          { ...requirements, amount: "0" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: "invalid_upto_svm_payload_voucher_signature",
      });
      expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();

      await expect(
        settleWithAmount(facilitator, payload, requirements, receiverAuthorizer, uptoPayload, "0"),
      ).resolves.toMatchObject({ success: true, amount: "0" });
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
    });

    it("does not claim the cache when the channel is not open", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      channelMocks.fetchAndVerifyOpenChannel.mockRejectedValueOnce(
        new Error("channel is not open"),
      );

      await expect(
        settleWithAmount(facilitator, payload, requirements, receiverAuthorizer, uptoPayload, "0"),
      ).resolves.toMatchObject({
        success: false,
        errorReason: "invalid_upto_svm_channel_state",
      });
      expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();

      await expect(
        settleWithAmount(facilitator, payload, requirements, receiverAuthorizer, uptoPayload, "0"),
      ).resolves.toMatchObject({ success: true, amount: "0" });
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
    });
  });

  describe("review fixes", () => {
    it.each([
      ["empty string", ""],
      ["malformed base58", "not-valid-base58!!!"],
    ])(
      "rejects client voucherSignature at verify (%s) without touching the chain",
      async (_label, voucherSignature) => {
        const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
        await expect(
          facilitator.verify(
            {
              ...payload,
              payload: { ...uptoPayload, voucherSignature },
            },
            requirements,
          ),
        ).resolves.toMatchObject({
          isValid: false,
          invalidReason: ERR_UNEXPECTED_VOUCHER,
        });
        expect(channelMocks.channelExists).not.toHaveBeenCalled();
        expect(channelMocks.simulateOpenSettleDistribute).not.toHaveBeenCalled();
        expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
        expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
      },
    );

    it("rejects a well-formed client voucher at verify without touching the chain", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      await expect(
        facilitator.verify(
          {
            ...payload,
            payload: { ...uptoPayload, voucherSignature },
          },
          requirements,
        ),
      ).resolves.toMatchObject({
        isValid: false,
        invalidReason: ERR_UNEXPECTED_VOUCHER,
      });
      expect(channelMocks.channelExists).not.toHaveBeenCalled();
      expect(channelMocks.simulateOpenSettleDistribute).not.toHaveBeenCalled();
      expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
      expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
    });

    it("accepts verify payloads that omit voucherSignature", async () => {
      const { facilitator, payload, requirements } = await buildFixture();
      await expect(facilitator.verify(payload, requirements)).resolves.toMatchObject({
        isValid: true,
      });
      expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    });

    it("succeeds a claim without writing channel storage", async () => {
      const settleSignature = "SettleSig1111111111111111111111111111111111";
      const onStorageError = vi.fn();
      channelMocks.submitChannelTransactionWithSigner.mockResolvedValue(settleSignature);
      const failingStorage = channelStorage({
        recordActivity: vi.fn().mockRejectedValue(new Error("storage unavailable")),
        recordOpen: vi.fn().mockRejectedValue(new Error("storage unavailable")),
      });
      const feePayer = await generateKeyPairSigner();
      const fixture = await (async () => {
        const payer = await generateKeyPairSigner();
        const receiverAuthorizer = await generateKeyPairSigner();
        const open = await buildOpenPaymentChannelTransaction({
          authorizedSigner: receiverAuthorizer.address,
          blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 0n },
          deposit: 1_000_000n,
          feePayer: feePayer.address,
          gracePeriod: WITHDRAW_DELAY,
          mint: USDC_DEVNET_ADDRESS,
          openSlot: OPEN_SLOT,
          payee: feePayer.address,
          payer,
          recipients: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        });
        const requirements: PaymentRequirements = {
          scheme: "upto",
          network: SOLANA_DEVNET_CAIP2,
          asset: USDC_DEVNET_ADDRESS,
          amount: "1000000",
          payTo: receiverAuthorizer.address,
          maxTimeoutSeconds: 300,
          extra: {
            feePayer: feePayer.address,
            recentSlot: OPEN_SLOT.toString(),
            receiverAuthorizer: receiverAuthorizer.address,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
            withdrawDelay: WITHDRAW_DELAY,
          },
        };
        const uptoPayload: UptoSvmPayloadV2 = {
          authorizedSigner: receiverAuthorizer.address,
          channelId: open.channelId,
          deposit: "1000000",
          expiresAt: challengeExpiresAt(),
          from: payer.address,
          maxAmount: "1000000",
          nonce: open.salt.toString(),
          openSlot: OPEN_SLOT.toString(),
          openTransaction: open.transaction,
          validAfter: 0,
        };
        channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
          authorizedSigner: receiverAuthorizer.address,
          channelId: open.channelId,
          deposit: 1_000_000n,
          mint: requirements.asset,
          openSlot: OPEN_SLOT,
          payee: feePayer.address,
          payer: payer.address,
          rentPayer: feePayer.address,
          splits: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
        });
        const facilitator = new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), {
          channelStorage: failingStorage,
          onStorageError,
        });
        return {
          facilitator,
          payload: {
            x402Version: 2,
            accepted: requirements,
            payload: uptoPayload as unknown as Record<string, unknown>,
          },
          requirements,
          receiverAuthorizer,
          uptoPayload,
        };
      })();
      const voucherSignature = await signVoucher(fixture.receiverAuthorizer, {
        channelId: fixture.uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(fixture.uptoPayload.expiresAt),
      });

      await expect(
        fixture.facilitator.settle(
          {
            ...fixture.payload,
            payload: { ...fixture.uptoPayload, voucherSignature },
          },
          { ...fixture.requirements, amount: "0" },
        ),
      ).resolves.toMatchObject({
        success: true,
        transaction: settleSignature,
      });
      expect(failingStorage.recordOpen).not.toHaveBeenCalled();
      expect(failingStorage.recordActivity).not.toHaveBeenCalled();
      expect(onStorageError).not.toHaveBeenCalled();
    });

    it("warns when reverting a rejected open fails and no onStorageError is configured", async () => {
      channelMocks.broadcastOpen.mockRejectedValue(new Error("send rejected"));
      const failingStorage = channelStorage({
        revertOpen: vi.fn().mockRejectedValue(new Error("storage unavailable")),
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const feePayer = await generateKeyPairSigner();
      const fixture = await (async () => {
        const payer = await generateKeyPairSigner();
        const receiverAuthorizer = await generateKeyPairSigner();
        chain.readAccount.mockImplementation(
          depositAtaReader(payer.address, receiverAuthorizer.address),
        );
        const open = await buildOpenPaymentChannelTransaction({
          authorizedSigner: receiverAuthorizer.address,
          blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 0n },
          deposit: 1_000_000n,
          feePayer: feePayer.address,
          gracePeriod: WITHDRAW_DELAY,
          mint: USDC_DEVNET_ADDRESS,
          openSlot: OPEN_SLOT,
          payee: feePayer.address,
          payer,
          recipients: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        });
        const requirements: PaymentRequirements = {
          scheme: "upto",
          network: SOLANA_DEVNET_CAIP2,
          asset: USDC_DEVNET_ADDRESS,
          amount: "1000000",
          payTo: receiverAuthorizer.address,
          maxTimeoutSeconds: 300,
          extra: {
            feePayer: feePayer.address,
            recentSlot: OPEN_SLOT.toString(),
            receiverAuthorizer: receiverAuthorizer.address,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
            withdrawDelay: WITHDRAW_DELAY,
          },
        };
        const uptoPayload: UptoSvmPayloadV2 = {
          authorizedSigner: receiverAuthorizer.address,
          channelId: open.channelId,
          deposit: "1000000",
          expiresAt: challengeExpiresAt(),
          from: payer.address,
          maxAmount: "1000000",
          nonce: open.salt.toString(),
          openSlot: OPEN_SLOT.toString(),
          openTransaction: open.transaction,
          validAfter: 0,
        };
        channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
          authorizedSigner: receiverAuthorizer.address,
          channelId: open.channelId,
          deposit: 1_000_000n,
          mint: requirements.asset,
          openSlot: OPEN_SLOT,
          payee: feePayer.address,
          payer: payer.address,
          rentPayer: feePayer.address,
          splits: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
        });
        const facilitator = new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), {
          channelStorage: failingStorage,
        });
        return {
          facilitator,
          payload: {
            x402Version: 2,
            accepted: requirements,
            payload: uptoPayload as unknown as Record<string, unknown>,
          },
          requirements,
          receiverAuthorizer,
          uptoPayload,
        };
      })();
      try {
        await expect(
          fixture.facilitator.settle(fixture.payload, fixture.requirements),
        ).resolves.toMatchObject({
          success: false,
          errorReason: ERR_CHANNEL_BROADCAST,
        });
        expect(failingStorage.revertOpen).toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
          "[x402] svm: channel storage revert failed",
          expect.objectContaining({ channelId: fixture.uptoPayload.channelId }),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("returns transaction_failed when submitSettle fails before confirmation", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      channelMocks.submitChannelTransactionWithSigner.mockRejectedValue(
        new Error("rpc send failed"),
      );
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, voucherSignature } },
          { ...requirements, amount: "0" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: "transaction_failed",
        transaction: "",
      });
    });

    // A confirmation timeout means the transaction's fate is unknown, not
    // failed — it is reported as the generic, non-terminal settlement_pending
    // reason (unified with EVM/the wire spec) with the broadcast signature
    // preserved, instead of the previous terminal-looking distinct reason, so
    // the resource server's automatic retry (and, on a subsequent settle
    // call, this scheme's own pending-settlement fast path) can reconcile
    // against it.
    it("returns settlement_pending with the broadcast signature when confirmation times out", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      channelMocks.submitChannelTransactionWithSigner.mockRejectedValue(
        new SettlementConfirmationTimeoutError(
          "Sig11111111111111111111111111111111111111111" as never,
        ),
      );
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, voucherSignature } },
          { ...requirements, amount: "0" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ErrSettlementPending,
        transaction: "Sig11111111111111111111111111111111111111111",
      });
    });

    // The claim cache must survive a confirmation timeout: the first
    // transaction may still land, so a retry must not be allowed to race a
    // second settle_and_seal against it while the outcome is unresolved.
    // (Reconciliation of the cached signature on a subsequent settle call is
    // covered by dedicated pending-settlement-store tests, which mock the
    // signer's confirmTransaction directly rather than exercising a real RPC.)
    it("keeps the claim cache entry after a confirmation timeout, blocking a fresh re-submit", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      channelMocks.submitChannelTransactionWithSigner.mockRejectedValue(
        new SettlementConfirmationTimeoutError(
          "Sig11111111111111111111111111111111111111111" as never,
        ),
      );
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      const claimPayload = { ...payload, payload: { ...uptoPayload, voucherSignature } };
      const claimRequirements = { ...requirements, amount: "0" };

      await expect(facilitator.settle(claimPayload, claimRequirements)).resolves.toMatchObject({
        success: false,
        errorReason: ErrSettlementPending,
      });
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
    });

    it("releases the claim cache when submitSettle fails so a retry can proceed", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      channelMocks.submitChannelTransactionWithSigner
        .mockRejectedValueOnce(new Error("rpc send failed"))
        .mockResolvedValueOnce(USDC_MAINNET_ADDRESS as never);
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      const claimPayload = { ...payload, payload: { ...uptoPayload, voucherSignature } };
      const claimRequirements = { ...requirements, amount: "0" };

      await expect(facilitator.settle(claimPayload, claimRequirements)).resolves.toMatchObject({
        success: false,
        errorReason: "transaction_failed",
      });
      await expect(facilitator.settle(claimPayload, claimRequirements)).resolves.toMatchObject({
        success: true,
        amount: "0",
      });
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(2);
    });

    it("fails closed when channel storage recordOpen fails before deposit broadcast", async () => {
      const onStorageError = vi.fn();
      const failingStorage = channelStorage({
        recordOpen: vi.fn().mockRejectedValue(new Error("storage unavailable")),
      });
      const feePayer = await generateKeyPairSigner();
      const payer = await generateKeyPairSigner();
      const receiverAuthorizer = await generateKeyPairSigner();
      chain.readAccount.mockImplementation(
        depositAtaReader(payer.address, receiverAuthorizer.address),
      );
      const open = await buildOpenPaymentChannelTransaction({
        authorizedSigner: receiverAuthorizer.address,
        blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 0n },
        deposit: 1_000_000n,
        feePayer: feePayer.address,
        gracePeriod: WITHDRAW_DELAY,
        mint: USDC_DEVNET_ADDRESS,
        openSlot: OPEN_SLOT,
        payee: feePayer.address,
        payer,
        recipients: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      const requirements: PaymentRequirements = {
        scheme: "upto",
        network: SOLANA_DEVNET_CAIP2,
        asset: USDC_DEVNET_ADDRESS,
        amount: "1000000",
        payTo: receiverAuthorizer.address,
        maxTimeoutSeconds: 300,
        extra: {
          feePayer: feePayer.address,
          recentSlot: OPEN_SLOT.toString(),
          receiverAuthorizer: receiverAuthorizer.address,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
          withdrawDelay: WITHDRAW_DELAY,
        },
      };
      const uptoPayload: UptoSvmPayloadV2 = {
        authorizedSigner: receiverAuthorizer.address,
        channelId: open.channelId,
        deposit: "1000000",
        expiresAt: challengeExpiresAt(),
        from: payer.address,
        maxAmount: "1000000",
        nonce: open.salt.toString(),
        openSlot: OPEN_SLOT.toString(),
        openTransaction: open.transaction,
        validAfter: 0,
      };
      channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
        authorizedSigner: receiverAuthorizer.address,
        channelId: open.channelId,
        deposit: 1_000_000n,
        mint: requirements.asset,
        openSlot: OPEN_SLOT,
        payee: feePayer.address,
        payer: payer.address,
        rentPayer: feePayer.address,
        splits: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
      });
      const scheme = new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), {
        channelStorage: failingStorage,
        onStorageError,
      });
      await expect(
        scheme.settle(
          {
            x402Version: 2,
            accepted: requirements,
            payload: uptoPayload as unknown as Record<string, unknown>,
          },
          requirements,
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_CHANNEL_BROADCAST,
      });
      expect(failingStorage.recordOpen).toHaveBeenCalled();
      expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
      expect(onStorageError).not.toHaveBeenCalled();
    });

    it("succeeds on retry once channel storage recovers from a prior deposit failure", async () => {
      const feePayer = await generateKeyPairSigner();
      const payer = await generateKeyPairSigner();
      const receiverAuthorizer = await generateKeyPairSigner();
      chain.readAccount.mockImplementation(
        depositAtaReader(payer.address, receiverAuthorizer.address),
      );
      const open = await buildOpenPaymentChannelTransaction({
        authorizedSigner: receiverAuthorizer.address,
        blockhash: { blockhash: USDC_MAINNET_ADDRESS, lastValidBlockHeight: 0n },
        deposit: 1_000_000n,
        feePayer: feePayer.address,
        gracePeriod: WITHDRAW_DELAY,
        mint: USDC_DEVNET_ADDRESS,
        openSlot: OPEN_SLOT,
        payee: feePayer.address,
        payer,
        recipients: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      const requirements: PaymentRequirements = {
        scheme: "upto",
        network: SOLANA_DEVNET_CAIP2,
        asset: USDC_DEVNET_ADDRESS,
        amount: "1000000",
        payTo: receiverAuthorizer.address,
        maxTimeoutSeconds: 300,
        extra: {
          feePayer: feePayer.address,
          recentSlot: OPEN_SLOT.toString(),
          receiverAuthorizer: receiverAuthorizer.address,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
          withdrawDelay: WITHDRAW_DELAY,
        },
      };
      const uptoPayload: UptoSvmPayloadV2 = {
        authorizedSigner: receiverAuthorizer.address,
        channelId: open.channelId,
        deposit: "1000000",
        expiresAt: challengeExpiresAt(),
        from: payer.address,
        maxAmount: "1000000",
        nonce: open.salt.toString(),
        openSlot: OPEN_SLOT.toString(),
        openTransaction: open.transaction,
        validAfter: 0,
      };
      channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
        authorizedSigner: receiverAuthorizer.address,
        channelId: open.channelId,
        deposit: 1_000_000n,
        mint: requirements.asset,
        openSlot: OPEN_SLOT,
        payee: feePayer.address,
        payer: payer.address,
        rentPayer: feePayer.address,
        splits: [{ bps: 10_000, recipient: receiverAuthorizer.address }],
      });
      const toggleableStorage = channelStorage({
        recordOpen: vi
          .fn()
          .mockRejectedValueOnce(new Error("storage unavailable"))
          .mockImplementationOnce(async (record: PaymentChannelRecord) => ({
            record,
            revertToken: "1",
          })),
      });
      const scheme = new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), {
        channelStorage: toggleableStorage,
      });
      const payload = {
        x402Version: 2,
        accepted: requirements,
        payload: uptoPayload as unknown as Record<string, unknown>,
      };

      await expect(scheme.settle(payload, requirements)).resolves.toMatchObject({
        success: false,
        errorReason: ERR_CHANNEL_BROADCAST,
      });
      await expect(scheme.settle(payload, requirements)).resolves.toMatchObject({
        success: true,
      });
    });

    it("throws when UptoSvmScheme is constructed with a signer lacking upto read RPC", () => {
      const exactOnlySigner: FacilitatorSvmSigner = {
        getAddresses: () => ["11111111111111111111111111111111" as never],
        getSigner: vi.fn(),
        signTransaction: vi.fn(),
        simulateTransaction: vi.fn(),
        sendTransaction: vi.fn(),
        confirmTransaction: vi.fn(),
      };
      expect(() => new UptoSvmScheme(exactOnlySigner as never)).toThrow(
        "UptoSvmScheme requires getAccountInfo on the signer",
      );
    });

    it("throws when the signer is missing getSigner", () => {
      const signer: FacilitatorSvmSigner = {
        getAddresses: () => ["11111111111111111111111111111111" as never],
        signTransaction: vi.fn(),
        simulateTransaction: vi.fn(),
        sendTransaction: vi.fn(),
        confirmTransaction: vi.fn(),
      };
      expect(() => new UptoSvmScheme(signer as never)).toThrow(
        "UptoSvmScheme requires getSigner on the signer",
      );
    });

    it("throws when the signer is missing getLatestBlockhash", () => {
      const signer: FacilitatorSvmSigner = {
        getAddresses: () => ["11111111111111111111111111111111" as never],
        getSigner: vi.fn(),
        getAccountInfo: vi.fn(),
        signTransaction: vi.fn(),
        simulateTransaction: vi.fn(),
        sendTransaction: vi.fn(),
        confirmTransaction: vi.fn(),
      };
      expect(() => new UptoSvmScheme(signer as never)).toThrow(
        "UptoSvmScheme requires getLatestBlockhash on the signer",
      );
    });

    it("throws when the signer is missing getSlot", () => {
      const signer: FacilitatorSvmSigner = {
        getAddresses: () => ["11111111111111111111111111111111" as never],
        getSigner: vi.fn(),
        getAccountInfo: vi.fn(),
        getLatestBlockhash: vi.fn(),
        signTransaction: vi.fn(),
        simulateTransaction: vi.fn(),
        sendTransaction: vi.fn(),
        confirmTransaction: vi.fn(),
      };
      expect(() => new UptoSvmScheme(signer as never)).toThrow(
        "UptoSvmScheme requires getSlot on the signer",
      );
    });

    it("throws when UptoSvmRentCleanupManager is constructed with a signer lacking upto read RPC", () => {
      const exactOnlySigner: FacilitatorSvmSigner = {
        getAddresses: () => ["11111111111111111111111111111111" as never],
        getSigner: vi.fn(),
        signTransaction: vi.fn(),
        simulateTransaction: vi.fn(),
        sendTransaction: vi.fn(),
        confirmTransaction: vi.fn(),
      };
      expect(
        () =>
          new UptoSvmRentCleanupManager({
            signer: exactOnlySigner as never,
            storage: channelStorage(),
            network: SOLANA_DEVNET_CAIP2,
          }),
      ).toThrow("UptoSvmRentCleanupManager requires getAccountInfo on the signer");
    });

    it("returns invalid_upto_svm_settlement_simulation when claim submitSettle simulation fails", async () => {
      const { facilitator, payload, requirements, receiverAuthorizer, uptoPayload } =
        await buildFixture();
      channelMocks.submitChannelTransactionWithSigner.mockRejectedValue(
        new SettlementSimulationError(new Error("sim failed")),
      );
      const voucherSignature = await signVoucher(receiverAuthorizer, {
        channelId: uptoPayload.channelId,
        cumulativeAmount: 0n,
        expiresAt: BigInt(uptoPayload.expiresAt),
      });
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, voucherSignature } },
          { ...requirements, amount: "0" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: "invalid_upto_svm_settlement_simulation",
      });
    });
  });

  describe("delegated receiver authorizer", () => {
    async function buildDelegatedFixture(
      resolveCallerIdentity: (ctx: {
        step: string;
      }) => Promise<string | undefined> | string | undefined = async (): Promise<string> => "svc-1",
    ): Promise<
      Awaited<ReturnType<typeof buildFixture>> & {
        authorizerSigner: Awaited<ReturnType<typeof generateKeyPairSigner>>;
        store: InMemoryPaymentChannelStorage;
      }
    > {
      const store = new InMemoryPaymentChannelStorage();
      const authorizerSigner = await generateKeyPairSigner();
      const fixture = await buildFixture(
        {
          authorizerSigner,
          channelStorage: store,
          resolveCallerIdentity,
        },
        { receiverAuthorizer: authorizerSigner },
      );
      return { ...fixture, authorizerSigner, store };
    }

    it("getExtra includes receiverAuthorizer only when authorizerSigner is set", async () => {
      const { facilitator } = await buildFixture();
      expect(facilitator.getExtra(SOLANA_DEVNET_CAIP2)).toEqual({
        feePayer: expect.any(String),
        transactionVersions: [0, 1],
      });
      expect(facilitator.getExtra(SOLANA_DEVNET_CAIP2)).not.toHaveProperty("receiverAuthorizer");

      const authorizerSigner = await generateKeyPairSigner();
      const delegated = new UptoSvmScheme(toFacilitatorSvmSigner(await generateKeyPairSigner()), {
        authorizerSigner,
        channelStorage: new InMemoryPaymentChannelStorage(),
        resolveCallerIdentity: () => "svc-1",
      });
      expect(delegated.getExtra(SOLANA_DEVNET_CAIP2)).toEqual({
        feePayer: expect.any(String),
        receiverAuthorizer: authorizerSigner.address,
        transactionVersions: [0, 1],
      });
    });

    it("constructor throws without resolveCallerIdentity", async () => {
      const feePayer = await generateKeyPairSigner();
      const authorizerSigner = await generateKeyPairSigner();
      expect(
        () => new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), { authorizerSigner }),
      ).toThrow(/resolveCallerIdentity/);
    });

    it("offers delegated mode with the default channel storage", async () => {
      const feePayer = await generateKeyPairSigner();
      const authorizerSigner = await generateKeyPairSigner();
      const delegated = new UptoSvmScheme(toFacilitatorSvmSigner(feePayer), {
        authorizerSigner,
        resolveCallerIdentity: () => "svc-1",
      });
      expect(delegated.getExtra(SOLANA_DEVNET_CAIP2)).toMatchObject({
        receiverAuthorizer: authorizerSigner.address,
      });
      expect(delegated.getChannelStorage()).toBeDefined();
    });

    it("treats an expired channel row as absent for a delegated claim", async () => {
      const { facilitator, payload, requirements, store, uptoPayload } =
        await buildDelegatedFixture();
      await store.recordOpen({
        callerIdentity: "svc-1",
        channelId: uptoPayload.channelId,
        expiresAt: Math.floor(Date.now() / 1000) - 1,
        lastActivityAt: Date.now(),
        network: requirements.network,
        payTo: requirements.payTo,
        receiverAuthorizer: "",
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          { ...requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
      });
      expect(await store.get(requirements.network, uptoPayload.channelId)).toMatchObject({
        callerIdentity: "svc-1",
      });
    });

    it("routes a full-charge type=claim as a claim, not a deposit", async () => {
      const resolveCallerIdentity = vi.fn().mockResolvedValue("svc-1");
      const { facilitator, payload, requirements, uptoPayload, store, authorizerSigner } =
        await buildDelegatedFixture(resolveCallerIdentity);

      // Deposit first so the binding exists.
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "deposit" } },
          requirements,
        ),
      ).resolves.toMatchObject({ success: true });
      expect(channelMocks.broadcastOpen).toHaveBeenCalledTimes(1);

      channelMocks.broadcastOpen.mockClear();
      channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
        authorizedSigner: authorizerSigner.address,
        channelId: uptoPayload.channelId,
        deposit: 1_000_000n,
        mint: requirements.asset,
        openSlot: OPEN_SLOT,
        payee: requirements.extra!.feePayer,
        payer: uptoPayload.from,
        rentPayer: requirements.extra!.feePayer,
        splits: [{ bps: 10_000, recipient: authorizerSigner.address }],
      });

      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          requirements, // amount === maxAmount; old inference would treat this as a deposit
        ),
      ).resolves.toMatchObject({ success: true, amount: "1000000" });
      expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
      expect(await store.get(requirements.network, uptoPayload.channelId)).toMatchObject({
        callerIdentity: "svc-1",
      });
    });

    it("rejects a delegated settle missing type", async () => {
      const { facilitator, payload, requirements } = await buildDelegatedFixture();
      await expect(facilitator.settle(payload, requirements)).resolves.toMatchObject({
        success: false,
        errorReason: ERR_PAYLOAD_TYPE,
      });
      expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
    });

    it("rejects client-supplied type at verify", async () => {
      const { facilitator, payload, requirements, uptoPayload } = await buildDelegatedFixture();
      await expect(
        facilitator.verify(
          { ...payload, payload: { ...uptoPayload, type: "deposit" } },
          requirements,
        ),
      ).resolves.toMatchObject({
        isValid: false,
        invalidReason: ERR_PAYLOAD_TYPE,
      });
    });

    it("signs and settles a delegated claim after a matching deposit identity", async () => {
      const resolveCallerIdentity = vi.fn().mockResolvedValue("svc-1");
      const { facilitator, payload, requirements, uptoPayload, store, authorizerSigner } =
        await buildDelegatedFixture(resolveCallerIdentity);

      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "deposit" } },
          requirements,
        ),
      ).resolves.toMatchObject({ success: true });
      expect(await store.get(requirements.network, uptoPayload.channelId)).toMatchObject({
        callerIdentity: "svc-1",
      });

      channelMocks.fetchAndVerifyOpenChannel.mockResolvedValue({
        authorizedSigner: authorizerSigner.address,
        channelId: uptoPayload.channelId,
        deposit: 1_000_000n,
        mint: requirements.asset,
        openSlot: OPEN_SLOT,
        payee: requirements.extra!.feePayer,
        payer: uptoPayload.from,
        rentPayer: requirements.extra!.feePayer,
        splits: [{ bps: 10_000, recipient: authorizerSigner.address }],
      });

      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          { ...requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({ success: true, amount: "1858" });
      expect(channelMocks.submitChannelTransactionWithSigner).toHaveBeenCalledTimes(1);
      expect(resolveCallerIdentity).toHaveBeenCalledWith(
        expect.objectContaining({ step: "deposit", channelId: uptoPayload.channelId }),
      );
      expect(resolveCallerIdentity).toHaveBeenCalledWith(
        expect.objectContaining({ step: "claim", channelId: uptoPayload.channelId }),
      );
      expect(await store.get(requirements.network, uptoPayload.channelId)).toMatchObject({
        callerIdentity: "svc-1",
      });
    });

    it("rejects a claim from a different identity without broadcasting", async () => {
      const resolveCallerIdentity = vi
        .fn()
        .mockResolvedValueOnce("svc-1")
        .mockResolvedValueOnce("svc-2");
      const { facilitator, payload, requirements, uptoPayload } =
        await buildDelegatedFixture(resolveCallerIdentity);

      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "deposit" } },
          requirements,
        ),
      ).resolves.toMatchObject({ success: true });
      channelMocks.fetchAndVerifyOpenChannel.mockClear();
      channelMocks.submitChannelTransactionWithSigner.mockClear();

      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          { ...requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
      });
      expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
      expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    });

    it("rejects a claim when the delegated auth store throws", async () => {
      const authorizerSigner = await generateKeyPairSigner();
      const throwingStore = channelStorage({
        get: vi.fn().mockRejectedValue(new Error("store down")),
      });
      const fixture = await buildFixture(
        {
          authorizerSigner,
          channelStorage: throwingStore,
          resolveCallerIdentity: () => "svc-1",
        },
        { receiverAuthorizer: authorizerSigner },
      );
      await expect(
        fixture.facilitator.settle(
          { ...fixture.payload, payload: { ...fixture.uptoPayload, type: "claim" } },
          { ...fixture.requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_DELEGATED_AUTH_STORE,
        errorMessage: "failed to read delegated auth binding: store down",
      });
      expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
      expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    });

    it("rejects a claim with no stored binding", async () => {
      const { facilitator, payload, requirements, uptoPayload } = await buildDelegatedFixture();
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          { ...requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
      });
      expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
      expect(channelMocks.fetchAndVerifyOpenChannel).not.toHaveBeenCalled();
    });

    it.each([
      ["undefined", async (): Promise<undefined> => undefined],
      [
        "throwing",
        async (): Promise<undefined> => {
          throw new Error("no creds");
        },
      ],
    ] as const)(
      "rejects when resolveCallerIdentity is %s at deposit and claim",
      async (_label, resolver) => {
        const { facilitator, payload, requirements, uptoPayload } =
          await buildDelegatedFixture(resolver);

        await expect(
          facilitator.settle(
            { ...payload, payload: { ...uptoPayload, type: "deposit" } },
            requirements,
          ),
        ).resolves.toMatchObject({
          success: false,
          errorReason: ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
        });
        expect(channelMocks.broadcastOpen).not.toHaveBeenCalled();
        expect(channelMocks.simulateOpenSettleDistribute).not.toHaveBeenCalled();

        await expect(
          facilitator.settle(
            { ...payload, payload: { ...uptoPayload, type: "claim" } },
            { ...requirements, amount: "1858" },
          ),
        ).resolves.toMatchObject({
          success: false,
          errorReason: ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
        });
        expect(channelMocks.submitChannelTransactionWithSigner).not.toHaveBeenCalled();
      },
    );

    it("rejects a delegated claim when authorizerSigner is not configured", async () => {
      const { facilitator, payload, requirements, uptoPayload } = await buildFixture();
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          { ...requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_AUTHORIZER_NOT_CONFIGURED,
      });
    });

    it("rejects a delegated claim whose authorizer is not this facilitator", async () => {
      const authorizerSigner = await generateKeyPairSigner();
      const { facilitator, payload, requirements, uptoPayload } = await buildFixture({
        authorizerSigner,
        channelStorage: new InMemoryPaymentChannelStorage(),
        resolveCallerIdentity: () => "svc-1",
      });
      // extra.receiverAuthorizer is still the fixture's server key, not authorizerSigner
      await expect(
        facilitator.settle(
          { ...payload, payload: { ...uptoPayload, type: "claim" } },
          { ...requirements, amount: "1858" },
        ),
      ).resolves.toMatchObject({
        success: false,
        errorReason: ERR_AUTHORIZER_ADDRESS_MISMATCH,
      });
    });
  });
});
