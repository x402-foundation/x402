import { address, generateKeyPairSigner, type Signature } from "@solana/kit";
import type { PaymentRequirements } from "@x402/core/types";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { settlementAtaReader } from "./helpers/tokenAccount";

import { signBatchAuthorization } from "../../src/batch-settlement/authorization";
import { buildDepositPayload } from "../../src/batch-settlement/client/channel";
import { BatchError } from "../../src/batch-settlement/errors";
import { createDelegatedCallerGate } from "../../src/batch-settlement/facilitator/delegatedAuth";
import type {
  BatchDelegatedSettleStep,
  PreparedClaim,
} from "../../src/batch-settlement/facilitator/types";
import {
  CallerIdentityConflictError,
  InMemoryPaymentChannelStorage,
  checkOpenBindings,
  type PaymentChannelRecord,
} from "../../src/payment-channels/storage";
import { BatchSvmScheme } from "../../src/batch-settlement/facilitator/scheme";
import type {
  BatchChannelConfig,
  BatchClaimPayload,
  BatchRefundPayload,
  BatchSealPayload,
  BatchVoucherPayload,
} from "../../src/batch-settlement/types";
import { SOLANA_DEVNET_CAIP2, TOKEN_PROGRAM_ADDRESS } from "../../src/constants";
import { USDC_DEVNET_ADDRESS, USDC_MAINNET_ADDRESS } from "../../src/defaultAssets";
import type { Channel } from "../../src/payment-channels/generated/accounts/channel";
import { getChannelDistributionHash } from "../../src/payment-channels/facilitator";
import { ChannelStatus, getPaymentChannelsTreasuryOwner } from "../../src/payment-channels/onchain";
import { signVoucher } from "../../src/payment-channels/voucher";

const NETWORK = SOLANA_DEVNET_CAIP2;
const MINT = USDC_DEVNET_ADDRESS;
const RECEIVER = USDC_MAINNET_ADDRESS;
const SIGNATURE = USDC_DEVNET_ADDRESS as Signature;
const NOW = 1_800_000_000;
const CALLER = "service-a";

let payer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let feePayer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let server: Awaited<ReturnType<typeof generateKeyPairSigner>>;

beforeAll(async () => {
  payer = await generateKeyPairSigner();
  feePayer = await generateKeyPairSigner();
  server = await generateKeyPairSigner();
});

function requirements(receiverAuthorizer = server.address): PaymentRequirements {
  return {
    amount: "1000",
    asset: MINT,
    extra: {
      feePayer: feePayer.address,
      receiverAuthorizer,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    },
    maxTimeoutSeconds: 300,
    network: NETWORK,
    payTo: RECEIVER,
    scheme: "batch-settlement",
  };
}

function signer() {
  return {
    confirmTransaction: vi.fn().mockResolvedValue(undefined),
    getAccountInfo: vi.fn().mockImplementation(
      settlementAtaReader({
        mint: MINT,
        owners: () => [payer.address, RECEIVER, getPaymentChannelsTreasuryOwner(NETWORK)],
      }),
    ),
    getConfirmedTransaction: vi.fn(),
    getAddresses: () => [feePayer.address],
    getLatestBlockhash: vi.fn(),
    getSigner: () => feePayer,
    getSlot: vi.fn(),
    sendTransaction: vi.fn().mockResolvedValue(SIGNATURE),
    signTransaction: vi.fn().mockResolvedValue("signed"),
    simulateTransaction: vi.fn().mockResolvedValue(undefined),
  };
}

function channel(channelConfig: BatchChannelConfig, overrides: Partial<Channel> = {}): Channel {
  return {
    authorizedSigner: address(payer.address),
    bump: 1,
    closureStartedAt: BigInt(NOW - 60),
    deposit: 10_000n,
    discriminator: 1,
    distributionHash: getChannelDistributionHash([{ bps: 10_000, recipient: RECEIVER }]),
    gracePeriod: 900,
    mint: address(MINT),
    openSlot: BigInt(channelConfig.openSlot),
    payee: address(feePayer.address),
    payer: address(payer.address),
    payerWithdrawnAt: 0n,
    rentPayer: address(feePayer.address),
    salt: BigInt(channelConfig.salt),
    settlement: { payoutWatermark: 0n, settled: 0n },
    status: ChannelStatus.Closing,
    version: 1,
    ...overrides,
  };
}

function channelRecord(
  channelId: string,
  overrides: Partial<PaymentChannelRecord> = {},
): PaymentChannelRecord {
  return {
    callerIdentity: "",
    channelId,
    expiresAt: 0,
    lastActivityAt: Date.now(),
    network: NETWORK,
    payTo: RECEIVER,
    receiverAuthorizer: server.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    ...overrides,
  };
}

function delegatedScheme(identity: string | undefined, options: { delegate?: boolean } = {}) {
  const storage = new InMemoryPaymentChannelStorage();
  const scheme = new BatchSvmScheme(signer() as never, {
    channelStorage: storage,
    ...(options.delegate === false
      ? {}
      : {
          delegatedReceiverAuth: {
            receiverAuthorizer: server.address,
            resolveCallerIdentity: () => identity,
          },
        }),
  });
  return { scheme, storage };
}

describe("batch-settlement delegated receiver authorization", () => {
  it("offers delegated mode with the default channel storage", () => {
    const scheme = new BatchSvmScheme(signer() as never, {
      delegatedReceiverAuth: {
        receiverAuthorizer: server.address,
        resolveCallerIdentity: () => CALLER,
      },
    });
    expect(scheme.getExtra(NETWORK)).toMatchObject({ receiverAuthorizer: server.address });
    expect(scheme.getChannelStorage()).toBeDefined();
  });

  it("advertises the delegated key and binds the caller on open", async () => {
    const { scheme, storage } = delegatedScheme(CALLER);
    expect(scheme.getExtra(NETWORK)).toMatchObject({ receiverAuthorizer: server.address });

    const opened = await buildDepositPayload({
      blockhash: { blockhash: RECEIVER, lastValidBlockHeight: 1n },
      depositAmount: 10_000n,
      feePayer: feePayer.address,
      firstCharge: 1_000n,
      mint: MINT,
      openSlot: 123n,
      payer,
      receiver: RECEIVER,
      receiverAuthorizer: server.address,
      salt: 0n,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    const api = scheme as unknown as Record<string, ReturnType<typeof vi.fn>>;
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    api.fetchChannel = vi
      .fn()
      .mockResolvedValue(
        channel(opened.payload.channelConfig, { closureStartedAt: 0n, status: ChannelStatus.Open }),
      );
    api.broadcastDurably = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
    api.completeOrPending = vi.fn().mockResolvedValue(undefined);

    const openedResult = await scheme.settle(
      { accepted: requirements(), payload: opened.payload, x402Version: 2 },
      requirements(),
    );
    expect(openedResult.success, JSON.stringify(openedResult)).toBe(true);
    expect(await storage.get(NETWORK, opened.channelId)).toMatchObject({
      callerIdentity: CALLER,
      receiverAuthorizer: server.address,
    });
  });

  it("rejects a delegated open with no caller identity", async () => {
    const { scheme, storage } = delegatedScheme(undefined);
    const opened = await buildDepositPayload({
      blockhash: { blockhash: RECEIVER, lastValidBlockHeight: 1n },
      depositAmount: 10_000n,
      feePayer: feePayer.address,
      firstCharge: 1_000n,
      mint: MINT,
      openSlot: 124n,
      payer,
      receiver: RECEIVER,
      receiverAuthorizer: server.address,
      salt: 0n,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    const api = scheme as unknown as Record<string, ReturnType<typeof vi.fn>>;
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    api.broadcastDurably = vi.fn();

    await expect(
      scheme.settle(
        { accepted: requirements(), payload: opened.payload, x402Version: 2 },
        requirements(),
      ),
    ).resolves.toMatchObject({
      errorReason: BatchError.DELEGATED_UNAUTHENTICATED,
      success: false,
    });
    expect(api.broadcastDurably).not.toHaveBeenCalled();
    expect(await storage.get(NETWORK, opened.channelId)).toBeUndefined();
  });

  it("seals and refunds a matching caller without closeAuthorization", async () => {
    const opened = await buildDepositPayload({
      blockhash: { blockhash: RECEIVER, lastValidBlockHeight: 1n },
      depositAmount: 10_000n,
      feePayer: feePayer.address,
      firstCharge: 1_000n,
      mint: MINT,
      openSlot: 125n,
      payer,
      receiver: RECEIVER,
      receiverAuthorizer: server.address,
      salt: 0n,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    const { scheme, storage } = delegatedScheme(CALLER);
    await storage.recordOpen(channelRecord(opened.channelId, { callerIdentity: CALLER }));
    const live = channel(opened.payload.channelConfig);
    stubClose(scheme, opened.channelId, live);

    const voucher = await signedVoucher(opened.channelId, 1_000n);
    const seal: BatchSealPayload = {
      channelConfig: opened.payload.channelConfig,
      channelId: opened.channelId,
      type: "seal",
      voucher,
    };
    await expect(
      scheme.settle({ accepted: requirements(), payload: seal, x402Version: 2 }, requirements()),
    ).resolves.toMatchObject({
      success: true,
      transaction: SIGNATURE,
    });

    stubClose(
      scheme,
      opened.channelId,
      channel(opened.payload.channelConfig, { status: ChannelStatus.Open }),
    );
    const refund: BatchRefundPayload = {
      channelConfig: opened.payload.channelConfig,
      type: "refund",
      voucher,
    };
    await expect(
      scheme.settle({ accepted: requirements(), payload: refund, x402Version: 2 }, requirements()),
    ).resolves.toMatchObject({ success: true });
  });

  it("rejects a delegated close whose caller does not match, and a facilitator that does not delegate", async () => {
    const opened = await buildDepositPayload({
      blockhash: { blockhash: RECEIVER, lastValidBlockHeight: 1n },
      depositAmount: 10_000n,
      feePayer: feePayer.address,
      firstCharge: 1_000n,
      mint: MINT,
      openSlot: 126n,
      payer,
      receiver: RECEIVER,
      receiverAuthorizer: server.address,
      salt: 0n,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    const mismatched = delegatedScheme("someone-else");
    await mismatched.storage.recordOpen(
      channelRecord(opened.channelId, { callerIdentity: CALLER }),
    );
    stubClose(mismatched.scheme, opened.channelId, channel(opened.payload.channelConfig));
    const voucher = await signedVoucher(opened.channelId, 1_000n);
    const seal: BatchSealPayload = {
      channelConfig: opened.payload.channelConfig,
      channelId: opened.channelId,
      type: "seal",
      voucher,
    };
    await expect(
      mismatched.scheme.settle(
        { accepted: requirements(), payload: seal, x402Version: 2 },
        requirements(),
      ),
    ).resolves.toMatchObject({
      errorReason: BatchError.DELEGATED_UNAUTHENTICATED,
      success: false,
    });

    const plain = delegatedScheme(CALLER, { delegate: false });
    await plain.storage.recordOpen(channelRecord(opened.channelId));
    stubClose(plain.scheme, opened.channelId, channel(opened.payload.channelConfig));
    await expect(
      plain.scheme.settle(
        { accepted: requirements(), payload: seal, x402Version: 2 },
        requirements(),
      ),
    ).resolves.toMatchObject({
      errorReason: BatchError.CLOSE_AUTHORIZATION,
      success: false,
    });
  });

  it("keeps the first caller identity and drops it with the channel row", async () => {
    const storage = new InMemoryPaymentChannelStorage();
    const binding = channelRecord(payer.address, {
      callerIdentity: CALLER,
      receiverAuthorizer: "",
    });
    await storage.recordOpen(binding);
    const again = await storage.recordOpen({ ...binding, callerIdentity: "other" });
    expect(() => checkOpenBindings({ ...binding, callerIdentity: "other" }, again.record)).toThrow(
      CallerIdentityConflictError,
    );
    expect(again.record.callerIdentity).toBe(CALLER);

    const { scheme, storage: schemeStorage } = delegatedScheme(CALLER);
    const channelId = payer.address;
    await schemeStorage.recordOpen(channelRecord(channelId, { callerIdentity: CALLER }));
    const manager = scheme.createRentCleanupManager(NETWORK);
    await (manager as unknown as { storage: InMemoryPaymentChannelStorage }).storage.delete(
      NETWORK,
      channelId,
    );
    expect(await schemeStorage.get(NETWORK, channelId)).toBeUndefined();
  });

  const buildOpen = (openSlot: bigint, receiverAuthorizer = server.address) =>
    buildDepositPayload({
      blockhash: { blockhash: RECEIVER, lastValidBlockHeight: 1n },
      depositAmount: 10_000n,
      feePayer: feePayer.address,
      firstCharge: 1_000n,
      mint: MINT,
      openSlot,
      payer,
      receiver: RECEIVER,
      receiverAuthorizer,
      salt: 0n,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });

  it("blocks cross-project voucher verify after delegated deposit open", async () => {
    const storage = new InMemoryPaymentChannelStorage();
    const opened = await buildOpen(130n);
    const live = channel(opened.payload.channelConfig, {
      closureStartedAt: 0n,
      status: ChannelStatus.Open,
    });
    const req = requirements();

    const schemeA = new BatchSvmScheme(signer() as never, {
      channelStorage: storage,
      delegatedReceiverAuth: {
        receiverAuthorizer: server.address,
        resolveCallerIdentity: () => "project-a",
      },
    });
    const apiA = schemeA as unknown as Record<string, ReturnType<typeof vi.fn>>;
    apiA.readChannel = vi.fn().mockResolvedValue(undefined);
    apiA.fetchChannel = vi.fn().mockResolvedValue(live);
    apiA.broadcastDurably = vi.fn().mockResolvedValue({ ok: true, signature: SIGNATURE });
    apiA.completeOrPending = vi.fn().mockResolvedValue(undefined);

    const settled = await schemeA.settle(
      { accepted: req, payload: opened.payload, x402Version: 2 },
      req,
    );
    expect(settled.success, JSON.stringify(settled)).toBe(true);

    let gotStep: BatchDelegatedSettleStep | undefined;
    const schemeB = new BatchSvmScheme(signer() as never, {
      channelStorage: storage,
      delegatedReceiverAuth: {
        receiverAuthorizer: server.address,
        resolveCallerIdentity: ctx => {
          gotStep = ctx.step;
          return "project-b";
        },
      },
    });
    const apiB = schemeB as unknown as Record<string, ReturnType<typeof vi.fn>>;
    const fetchB = vi.fn().mockResolvedValue(live);
    apiB.fetchChannel = fetchB;

    const voucher = await signedVoucher(opened.channelId, 1_000n);
    const voucherPayload: BatchVoucherPayload = {
      channelConfig: opened.payload.channelConfig,
      type: "voucher",
      voucher,
    };
    const respB = await schemeB.verify(
      { accepted: req, payload: voucherPayload, x402Version: 2 },
      req,
    );
    expect(respB).toMatchObject({
      invalidReason: BatchError.DELEGATED_UNAUTHENTICATED,
      isValid: false,
    });
    expect(gotStep).toBe("verify");
    expect(fetchB).not.toHaveBeenCalled();

    const respA = await schemeA.verify(
      { accepted: req, payload: voucherPayload, x402Version: 2 },
      req,
    );
    expect(respA.isValid, JSON.stringify(respA)).toBe(true);
  });

  it("rejects unbound delegated channel on verify and settle claim, and fails closed on store error", async () => {
    const opened = await buildOpen(131n);
    const live = channel(opened.payload.channelConfig, {
      closureStartedAt: 0n,
      status: ChannelStatus.Open,
    });
    const req = requirements();
    const voucher = await signedVoucher(opened.channelId, 1_000n);

    const { scheme } = delegatedScheme("project-a");
    const api = scheme as unknown as Record<string, ReturnType<typeof vi.fn>>;
    api.fetchChannel = vi.fn().mockResolvedValue(live);
    const submitSpy = vi.fn();
    api.submitRedemption = submitSpy;

    const vResp = await scheme.verify(
      {
        accepted: req,
        payload: {
          channelConfig: opened.payload.channelConfig,
          type: "voucher",
          voucher,
        },
        x402Version: 2,
      },
      req,
    );
    expect(vResp).toMatchObject({
      invalidReason: BatchError.DELEGATED_UNAUTHENTICATED,
      isValid: false,
    });

    const operator = await generateKeyPairSigner();
    const serverConfig: BatchChannelConfig = {
      ...opened.payload.channelConfig,
      payerAuthorizer: operator.address,
      voucherSigner: "server",
    };
    const serverReq: PaymentRequirements = {
      ...req,
      extra: {
        ...req.extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    };
    const authProof = await signBatchAuthorization(
      payer,
      opened.channelId,
      operator.address,
      "req-1",
      1_000n,
      NOW + 60,
    );
    const aResp = await scheme.verify(
      {
        accepted: serverReq,
        payload: {
          authorization: authProof,
          channelConfig: serverConfig,
          type: "authorization",
        },
        x402Version: 2,
      },
      serverReq,
    );
    expect(aResp).toMatchObject({
      invalidReason: BatchError.DELEGATED_UNAUTHENTICATED,
      isValid: false,
    });

    const rResp = await scheme.verify(
      {
        accepted: req,
        payload: {
          channelConfig: opened.payload.channelConfig,
          type: "refund",
          voucher,
        },
        x402Version: 2,
      },
      req,
    );
    expect(rResp).toMatchObject({
      invalidReason: BatchError.DELEGATED_UNAUTHENTICATED,
      isValid: false,
    });

    const claimPayload: BatchClaimPayload = {
      claims: [
        {
          channelConfig: opened.payload.channelConfig,
          channelId: opened.channelId,
          voucher,
        },
      ],
      type: "claim",
    };
    const cResp = await scheme.settle(
      { accepted: req, payload: claimPayload, x402Version: 2 },
      req,
    );
    expect(cResp).toMatchObject({
      errorReason: BatchError.DELEGATED_UNAUTHENTICATED,
      success: false,
    });
    expect(submitSpy).not.toHaveBeenCalled();

    const failingStorage = new InMemoryPaymentChannelStorage();
    vi.spyOn(failingStorage, "get").mockRejectedValue(new Error("storage down"));
    const failingScheme = new BatchSvmScheme(signer() as never, {
      channelStorage: failingStorage,
      delegatedReceiverAuth: {
        receiverAuthorizer: server.address,
        resolveCallerIdentity: () => "project-a",
      },
    });
    const vErr = await failingScheme.verify(
      {
        accepted: req,
        payload: {
          channelConfig: opened.payload.channelConfig,
          type: "voucher",
          voucher,
        },
        x402Version: 2,
      },
      req,
    );
    expect(vErr.isValid).toBe(false);
    const cErr = await failingScheme.settle(
      { accepted: req, payload: claimPayload, x402Version: 2 },
      req,
    );
    expect(cErr.success).toBe(false);
  });

  it("allows self-authorizing seller without binding and rejects conflicting binding", async () => {
    const selfAuth = await generateKeyPairSigner();
    const opened = await buildOpen(132n, selfAuth.address);
    const live = channel(opened.payload.channelConfig, {
      closureStartedAt: 0n,
      status: ChannelStatus.Open,
    });
    const claimed = channel(opened.payload.channelConfig, {
      closureStartedAt: 0n,
      settlement: { payoutWatermark: 0n, settled: 1_000n },
      status: ChannelStatus.Open,
    });
    const req = requirements(selfAuth.address);
    const voucher = await signedVoucher(opened.channelId, 1_000n);

    const { scheme, storage } = delegatedScheme("seller-b");
    const api = scheme as unknown as Record<string, ReturnType<typeof vi.fn>>;
    api.fetchChannel = vi.fn().mockResolvedValue(live);
    api.readChannel = vi.fn().mockResolvedValue(claimed);
    api.submitRedemption = vi.fn().mockResolvedValue({
      ok: true,
      replayed: false,
      signature: SIGNATURE,
    });

    const vResp = await scheme.verify(
      {
        accepted: req,
        payload: {
          channelConfig: opened.payload.channelConfig,
          type: "voucher",
          voucher,
        },
        x402Version: 2,
      },
      req,
    );
    expect(vResp.isValid, JSON.stringify(vResp)).toBe(true);

    const claimPayload: BatchClaimPayload = {
      claims: [
        {
          channelConfig: opened.payload.channelConfig,
          channelId: opened.channelId,
          voucher,
        },
      ],
      type: "claim",
    };
    const cResp = await scheme.settle(
      { accepted: req, payload: claimPayload, x402Version: 2 },
      req,
    );
    expect(cResp.success, JSON.stringify(cResp)).toBe(true);

    await storage.delete(NETWORK, opened.channelId);
    await storage.recordOpen(
      channelRecord(opened.channelId, {
        callerIdentity: "project-a",
        receiverAuthorizer: selfAuth.address,
      }),
    );

    const vConflict = await scheme.verify(
      {
        accepted: req,
        payload: {
          channelConfig: opened.payload.channelConfig,
          type: "voucher",
          voucher,
        },
        x402Version: 2,
      },
      req,
    );
    expect(vConflict.isValid).toBe(false);
    expect(vConflict.invalidReason).toBe(BatchError.DELEGATED_UNAUTHENTICATED);

    const cConflict = await scheme.settle(
      { accepted: req, payload: claimPayload, x402Version: 2 },
      req,
    );
    expect(cConflict.success).toBe(false);
    expect(cConflict.errorReason).toBe(BatchError.DELEGATED_UNAUTHENTICATED);
  });

  it("gates verify deposit, settle top-up, and open replay by caller identity", async () => {
    const opened = await buildOpen(133n);
    const live = channel(opened.payload.channelConfig, {
      closureStartedAt: 0n,
      status: ChannelStatus.Open,
    });
    const req = requirements();
    const storage = new InMemoryPaymentChannelStorage();

    const makeScheme = (identity: string | undefined, isTopUp: boolean) => {
      const s = signer();
      const scheme = new BatchSvmScheme(s as never, {
        channelStorage: storage,
        delegatedReceiverAuth: {
          receiverAuthorizer: server.address,
          resolveCallerIdentity: () => identity,
        },
      });
      const api = scheme as unknown as Record<string, ReturnType<typeof vi.fn>>;
      api.validateDeposit = vi.fn().mockResolvedValue({
        channelId: opened.channelId,
        deposit: 10_000n,
        expectedDeposit: 10_000n,
        isTopUp,
        payload: opened.payload,
        proof: { signer: "client", voucher: opened.payload.voucher },
        proofAmount: 1_000n,
        terms: {
          feePayer: feePayer.address,
          feePayerSigner: feePayer,
          receiverAuthorizer: server.address,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
          voucherSigner: "client",
          withdrawDelay: 900,
        },
      });
      api.readChannel = vi.fn().mockResolvedValue(isTopUp ? live : undefined);
      api.fetchChannel = vi.fn().mockResolvedValue(live);
      return { s, scheme };
    };

    expect(
      (
        await makeScheme("project-a", false).scheme.verify(
          { accepted: req, payload: opened.payload, x402Version: 2 },
          req,
        )
      ).isValid,
    ).toBe(true);
    expect(
      await makeScheme(undefined, false).scheme.verify(
        { accepted: req, payload: opened.payload, x402Version: 2 },
        req,
      ),
    ).toMatchObject({ invalidReason: BatchError.DELEGATED_UNAUTHENTICATED, isValid: false });

    expect(
      await makeScheme("project-a", true).scheme.verify(
        { accepted: req, payload: opened.payload, x402Version: 2 },
        req,
      ),
    ).toMatchObject({ invalidReason: BatchError.DELEGATED_UNAUTHENTICATED, isValid: false });

    const unboundTopUp = makeScheme("project-a", true);
    expect(
      await unboundTopUp.scheme.settle(
        { accepted: req, payload: opened.payload, x402Version: 2 },
        req,
      ),
    ).toMatchObject({ errorReason: BatchError.DELEGATED_UNAUTHENTICATED, success: false });
    expect(unboundTopUp.s.simulateTransaction).not.toHaveBeenCalled();

    await storage.recordOpen(channelRecord(opened.channelId, { callerIdentity: "project-a" }));
    expect(
      (
        await makeScheme("project-a", true).scheme.verify(
          { accepted: req, payload: opened.payload, x402Version: 2 },
          req,
        )
      ).isValid,
    ).toBe(true);

    expect(
      await makeScheme("project-b", true).scheme.verify(
        { accepted: req, payload: opened.payload, x402Version: 2 },
        req,
      ),
    ).toMatchObject({ invalidReason: BatchError.DELEGATED_UNAUTHENTICATED, isValid: false });

    const wrongTopUp = makeScheme("project-b", true);
    expect(
      await wrongTopUp.scheme.settle(
        { accepted: req, payload: opened.payload, x402Version: 2 },
        req,
      ),
    ).toMatchObject({ errorReason: BatchError.DELEGATED_UNAUTHENTICATED, success: false });
    expect(wrongTopUp.s.simulateTransaction).not.toHaveBeenCalled();

    const wrongReplay = makeScheme("project-b", false);
    (wrongReplay.scheme as unknown as Record<string, ReturnType<typeof vi.fn>>).readChannel = vi
      .fn()
      .mockResolvedValue(live);
    expect(
      await wrongReplay.scheme.settle(
        { accepted: req, payload: opened.payload, x402Version: 2 },
        req,
      ),
    ).toMatchObject({ errorReason: BatchError.DELEGATED_UNAUTHENTICATED, success: false });
  });

  it("rejects multi-channel claim batch when any channel belongs to another caller", async () => {
    const openedA = await buildOpen(134n);
    const openedB = await buildOpen(135n);
    const storage = new InMemoryPaymentChannelStorage();
    await storage.recordOpen(channelRecord(openedA.channelId, { callerIdentity: "project-a" }));
    await storage.recordOpen(channelRecord(openedB.channelId, { callerIdentity: "project-b" }));

    let gotStep: BatchDelegatedSettleStep | undefined;
    let resolveCalls = 0;
    const scheme = new BatchSvmScheme(signer() as never, {
      channelStorage: storage,
      delegatedReceiverAuth: {
        receiverAuthorizer: server.address,
        resolveCallerIdentity: ctx => {
          resolveCalls += 1;
          gotStep = ctx.step;
          return "project-a";
        },
      },
    });
    const submitSpy = vi.fn();
    (scheme as unknown as Record<string, ReturnType<typeof vi.fn>>).submitRedemption = submitSpy;

    const req = requirements();
    const claimPayload: BatchClaimPayload = {
      claims: [
        {
          channelConfig: openedA.payload.channelConfig,
          channelId: openedA.channelId,
          voucher: await signedVoucher(openedA.channelId, 1_000n),
        },
        {
          channelConfig: openedB.payload.channelConfig,
          channelId: openedB.channelId,
          voucher: await signedVoucher(openedB.channelId, 1_000n),
        },
      ],
      type: "claim",
    };
    const resp = await scheme.settle({ accepted: req, payload: claimPayload, x402Version: 2 }, req);
    expect(resp).toMatchObject({
      errorReason: BatchError.DELEGATED_UNAUTHENTICATED,
      success: false,
    });
    expect(submitSpy).not.toHaveBeenCalled();
    expect(gotStep).toBe("claim");
    expect(resolveCalls).toBe(1);
  });

  it("allows unauthenticated caller on unbound self-authorizing channel, rejects when bound", async () => {
    const selfAuth = await generateKeyPairSigner();
    const opened = await buildOpen(136n, selfAuth.address);
    const live = channel(opened.payload.channelConfig, {
      closureStartedAt: 0n,
      status: ChannelStatus.Open,
    });
    const req = requirements(selfAuth.address);

    const { scheme, storage } = delegatedScheme(undefined);
    stubClose(scheme, opened.channelId, live);

    const voucherPayload = {
      channelConfig: opened.payload.channelConfig,
      type: "voucher" as const,
      voucher: await signedVoucher(opened.channelId, 1_000n),
    };
    const vResp = await scheme.verify(
      { accepted: req, payload: voucherPayload, x402Version: 2 },
      req,
    );
    expect(vResp.isValid).toBe(true);

    await storage.recordOpen(
      channelRecord(opened.channelId, {
        callerIdentity: "project-a",
        receiverAuthorizer: selfAuth.address,
      }),
    );

    const vConflict = await scheme.verify(
      { accepted: req, payload: voucherPayload, x402Version: 2 },
      req,
    );
    expect(vConflict.isValid).toBe(false);
    expect(vConflict.invalidReason).toBe(BatchError.DELEGATED_UNAUTHENTICATED);
  });

  it("uses getMany on multi-claim delegated batches and falls back to bounded-concurrency get otherwise", async () => {
    const req = requirements(server.address);
    const storage = new InMemoryPaymentChannelStorage();
    const prepared = [];
    for (let i = 0; i < 20; i++) {
      const opened = await buildOpen(BigInt(200 + i), server.address);
      await storage.recordOpen(
        channelRecord(opened.channelId, {
          callerIdentity: CALLER,
          receiverAuthorizer: server.address,
        }),
      );
      prepared.push({
        channelId: opened.channelId,
        claim: {
          channelConfig: opened.payload.channelConfig,
          channelId: opened.channelId,
          voucher: await signedVoucher(opened.channelId, 1_000n),
        },
        terms: { receiverAuthorizer: server.address },
      });
    }

    const getSpy = vi.spyOn(storage, "get");
    const getManySpy = vi.spyOn(storage, "getMany");
    const batchGate = createDelegatedCallerGate(
      { receiverAuthorizer: server.address, resolveCallerIdentity: () => CALLER },
      storage,
    );
    await batchGate.checkClaims(prepared as never, req);
    expect(getManySpy).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();

    let inFlight = 0;
    let maxInFlight = 0;
    let fallbackGets = 0;
    const getOnlyStorage = {
      delete: (n: typeof NETWORK, id: string) => storage.delete(n, id),
      get: async (n: typeof NETWORK, id: string) => {
        fallbackGets++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 2));
        inFlight--;
        return storage.get(n, id);
      },
      list: (n: typeof NETWORK) => storage.list(n),
      recordActivity: (...r: Parameters<typeof storage.recordActivity>) =>
        storage.recordActivity(...r),
      recordOpen: (r: Parameters<typeof storage.recordOpen>[0]) => storage.recordOpen(r),
      revertOpen: (w: Parameters<typeof storage.revertOpen>[0]) => storage.revertOpen(w),
    };
    const fallbackGate = createDelegatedCallerGate(
      { receiverAuthorizer: server.address, resolveCallerIdentity: () => CALLER },
      getOnlyStorage,
    );
    await fallbackGate.checkClaims(prepared as never, req);
    expect(fallbackGets).toBe(20);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(maxInFlight).toBeLessThanOrEqual(16);
  });

  it.each([
    { identity: undefined, name: "unauthenticated" },
    { identity: CALLER, name: "authenticated but delegated channel unbound" },
  ])(
    "rejects mixed claim batch when delegated channel follows non-delegated first claim ($name)",
    async ({ identity }) => {
      const selfAuth = await generateKeyPairSigner();
      const openedSelf = await buildOpen(137n, selfAuth.address);
      const openedDelegated = await buildOpen(138n, server.address);
      const req = requirements(server.address);
      const storage = new InMemoryPaymentChannelStorage();
      const gate = createDelegatedCallerGate(
        {
          receiverAuthorizer: server.address,
          resolveCallerIdentity: () => identity,
        },
        storage,
      );

      const prepared = [
        {
          channelId: openedSelf.channelId,
          claim: {
            channelConfig: openedSelf.payload.channelConfig,
            channelId: openedSelf.channelId,
            voucher: await signedVoucher(openedSelf.channelId, 1_000n),
          },
          terms: { receiverAuthorizer: selfAuth.address },
        },
        {
          channelId: openedDelegated.channelId,
          claim: {
            channelConfig: openedDelegated.payload.channelConfig,
            channelId: openedDelegated.channelId,
            voucher: await signedVoucher(openedDelegated.channelId, 1_000n),
          },
          terms: { receiverAuthorizer: server.address },
        },
      ] as unknown as PreparedClaim[];

      await expect(gate.checkClaims(prepared, req)).rejects.toThrow(
        BatchError.DELEGATED_UNAUTHENTICATED,
      );
    },
  );

  it("rejects conflicting non-top-up open before reservation and simulation", async () => {
    const opened = await buildDepositPayload({
      blockhash: { blockhash: RECEIVER, lastValidBlockHeight: 1n },
      depositAmount: 10_000n,
      feePayer: feePayer.address,
      firstCharge: 1_000n,
      mint: MINT,
      openSlot: 139n,
      payer,
      receiver: RECEIVER,
      receiverAuthorizer: server.address,
      salt: 0n,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    const { scheme, storage } = delegatedScheme("service-b");
    await storage.recordOpen(channelRecord(opened.channelId, { callerIdentity: CALLER }));

    const api = scheme as unknown as Record<string, ReturnType<typeof vi.fn>>;
    api.readChannel = vi.fn().mockResolvedValue(undefined);
    api.broadcastDurably = vi.fn();
    const cacheSpy = vi.spyOn(
      (scheme as unknown as { recovery: { duplicates: { reserve: () => Promise<boolean> } } })
        .recovery.duplicates,
      "reserve",
    );

    await expect(
      scheme.settle(
        { accepted: requirements(), payload: opened.payload, x402Version: 2 },
        requirements(),
      ),
    ).resolves.toMatchObject({
      errorReason: BatchError.DELEGATED_UNAUTHENTICATED,
      success: false,
    });
    expect(cacheSpy).not.toHaveBeenCalled();
    expect(api.broadcastDurably).not.toHaveBeenCalled();
  });
});

function stubClose(scheme: BatchSvmScheme, channelId: string, live: Channel): void {
  const api = scheme as unknown as {
    deriveChannelId: ReturnType<typeof vi.fn>;
    distributeInstruction: ReturnType<typeof vi.fn>;
    fetchChannel: ReturnType<typeof vi.fn>;
    readChannel: ReturnType<typeof vi.fn>;
    sealDependencies(): { nowSeconds(): number };
    submitRedemption: ReturnType<typeof vi.fn>;
  };
  api.deriveChannelId = vi.fn().mockResolvedValue(channelId);
  api.fetchChannel = vi.fn().mockResolvedValue(live);
  api.readChannel = vi.fn().mockResolvedValue(undefined);
  api.distributeInstruction = vi.fn().mockResolvedValue({
    accounts: [],
    data: new Uint8Array([9]),
    programAddress: address(RECEIVER),
  });
  api.submitRedemption = vi.fn().mockResolvedValue({
    ok: true,
    replayed: false,
    signature: SIGNATURE,
  });
  const original = api.sealDependencies.bind(scheme);
  api.sealDependencies = () => ({
    ...original(),
    attributeClose: async () => ({ paidToReceiver: 0n, refundedToPayer: 0n }),
    nowSeconds: () => NOW,
  });
}

async function signedVoucher(channelId: string, cumulative: bigint) {
  return {
    channelId,
    expiresAt: 0,
    maxClaimableAmount: cumulative.toString(),
    signature: await signVoucher(payer, { channelId, cumulativeAmount: cumulative, expiresAt: 0n }),
  };
}
