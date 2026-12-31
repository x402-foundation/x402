import { describe, it, expect, beforeEach, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { encodeAbiParameters, encodeEventTopics } from "viem";
import type { Log } from "viem";
import { InMemoryPendingSettlementStore } from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";

vi.mock("../../../src/multicall", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/multicall")>();
  return { ...actual, multicall: vi.fn() };
});

import { multicall } from "../../../src/multicall";
import { BatchSettlementEvmScheme } from "../../../src/batch-settlement/facilitator/scheme";
import {
  DelegatedAuthIdentityConflictError,
  InMemoryDelegatedAuthStore,
  type DelegatedAuthStore,
} from "../../../src/batch-settlement/storage/delegatedAuth";
import type { DelegatedSettleStep } from "../../../src/batch-settlement/facilitator/delegatedAuth";
import { computeChannelId as computeChannelIdForNetwork } from "../../../src/batch-settlement/utils";
import { buildErc3009DepositNonce } from "../../../src/batch-settlement/encoding";
import {
  BATCH_SETTLEMENT_ADDRESS,
  ERC3009_DEPOSIT_COLLECTOR_ADDRESS,
} from "../../../src/batch-settlement/constants";
import { batchSettlementABI } from "../../../src/batch-settlement/abi";
import * as Errors from "../../../src/batch-settlement/errors";
import { ErrSettlementPending } from "../../../src/exact/facilitator/errors";
import type {
  AuthorizerSigner,
  BatchSettlementClaimPayload,
  BatchSettlementDepositPayload,
  BatchSettlementEnrichedRefundPayload,
  BatchSettlementRefundPayload,
  BatchSettlementVoucherPayload,
  ChannelConfig,
} from "../../../src/batch-settlement/types";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import { signVoucher } from "../../../src/batch-settlement/client/voucher";

const mockedMulticall = vi.mocked(multicall);

const PAYER_ACCOUNT = privateKeyToAccount(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const AUTHORIZER_ACCOUNT = privateKeyToAccount(
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
);

const PAYER = PAYER_ACCOUNT.address;
const RECEIVER = "0x9876543210987654321098765432109876543210" as `0x${string}`;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`;
const FACILITATOR_ADDRESS = "0xFAC11174700123456789012345678901234aBCDe" as `0x${string}`;
const SELF_AUTH_ADDR = "0x2222222222222222222222222222222222222222" as `0x${string}`;
const NETWORK = "eip155:84532" as const;
const CHAIN_ID = 84532;

function toTypedDataSigner(account: ReturnType<typeof privateKeyToAccount>): AuthorizerSigner {
  return {
    address: account.address,
    signTypedData: msg =>
      account.signTypedData({
        domain: msg.domain,
        types: msg.types,
        primaryType: msg.primaryType,
        message: msg.message,
      } as Parameters<typeof account.signTypedData>[0]),
  };
}

const PAYER_SIGNER = toTypedDataSigner(PAYER_ACCOUNT);

function buildChannelConfig(
  receiverAuthorizer: `0x${string}`,
  saltHex = "0x0000000000000000000000000000000000000000000000000000000000000001",
): ChannelConfig {
  return {
    payer: PAYER,
    payerAuthorizer: PAYER,
    receiver: RECEIVER,
    receiverAuthorizer,
    token: ASSET,
    withdrawDelay: 900,
    salt: saltHex as `0x${string}`,
  };
}

function makeRequirements(receiverAuthorizer: `0x${string}`): PaymentRequirements {
  return {
    scheme: "batch-settlement",
    network: NETWORK,
    amount: "1000",
    asset: ASSET,
    payTo: RECEIVER,
    maxTimeoutSeconds: 3600,
    extra: {
      name: "USDC",
      version: "2",
      receiverAuthorizer,
    },
  };
}

function envelope(payload: object, requirements: PaymentRequirements): PaymentPayload {
  return {
    x402Version: 2,
    accepted: requirements,
    payload: payload as Record<string, unknown>,
  };
}

function mockDepositMulticall(channelBalance = 0n) {
  mockedMulticall.mockResolvedValueOnce([
    { status: "success", result: [channelBalance, 0n] },
    { status: "success", result: 100000n },
    { status: "success", result: [0n, 0n] },
    { status: "success", result: 0n },
  ]);
}

function mockChannelMulticall(balance = 10000n) {
  mockedMulticall.mockResolvedValueOnce([
    { status: "success", result: [balance, 0n] },
    { status: "success", result: [0n, 0n] },
    { status: "success", result: 0n },
  ]);
}

function makeDepositedLog(channelId: `0x${string}`, amount: bigint, newBalance: bigint): Log {
  return {
    address: BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Deposited",
      args: { channelId, sender: FACILITATOR_ADDRESS },
    }),
    data: encodeAbiParameters([{ type: "uint128" }, { type: "uint128" }], [amount, newBalance]),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

function makeRefundedLog(channelId: `0x${string}`, amount: bigint): Log {
  return {
    address: BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Refunded",
      args: { channelId, sender: FACILITATOR_ADDRESS },
    }),
    data: encodeAbiParameters([{ type: "uint128" }], [amount]),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

async function signErc3009DepositPayload(
  config: ChannelConfig,
  depositAmount = "10000",
  maxClaimableAmount = "1000",
  salt = "1",
): Promise<BatchSettlementDepositPayload> {
  const channelId = computeChannelIdForNetwork(config, NETWORK);
  const voucher = await signVoucher(PAYER_SIGNER, channelId, maxClaimableAmount, NETWORK);
  const now = Math.floor(Date.now() / 1000);
  const validAfter = String(now - 60);
  const validBefore = String(now + 3600);
  const nonce = buildErc3009DepositNonce(channelId, BigInt(salt));
  const authSig = await PAYER_ACCOUNT.signTypedData({
    domain: {
      name: "USDC",
      version: "2",
      chainId: CHAIN_ID,
      verifyingContract: ASSET,
    },
    types: {
      ReceiveWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "ReceiveWithAuthorization",
    message: {
      from: PAYER,
      to: ERC3009_DEPOSIT_COLLECTOR_ADDRESS,
      value: BigInt(depositAmount),
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
      nonce,
    },
  });

  return {
    type: "deposit",
    channelConfig: config,
    deposit: {
      amount: depositAmount,
      authorization: {
        erc3009Authorization: {
          validAfter,
          validBefore,
          salt,
          signature: authSig,
        },
      },
    },
    voucher,
  };
}

async function signVoucherPayload(
  config: ChannelConfig,
  maxClaimableAmount = "1000",
): Promise<BatchSettlementVoucherPayload> {
  const channelId = computeChannelIdForNetwork(config, NETWORK);
  const voucher = await signVoucher(PAYER_SIGNER, channelId, maxClaimableAmount, NETWORK);
  return {
    type: "voucher",
    channelConfig: config,
    voucher,
  };
}

async function signRefundVerifyPayload(
  config: ChannelConfig,
  maxClaimableAmount = "1000",
): Promise<BatchSettlementRefundPayload> {
  const vp = await signVoucherPayload(config, maxClaimableAmount);
  return {
    type: "refund",
    channelConfig: vp.channelConfig,
    voucher: vp.voucher,
  };
}

function buildSigner(overrides: Partial<FacilitatorEvmSigner> = {}): FacilitatorEvmSigner {
  return {
    getAddresses: vi.fn().mockReturnValue([FACILITATOR_ADDRESS]),
    readContract: vi.fn().mockResolvedValue(undefined),
    verifyTypedData: vi.fn().mockResolvedValue(true),
    writeContract: vi.fn().mockResolvedValue(`0x${"ab".repeat(32)}`),
    sendTransaction: vi.fn().mockResolvedValue(`0x${"ab".repeat(32)}`),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [] }),
    getCode: vi.fn().mockResolvedValue("0x"),
    ...overrides,
  };
}

describe("InMemoryDelegatedAuthStore", () => {
  it("enforces first-writer-wins, hides openToken on get, and reverts only on matching openToken", async () => {
    const store = new InMemoryDelegatedAuthStore();
    const channelId = `0x${"aa".repeat(32)}`;

    const created1 = await store.bind({
      channelId: channelId.toUpperCase(),
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
      openToken: "open-1",
    });
    expect(created1).toBe(true);

    const got = await store.get(channelId, NETWORK);
    expect(got).toEqual({
      channelId: channelId.toUpperCase(),
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });
    expect(got?.openToken).toBeUndefined();

    await expect(
      store.bind({
        channelId,
        network: NETWORK,
        callerIdentity: "project-b",
        receiver: RECEIVER,
        openToken: "open-2",
      }),
    ).rejects.toBeInstanceOf(DelegatedAuthIdentityConflictError);
    expect((await store.get(channelId, NETWORK))?.callerIdentity).toBe("project-a");

    await store.revertBind(channelId, NETWORK, "wrong-token");
    expect(await store.get(channelId, NETWORK)).toBeDefined();

    await store.revertBind(channelId, NETWORK, "open-1");
    expect(await store.get(channelId, NETWORK)).toBeUndefined();

    await store.bind({
      channelId,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
      openToken: "open-3",
    });
    const created2 = await store.bind({
      channelId,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
      openToken: "open-4",
    });
    expect(created2).toBe(false);
    await store.revertBind(channelId, NETWORK, "open-3");
    expect(await store.get(channelId, NETWORK)).toBeDefined();

    const channelIdB = `0x${"bb".repeat(32)}`;
    const channelIdMissing = `0x${"cc".repeat(32)}`;
    await store.bind({
      channelId: channelIdB,
      network: NETWORK,
      callerIdentity: "project-b",
      receiver: RECEIVER,
      openToken: "open-b",
    });
    const many = await store.getMany(
      [channelId.toUpperCase(), channelIdB, channelIdMissing],
      NETWORK,
    );
    expect(many.size).toBe(2);
    expect(many.get(channelId.toLowerCase())?.callerIdentity).toBe("project-a");
    expect(many.get(channelId.toLowerCase())?.openToken).toBeUndefined();
    expect(many.get(channelIdB.toLowerCase())?.callerIdentity).toBe("project-b");
    expect(many.has(channelIdMissing.toLowerCase())).toBe(false);
  });
});

describe("BatchSettlementEvmScheme delegated caller gate", () => {
  const authorizer = toTypedDataSigner(AUTHORIZER_ACCOUNT);

  beforeEach(() => {
    mockedMulticall.mockReset();
  });

  it("requires delegatedAuthStore when resolveCallerIdentity is configured and advertises delegatedRefund: true", () => {
    expect(
      () =>
        new BatchSettlementEvmScheme(buildSigner(), authorizer, {
          resolveCallerIdentity: () => "project-a",
        }),
    ).toThrow(/resolveCallerIdentity requires delegatedAuthStore/);

    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: new InMemoryDelegatedAuthStore(),
    });
    expect(scheme.getExtra(NETWORK)).toEqual({
      receiverAuthorizer: authorizer.address,
      delegatedRefund: true,
    });
  });

  it("blocks cross-project verify and refund after project-a deposit settle, while allowing project-a", async () => {
    const config = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a1`);
    const channelId = computeChannelIdForNetwork(config, NETWORK);
    const reqs = makeRequirements(authorizer.address);
    const delegatedStore = new InMemoryDelegatedAuthStore();

    mockDepositMulticall(0n);
    const depositSigner = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [makeDepositedLog(channelId, 10000n, 10000n)],
      }),
    });
    const schemeA = new BatchSettlementEvmScheme(depositSigner, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: delegatedStore,
    });
    const depositPayload = await signErc3009DepositPayload(config, "10000", "1000");
    const settled = await schemeA.settle(envelope(depositPayload, reqs), reqs);
    expect(settled.success).toBe(true);

    let gotStep: DelegatedSettleStep | undefined;
    const schemeB = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: ctx => {
        gotStep = ctx.step;
        return "project-b";
      },
      delegatedAuthStore: delegatedStore,
    });
    const voucherPayload = await signVoucherPayload(config, "1000");
    const verifyB = await schemeB.verify(envelope(voucherPayload, reqs), reqs);
    expect(verifyB.isValid).toBe(false);
    expect(verifyB.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
    expect(gotStep).toBe("verify");

    mockChannelMulticall(10000n);
    const verifyA = await schemeA.verify(envelope(voucherPayload, reqs), reqs);
    expect(verifyA.isValid).toBe(true);

    const unsignedRefund: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: voucherPayload.voucher,
      amount: "9000",
      refundNonce: "0",
      claims: [],
    };
    const refundB = await schemeB.settle(envelope(unsignedRefund, reqs), reqs);
    expect(refundB.success).toBe(false);
    expect(refundB.errorReason).toBe(Errors.ErrRefundAuthorizerSignature);

    mockChannelMulticall(10000n);
    const refundSignerA = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [makeRefundedLog(channelId, 9000n)],
      }),
    });
    const schemeARefund = new BatchSettlementEvmScheme(refundSignerA, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: delegatedStore,
    });
    const refundA = await schemeARefund.settle(envelope(unsignedRefund, reqs), reqs);
    expect(refundA.success).toBe(true);
  });

  it("rejects unbound delegated channels and fails closed on store errors", async () => {
    const config = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a2`);
    const reqs = makeRequirements(authorizer.address);

    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: new InMemoryDelegatedAuthStore(),
    });

    const vp = await signVoucherPayload(config, "1000");
    const vResp = await scheme.verify(envelope(vp, reqs), reqs);
    expect(vResp.isValid).toBe(false);
    expect(vResp.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    const rp = await signRefundVerifyPayload(config, "1000");
    const rResp = await scheme.verify(envelope(rp, reqs), reqs);
    expect(rResp.isValid).toBe(false);
    expect(rResp.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    const claimPayload: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: vp.voucher.signature,
          totalClaimed: "1000",
        },
      ],
    };
    const cResp = await scheme.settle(envelope(claimPayload, reqs), reqs);
    expect(cResp.success).toBe(false);
    expect(cResp.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    const failingStore: DelegatedAuthStore = {
      bind: async () => {
        throw new Error("store down");
      },
      get: async () => {
        throw new Error("store down");
      },
      revertBind: async () => {},
    };
    const failingScheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: failingStore,
    });
    const vErr = await failingScheme.verify(envelope(vp, reqs), reqs);
    expect(vErr.isValid).toBe(false);
    expect(vErr.invalidReason).toBe(Errors.ErrVoucherStoreUnavailable);

    const cErr = await failingScheme.settle(envelope(claimPayload, reqs), reqs);
    expect(cErr.success).toBe(false);
    expect(cErr.errorReason).toBe(Errors.ErrVoucherStoreUnavailable);
  });

  it("skips caller resolution and store lookups for self-authorizing non-delegated verify (voucher/refund) and signed claims, while still checking deposit verify and unsigned claims", async () => {
    const config = buildChannelConfig(SELF_AUTH_ADDR, `0x${"00".repeat(31)}a3`);
    const channelId = computeChannelIdForNetwork(config, NETWORK);
    const reqs = makeRequirements(SELF_AUTH_ADDR);
    const delegatedStore = new InMemoryDelegatedAuthStore();
    const getSpy = vi.spyOn(delegatedStore, "get");
    const getManySpy = vi.spyOn(delegatedStore, "getMany");
    const resolveSpy = vi.fn(() => "");

    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: resolveSpy,
      delegatedAuthStore: delegatedStore,
    });

    const vp = await signVoucherPayload(config, "1000");
    mockChannelMulticall(10000n);
    const vResp = await scheme.verify(envelope(vp, reqs), reqs);
    expect(vResp.isValid).toBe(true);

    const rp = await signRefundVerifyPayload(config, "1000");
    mockChannelMulticall(10000n);
    const rResp = await scheme.verify(envelope(rp, reqs), reqs);
    expect(rResp.isValid).toBe(true);

    const signedClaim: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: vp.voucher.signature,
          totalClaimed: "1000",
        },
      ],
      claimAuthorizerSignature: `0x${"11".repeat(65)}`,
    };
    const cResp = await scheme.settle(envelope(signedClaim, reqs), reqs);
    expect(cResp.success).toBe(true);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();
    expect(getManySpy).not.toHaveBeenCalled();

    await delegatedStore.bind({
      channelId,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });

    mockChannelMulticall(10000n);
    const vStillOk = await scheme.verify(envelope(vp, reqs), reqs);
    expect(vStillOk.isValid).toBe(true);
    const cStillOk = await scheme.settle(envelope(signedClaim, reqs), reqs);
    expect(cStillOk.success).toBe(true);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(getSpy).not.toHaveBeenCalled();

    const dp = await signErc3009DepositPayload(config, "10000", "1000");
    const dConflict = await scheme.verify(envelope(dp, reqs), reqs);
    expect(dConflict.isValid).toBe(false);
    expect(dConflict.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    const unsignedClaim: BatchSettlementClaimPayload = {
      type: "claim",
      claims: signedClaim.claims,
    };
    const cUnsigned = await scheme.settle(envelope(unsignedClaim, reqs), reqs);
    expect(cUnsigned.success).toBe(false);
    expect(cUnsigned.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
  });

  it("allows brand-new and same-project top-up deposit verify, but rejects wrong-project top-up", async () => {
    const config = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a4`);
    const channelId = computeChannelIdForNetwork(config, NETWORK);
    const reqs = makeRequirements(authorizer.address);
    const delegatedStore = new InMemoryDelegatedAuthStore();
    const depositPayload = await signErc3009DepositPayload(config, "10000", "1000");

    const schemeA = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: delegatedStore,
    });
    mockDepositMulticall(0n);
    const newResp = await schemeA.verify(envelope(depositPayload, reqs), reqs);
    expect(newResp.isValid).toBe(true);

    await delegatedStore.bind({
      channelId,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });

    mockDepositMulticall(10000n);
    const sameResp = await schemeA.verify(envelope(depositPayload, reqs), reqs);
    expect(sameResp.isValid).toBe(true);

    const schemeB = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-b",
      delegatedAuthStore: delegatedStore,
    });
    const wrongResp = await schemeB.verify(envelope(depositPayload, reqs), reqs);
    expect(wrongResp.isValid).toBe(false);
    expect(wrongResp.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
  });

  it("rejects multi-claim batch before submission if any channel belongs to another caller", async () => {
    const cfgA = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a5`);
    const cfgB = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a6`);
    const chanA = computeChannelIdForNetwork(cfgA, NETWORK);
    const chanB = computeChannelIdForNetwork(cfgB, NETWORK);
    const reqs = makeRequirements(authorizer.address);

    const delegatedStore = new InMemoryDelegatedAuthStore();
    await delegatedStore.bind({
      channelId: chanA,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });
    await delegatedStore.bind({
      channelId: chanB,
      network: NETWORK,
      callerIdentity: "project-b",
      receiver: RECEIVER,
    });

    const signer = buildSigner();
    let resolveCalls = 0;
    let gotStep: DelegatedSettleStep | undefined;
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      resolveCallerIdentity: ctx => {
        resolveCalls++;
        gotStep = ctx.step;
        return "project-a";
      },
      delegatedAuthStore: delegatedStore,
    });

    const claimPayload: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: cfgA, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
        {
          voucher: { channel: cfgB, maxClaimableAmount: "1000" },
          signature: "0xbeef",
          totalClaimed: "1000",
        },
      ],
    };

    const resp = await scheme.settle(envelope(claimPayload, reqs), reqs);
    expect(resp.success).toBe(false);
    expect(resp.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(resolveCalls).toBe(1);
    expect(gotStep).toBe("claim");
  });

  it("reverts newly created binding on definitive deposit failure, keeps it on settlement_pending, and blocks wrong-caller pending reconcile", async () => {
    const config = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a7`);
    const channelId = computeChannelIdForNetwork(config, NETWORK);
    const reqs = makeRequirements(authorizer.address);
    const depositPayload = await signErc3009DepositPayload(config, "10000", "1000");

    const store1 = new InMemoryDelegatedAuthStore();
    mockDepositMulticall(0n);
    const failingBroadcastSigner = buildSigner({
      writeContract: vi.fn().mockRejectedValue(new Error("nonce too low")),
    });
    const scheme1 = new BatchSettlementEvmScheme(failingBroadcastSigner, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: store1,
    });
    const res1 = await scheme1.settle(envelope(depositPayload, reqs), reqs);
    expect(res1.success).toBe(false);
    expect(await store1.get(channelId, NETWORK)).toBeUndefined();

    const store2 = new InMemoryDelegatedAuthStore();
    const pendingStore = new InMemoryPendingSettlementStore();
    mockDepositMulticall(0n);
    const pendingSigner = buildSigner({
      writeContract: vi.fn().mockResolvedValue(`0x${"ef".repeat(32)}`),
      waitForTransactionReceipt: vi
        .fn()
        .mockRejectedValue(new Error("Timed out waiting for receipt")),
    });
    const schemeA = new BatchSettlementEvmScheme(pendingSigner, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: store2,
      pendingSettlementStore: pendingStore,
    });
    const resPending = await schemeA.settle(envelope(depositPayload, reqs), reqs);
    expect(resPending.success).toBe(false);
    expect(resPending.errorReason).toBe(ErrSettlementPending);
    expect((await store2.get(channelId, NETWORK))?.callerIdentity).toBe("project-a");

    const sig = depositPayload.deposit.authorization.erc3009Authorization?.signature ?? "";
    expect(sig).not.toBe("");
    const cacheKey = `batch-settlement-deposit:${NETWORK}:${channelId.toLowerCase()}:${sig}`;
    expect(await pendingStore.get(cacheKey)).toBe(`0x${"ef".repeat(32)}`);

    const waitSpy = vi.fn();
    const schemeB = new BatchSettlementEvmScheme(
      buildSigner({ waitForTransactionReceipt: waitSpy }),
      authorizer,
      {
        resolveCallerIdentity: () => "project-b",
        delegatedAuthStore: store2,
        pendingSettlementStore: pendingStore,
      },
    );
    const resWrong = await schemeB.settle(envelope(depositPayload, reqs), reqs);
    expect(resWrong.success).toBe(false);
    expect(resWrong.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
    expect(waitSpy).not.toHaveBeenCalled();
    expect(await pendingStore.get(cacheKey)).toBe(`0x${"ef".repeat(32)}`);

    // Cross-channel signature confusion: project-b pairs project-a's signature with project-b's own channelId.
    const ownCfg = buildChannelConfig(authorizer.address, `0x${"99".repeat(32)}` as `0x${string}`);
    const ownCid = computeChannelIdForNetwork(ownCfg, NETWORK);
    await store2.bind({
      channelId: ownCid,
      network: NETWORK,
      callerIdentity: "project-b",
      receiver: RECEIVER,
    });
    const crossChannelPayload: BatchSettlementDepositPayload = {
      ...depositPayload,
      channelConfig: ownCfg,
      voucher: { ...depositPayload.voucher, channelId: ownCid },
    };
    const resCross = await schemeB.settle(envelope(crossChannelPayload, reqs), reqs);
    expect(resCross.success).toBe(false);
    expect(waitSpy).not.toHaveBeenCalled();
    expect(await pendingStore.get(cacheKey)).toBe(`0x${"ef".repeat(32)}`);
  });

  it("uses getMany on multi-claim batches when supported and falls back to bounded-concurrency get otherwise", async () => {
    const reqs = makeRequirements(authorizer.address);
    const baseStore = new InMemoryDelegatedAuthStore();
    const claims: BatchSettlementClaimPayload["claims"] = [];

    for (let i = 1; i <= 20; i++) {
      const salt = `0x${i.toString(16).padStart(64, "0")}` as `0x${string}`;
      const cfg = buildChannelConfig(authorizer.address, salt);
      const cid = computeChannelIdForNetwork(cfg, NETWORK);
      await baseStore.bind({
        channelId: cid,
        network: NETWORK,
        callerIdentity: "project-a",
        receiver: RECEIVER,
      });
      claims.push({
        voucher: { channel: cfg, maxClaimableAmount: "1000" },
        signature: "0xcafe",
        totalClaimed: "1000",
      });
    }

    const getSpy = vi.spyOn(baseStore, "get");
    const getManySpy = vi.spyOn(baseStore, "getMany");
    const batchScheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: baseStore,
    });
    const batchResp = await batchScheme.settle(
      envelope({ type: "claim", claims } satisfies BatchSettlementClaimPayload, reqs),
      reqs,
    );
    expect(batchResp.success).toBe(true);
    expect(getManySpy).toHaveBeenCalledTimes(1);
    expect(getSpy).not.toHaveBeenCalled();

    let inFlight = 0;
    let maxInFlight = 0;
    let fallbackGets = 0;
    const getOnlyStore: DelegatedAuthStore = {
      bind: b => baseStore.bind(b),
      get: async (cid, net) => {
        fallbackGets++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 2));
        inFlight--;
        return baseStore.get(cid, net);
      },
      revertBind: (cid, net, tok) => baseStore.revertBind(cid, net, tok),
    };
    const fallbackScheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: getOnlyStore,
    });
    const fallbackResp = await fallbackScheme.settle(
      envelope({ type: "claim", claims } satisfies BatchSettlementClaimPayload, reqs),
      reqs,
    );
    expect(fallbackResp.success).toBe(true);
    expect(fallbackGets).toBe(20);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(maxInFlight).toBeLessThanOrEqual(16);
  });

  it("rejects self-managed refund with cross-tenant delegated bundled claims (signed and unsigned)", async () => {
    const reqs = makeRequirements(authorizer.address);
    const store = new InMemoryDelegatedAuthStore();

    const selfCfg = buildChannelConfig(
      "0x2222222222222222222222222222222222222222",
      `0x${"51".repeat(32)}`,
    );
    const selfCid = computeChannelIdForNetwork(selfCfg, NETWORK);

    const ownDelegatedCfg = buildChannelConfig(authorizer.address, `0x${"52".repeat(32)}`);
    const ownDelegatedCid = computeChannelIdForNetwork(ownDelegatedCfg, NETWORK);

    const otherDelegatedCfg = buildChannelConfig(authorizer.address, `0x${"53".repeat(32)}`);
    const otherDelegatedCid = computeChannelIdForNetwork(otherDelegatedCfg, NETWORK);

    await store.bind({
      channelId: ownDelegatedCid,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });
    await store.bind({
      channelId: otherDelegatedCid,
      network: NETWORK,
      callerIdentity: "project-b",
      receiver: RECEIVER,
    });

    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: store,
    });

    const otherClaim = {
      voucher: { channel: otherDelegatedCfg, maxClaimableAmount: "1000" },
      signature: "0xbeef" as `0x${string}`,
      totalClaimed: "1000",
    };

    const signedRefundResp = await scheme.settle(
      envelope(
        {
          type: "refund",
          channelConfig: selfCfg,
          voucher: { channelId: selfCid, maxClaimableAmount: "1000", signature: "0xcafe" },
          amount: "500",
          refundNonce: "0",
          refundAuthorizerSignature: `0x${"22".repeat(65)}`,
          claims: [otherClaim],
        },
        reqs,
      ),
      reqs,
    );
    expect(signedRefundResp.success).toBe(false);
    expect(signedRefundResp.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    const unsignedRefundResp = await scheme.settle(
      envelope(
        {
          type: "refund",
          channelConfig: ownDelegatedCfg,
          voucher: { channelId: ownDelegatedCid, maxClaimableAmount: "1000", signature: "0xcafe" },
          amount: "500",
          refundNonce: "0",
          claims: [otherClaim],
        },
        reqs,
      ),
      reqs,
    );
    expect(unsignedRefundResp.success).toBe(false);
    expect(unsignedRefundResp.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("rejects signed self-managed refund on another project's delegated channel and preserves pending refund entry", async () => {
    const reqs = makeRequirements(authorizer.address);
    const store = new InMemoryDelegatedAuthStore();
    const pendingStore = new InMemoryPendingSettlementStore();

    const otherCfg = buildChannelConfig(
      authorizer.address,
      `0x${"61".repeat(32)}` as `0x${string}`,
    );
    const otherCid = computeChannelIdForNetwork(otherCfg, NETWORK);
    await store.bind({
      channelId: otherCid,
      network: NETWORK,
      callerIdentity: "project-b",
      receiver: RECEIVER,
    });

    const refundKey = `batch-settlement-refund:${otherCid.toLowerCase()}:0`;
    const priorTx = `0x${"aa".repeat(32)}` as `0x${string}`;
    await pendingStore.set(refundKey, priorTx);

    const waitSpy = vi.fn();
    const signer = buildSigner({ waitForTransactionReceipt: waitSpy });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: store,
      pendingSettlementStore: pendingStore,
    });

    const resp = await scheme.settle(
      envelope(
        {
          type: "refund",
          channelConfig: otherCfg,
          voucher: { channelId: otherCid, maxClaimableAmount: "1000", signature: "0xcafe" },
          amount: "500",
          refundNonce: "0",
          refundAuthorizerSignature: `0x${"99".repeat(65)}`,
          claims: [],
        },
        reqs,
      ),
      reqs,
    );
    expect(resp.success).toBe(false);
    expect(resp.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
    expect(waitSpy).not.toHaveBeenCalled();
    expect(await pendingStore.get(refundKey)).toBe(priorTx);
  });

  it("rejects unbound delegated top-up on verify and settle without adopting channel, and allows bound owner", async () => {
    const config = buildChannelConfig(authorizer.address, `0x${"00".repeat(31)}a9`);
    const channelId = computeChannelIdForNetwork(config, NETWORK);
    const reqs = makeRequirements(authorizer.address);
    const delegatedStore = new InMemoryDelegatedAuthStore();
    const depositPayload = await signErc3009DepositPayload(config, "10000", "1000");

    const writeSpy = vi.fn().mockResolvedValue(`0x${"aa".repeat(32)}` as `0x${string}`);
    const signer = buildSigner({
      writeContract: writeSpy,
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [makeDepositedLog(channelId, 10000n, 15000n)],
      }),
    });
    const schemeA = new BatchSettlementEvmScheme(signer, authorizer, {
      resolveCallerIdentity: () => "project-a",
      delegatedAuthStore: delegatedStore,
    });

    // Unbound already-open channel (prior balance > 0) must be rejected on verify and settle.
    mockDepositMulticall(5000n);
    const verifyUnbound = await schemeA.verify(envelope(depositPayload, reqs), reqs);
    expect(verifyUnbound.isValid).toBe(false);
    expect(verifyUnbound.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    mockDepositMulticall(5000n);
    const settleUnbound = await schemeA.settle(envelope(depositPayload, reqs), reqs);
    expect(settleUnbound.success).toBe(false);
    expect(settleUnbound.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
    expect(writeSpy).not.toHaveBeenCalled();
    expect(await delegatedStore.get(channelId, NETWORK)).toBeUndefined();

    // Once bound to project-a, top-up succeeds on both verify and settle.
    await delegatedStore.bind({
      channelId,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });
    mockDepositMulticall(5000n);
    const verifyBound = await schemeA.verify(envelope(depositPayload, reqs), reqs);
    expect(verifyBound.isValid).toBe(true);

    mockDepositMulticall(5000n);
    const settleBound = await schemeA.settle(envelope(depositPayload, reqs), reqs);
    expect(settleBound.success).toBe(true);
    expect(writeSpy).toHaveBeenCalledTimes(1);
  });

  it("allows self-authorized deposit verify and settle with empty caller identity without binding, while rejecting conflicting binding", async () => {
    const sellerKey = "0x2222222222222222222222222222222222222222" as `0x${string}`;
    const config = buildChannelConfig(sellerKey, `0x${"00".repeat(31)}aa`);
    const channelId = computeChannelIdForNetwork(config, NETWORK);
    const reqs = makeRequirements(sellerKey);
    const delegatedStore = new InMemoryDelegatedAuthStore();
    const depositPayload = await signErc3009DepositPayload(config, "10000", "1000");

    const writeSpy = vi.fn().mockResolvedValue(`0x${"bb".repeat(32)}` as `0x${string}`);
    const signer = buildSigner({
      writeContract: writeSpy,
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [makeDepositedLog(channelId, 10000n, 10000n)],
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      resolveCallerIdentity: () => "",
      delegatedAuthStore: delegatedStore,
    });

    mockDepositMulticall(0n);
    const verifyResp = await scheme.verify(envelope(depositPayload, reqs), reqs);
    expect(verifyResp.isValid).toBe(true);

    mockDepositMulticall(0n);
    const settleResp = await scheme.settle(envelope(depositPayload, reqs), reqs);
    expect(settleResp.success).toBe(true);
    expect(await delegatedStore.get(channelId, NETWORK)).toBeUndefined();

    // Pre-existing binding for another caller is rejected on both verify and settle.
    await delegatedStore.bind({
      channelId,
      network: NETWORK,
      callerIdentity: "project-a",
      receiver: RECEIVER,
    });
    const verifyConflict = await scheme.verify(envelope(depositPayload, reqs), reqs);
    expect(verifyConflict.isValid).toBe(false);
    expect(verifyConflict.invalidReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);

    const settleConflict = await scheme.settle(envelope(depositPayload, reqs), reqs);
    expect(settleConflict.success).toBe(false);
    expect(settleConflict.errorReason).toBe(Errors.ErrDelegatedSettleUnauthenticated);
  });
});
