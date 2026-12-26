import { describe, it, expect, beforeEach, vi } from "vitest";
import type { MockedFunction } from "vitest";

vi.mock("../../../src/multicall", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/multicall")>();
  return { ...actual, multicall: vi.fn() };
});

import { multicall } from "../../../src/multicall";
import { BatchSettlementEvmScheme } from "../../../src/batch-settlement/facilitator/scheme";
import { computeChannelId as computeChannelIdForNetwork } from "../../../src/batch-settlement/utils";
import * as Errors from "../../../src/batch-settlement/errors";
import { ErrSettlementPending } from "../../../src/exact/facilitator/errors";
import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import type {
  ChannelConfig,
  AuthorizerSigner,
  BatchSettlementDepositPayload,
  BatchSettlementEnrichedRefundPayload,
} from "../../../src/batch-settlement/types";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { encodeAbiParameters, encodeEventTopics, type Log } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { batchSettlementABI } from "../../../src/batch-settlement/abi";
import { BATCH_SETTLEMENT_ADDRESS } from "../../../src/batch-settlement/constants";

const mockedMulticall = multicall as unknown as MockedFunction<typeof multicall>;

const PAYER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as `0x${string}`;
const RECEIVER = "0x9876543210987654321098765432109876543210" as `0x${string}`;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`;
const FACILITATOR_ADDRESS = "0xFAC11174700123456789012345678901234aBCDe" as `0x${string}`;
const NETWORK = "eip155:84532";
const RECEIVER_AUTHORIZER = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as `0x${string}`;
const MOCK_TX_HASH = ("0x" + "ab".repeat(32)) as `0x${string}`;

function computeChannelId(config: ChannelConfig): `0x${string}` {
  return computeChannelIdForNetwork(config, NETWORK);
}

function buildAuthorizerSigner(): AuthorizerSigner {
  const account = privateKeyToAccount(
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  );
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

function buildChannelConfig(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    payer: PAYER,
    payerAuthorizer: ZERO_ADDR,
    receiver: RECEIVER,
    receiverAuthorizer: RECEIVER_AUTHORIZER,
    token: ASSET,
    withdrawDelay: 900,
    salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
    ...overrides,
  };
}

function makeRequirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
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
      receiverAuthorizer: RECEIVER_AUTHORIZER,
      assetTransferMethod: "eip3009",
      withdrawDelay: 900,
    },
    ...overrides,
  };
}

function buildSigner(overrides: Partial<FacilitatorEvmSigner> = {}): FacilitatorEvmSigner {
  return {
    getAddresses: () => [FACILITATOR_ADDRESS],
    readContract: vi.fn().mockImplementation(args => {
      if (args.functionName === "isValidSignature") return Promise.resolve("0x1626ba7e");
      if (args.functionName === "receivers") return Promise.resolve([2500n, 0n]);
      return Promise.resolve(undefined);
    }),
    verifyTypedData: vi.fn().mockResolvedValue(true),
    writeContract: vi.fn().mockResolvedValue(MOCK_TX_HASH),
    sendTransaction: vi.fn(),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
    getCode: vi.fn().mockResolvedValue("0x6080604052"),
    ...overrides,
  };
}

function envelopeDeposit(payload: BatchSettlementDepositPayload): PaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: "batch-settlement", network: NETWORK },
    payload: payload as unknown as Record<string, unknown>,
  } as unknown as PaymentPayload;
}

/**
 * Builds an ERC-3009 deposit payload keyed by `signature` for pending-settlement
 * store tests.
 *
 * @param channelId - The channel id from the accompanying voucher/channelConfig
 * @param signature - The ERC-3009 authorization signature, used as the store key
 * @returns A deposit payload envelope
 */
function buildDepositPayload(
  channelId: `0x${string}`,
  config: ChannelConfig,
  signature: string,
): BatchSettlementDepositPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    type: "deposit",
    channelConfig: config,
    voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
    deposit: {
      amount: "10000",
      authorization: {
        erc3009Authorization: {
          validAfter: String(now - 600),
          validBefore: String(now + 3600),
          salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
          signature,
        },
      },
    },
  };
}

// verifyDeposit's shared-state multicall: channels, balanceOf, pendingWithdrawals, refundNonce.
const VERIFY_MULTICALL_RESULT = [
  { status: "success", result: [0n, 0n] },
  { status: "success", result: 1_000_000n },
  { status: "success", result: [0n, 0n] },
  { status: "success", result: 0n },
];

const LAGGING_CHANNEL_STATE_READ = [
  { status: "success", result: [0n, 300n] },
  { status: "success", result: [0n, 42n] },
  { status: "success", result: 5n },
];

function depositedReceipt(channelId: `0x${string}`, newBalance = 10_000n) {
  const log = {
    address: BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Deposited",
      args: { channelId, sender: FACILITATOR_ADDRESS },
    }),
    data: encodeAbiParameters([{ type: "uint128" }, { type: "uint128" }], [10_000n, newBalance]),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
  return vi.fn().mockResolvedValue({ status: "success", logs: [log] });
}

function depositKey(channelId: string, sig: string): string {
  return `batch-settlement-deposit:${NETWORK}:${channelId.toLowerCase()}:${sig}`;
}

describe("BatchSettlementEvmScheme deposit pending-settlement store integration", () => {
  const authorizer = buildAuthorizerSigner();
  let store: PendingSettlementStore;

  beforeEach(() => {
    mockedMulticall.mockReset();
    store = new InMemoryPendingSettlementStore();
  });

  it("cache-miss + broadcast success: leaves no pending entry", async () => {
    mockedMulticall.mockResolvedValueOnce(VERIFY_MULTICALL_RESULT);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSigner({ waitForTransactionReceipt: depositedReceipt(channelId) });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const dp = buildDepositPayload(channelId, config, "0xfeedface1");

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(true);
    expect(signer.writeContract).toHaveBeenCalledTimes(1);
    expect(await store.get(depositKey(channelId, "0xfeedface1"))).toBeUndefined();
  });

  it("cache-miss + failed receipt wait: returns settlement_pending and populates the store keyed by network, channelId, and authorization signature", async () => {
    mockedMulticall.mockResolvedValue(VERIFY_MULTICALL_RESULT);
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("rpc: timeout")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const dp = buildDepositPayload(channelId, config, "0xfeedface2");

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(ErrSettlementPending);
    expect(result.transaction).toBe(MOCK_TX_HASH);
    expect(await store.get(depositKey(channelId, "0xfeedface2"))).toBe(MOCK_TX_HASH);
  });

  it("cache-hit: skips verify/broadcast and reconciles with the Deposited balance plus one read", async () => {
    mockedMulticall.mockResolvedValue(LAGGING_CHANNEL_STATE_READ);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSigner({ waitForTransactionReceipt: depositedReceipt(channelId) });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const dp = buildDepositPayload(channelId, config, "0xfeedface3");
    await store.set(depositKey(channelId, "0xfeedface3"), MOCK_TX_HASH);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(true);
    expect(result.transaction).toBe(MOCK_TX_HASH);
    expect(result.extra).toEqual({
      channelState: {
        channelId,
        balance: "10000",
        totalClaimed: "300",
        withdrawRequestedAt: 42,
        refundNonce: "5",
      },
    });
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(signer.waitForTransactionReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ hash: MOCK_TX_HASH }),
    );
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
    expect(await store.get(depositKey(channelId, "0xfeedface3"))).toBeUndefined();
  });

  it("cache-hit: returns the Deposited balance when the post-confirm read fails", async () => {
    mockedMulticall.mockRejectedValueOnce(new Error("rpc read failed"));
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSigner({ waitForTransactionReceipt: depositedReceipt(channelId, 12_345n) });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const dp = buildDepositPayload(channelId, config, "0xfeedface7");
    await store.set(depositKey(channelId, "0xfeedface7"), MOCK_TX_HASH);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(true);
    expect(result.transaction).toBe(MOCK_TX_HASH);
    expect(result.extra).toEqual({
      channelState: { channelId, balance: "12345" },
    });
    expect(await store.get(depositKey(channelId, "0xfeedface7"))).toBeUndefined();
  });

  it("cache-hit: fails terminally without reading when the receipt has no Deposited event", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [] }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const dp = buildDepositPayload(channelId, config, "0xfeedface8");
    await store.set(depositKey(channelId, "0xfeedface8"), MOCK_TX_HASH);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrDepositTransactionFailed);
    expect(result.transaction).toBe(MOCK_TX_HASH);
    expect(mockedMulticall).not.toHaveBeenCalled();
    expect(await store.get(depositKey(channelId, "0xfeedface8"))).toBeUndefined();
  });

  it("cache-hit: fails with ErrReceiptLogsUnavailable when the signer drops the receipt logs", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const dp = buildDepositPayload(channelId, config, "0xfeedface9");
    await store.set(depositKey(channelId, "0xfeedface9"), MOCK_TX_HASH);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrReceiptLogsUnavailable);
    expect(mockedMulticall).not.toHaveBeenCalled();
  });

  it("cache-hit: still-unconfirmed receipt wait returns settlement_pending again and preserves the store entry", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("still pending")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const dp = buildDepositPayload(channelId, config, "0xfeedface4");
    await store.set(depositKey(channelId, "0xfeedface4"), MOCK_TX_HASH);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(ErrSettlementPending);
    expect(result.transaction).toBe(MOCK_TX_HASH);
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(await store.get(depositKey(channelId, "0xfeedface4"))).toBe(MOCK_TX_HASH);
  });

  it("terminal verify failure (insufficient balance) never touches the store", async () => {
    // verifySharedDepositState's balanceOf call reports less than the deposit amount.
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const dp = buildDepositPayload(channelId, config, "0xfeedface5");

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrInsufficientBalance);
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(await store.get(depositKey(channelId, "0xfeedface5"))).toBeUndefined();
  });

  it("cache-hit: maps a Permit2 execution failure instead of re-broadcasting", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "isValidSignature") return Promise.resolve("0x1626ba7e");
        if (args.functionName === "allowance") return Promise.reject(new Error("rpc down"));
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const dp: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {
          permit2Authorization: {
            from: PAYER,
            permitted: { token: ASSET, amount: "10000" },
            spender: "0x0000000000000000000000000000000000000001",
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface-permit2",
          },
        },
      },
    };
    await store.set(depositKey(channelId, "0xfeedface-permit2"), MOCK_TX_HASH);

    const result = await scheme.settle(
      envelopeDeposit(dp),
      makeRequirements({
        extra: {
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          assetTransferMethod: "permit2",
          withdrawDelay: 900,
        },
      }),
    );

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrPermit2AllowanceRequired);
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(signer.waitForTransactionReceipt).not.toHaveBeenCalled();
  });

  it("defaults to a fresh in-memory store when none is provided", async () => {
    mockedMulticall.mockResolvedValueOnce(VERIFY_MULTICALL_RESULT);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSigner({ waitForTransactionReceipt: depositedReceipt(channelId) });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const dp = buildDepositPayload(channelId, config, "0xfeedface6");

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(true);
  });
});

describe("BatchSettlementEvmScheme refund pending-settlement store integration", () => {
  const authorizer = buildAuthorizerSigner();
  const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
  const channelId = computeChannelId(config);
  const refundKey = (nonce: string) =>
    `batch-settlement-refund:${channelId.toLowerCase()}:${nonce}`;
  let store: PendingSettlementStore;

  beforeEach(() => {
    mockedMulticall.mockReset();
    store = new InMemoryPendingSettlementStore();
  });

  function channelRead(refundNonce: bigint) {
    return [
      { status: "success", result: [10_000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: refundNonce },
    ];
  }

  function refundedReceipt(amount: bigint) {
    const log = {
      address: BATCH_SETTLEMENT_ADDRESS,
      topics: encodeEventTopics({
        abi: batchSettlementABI,
        eventName: "Refunded",
        args: { channelId, sender: FACILITATOR_ADDRESS },
      }),
      data: encodeAbiParameters([{ type: "uint128" }], [amount]),
    } as Log;
    return { status: "success", logs: [log] };
  }

  function refundPayload(
    overrides: Partial<BatchSettlementEnrichedRefundPayload> = {},
  ): BatchSettlementEnrichedRefundPayload {
    return {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig",
      claims: [],
      ...overrides,
    };
  }

  function settleRefund(signer: FacilitatorEvmSigner, payload = refundPayload()) {
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      pendingSettlementStore: store,
    });
    return scheme.settle(
      {
        x402Version: 2,
        accepted: { scheme: "batch-settlement", network: NETWORK },
        payload: payload as unknown as Record<string, unknown>,
      } as unknown as PaymentPayload,
      makeRequirements(),
    );
  }

  it("records the transaction on a receipt timeout, and a retry waits on it instead of broadcasting", async () => {
    mockedMulticall.mockResolvedValueOnce(channelRead(0n)).mockResolvedValueOnce(channelRead(1n));
    const signer = buildSigner({
      waitForTransactionReceipt: vi
        .fn()
        .mockRejectedValueOnce(new Error("rpc: timeout"))
        .mockResolvedValue(refundedReceipt(9000n)),
    });

    const first = await settleRefund(signer);
    expect(first.errorReason).toBe(ErrSettlementPending);
    expect(await store.get(refundKey("0"))).toBe(MOCK_TX_HASH);

    // The retry recomputes a different amount: the event amount wins.
    const retry = await settleRefund(signer, refundPayload({ amount: "5000" }));

    expect(retry.success).toBe(true);
    expect(retry.transaction).toBe(MOCK_TX_HASH);
    expect(retry.amount).toBe("9000");
    expect(retry.extra).toEqual({
      channelState: {
        channelId,
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "1",
      },
    });
    expect(signer.writeContract).toHaveBeenCalledTimes(1);
    expect(signer.readContract).toHaveBeenCalledTimes(1);
    expect(mockedMulticall).toHaveBeenCalledTimes(2);
    expect(await store.get(refundKey("0"))).toBeUndefined();
  });

  it.each([
    ["the receipt wait times out", () => new Error("rpc: timeout"), 1n],
    ["the refund nonce has not advanced", undefined, 0n],
  ])("keeps the entry untouched while %s", async (_name, waitError, nonce) => {
    mockedMulticall.mockResolvedValue(channelRead(nonce));
    const signer = buildSigner({
      waitForTransactionReceipt: waitError
        ? vi.fn().mockRejectedValue(waitError())
        : vi.fn().mockResolvedValue(refundedReceipt(9000n)),
    });
    await store.set(refundKey("0"), MOCK_TX_HASH);
    const set = vi.spyOn(store, "set");

    const result = await settleRefund(signer);

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(ErrSettlementPending);
    expect(result.transaction).toBe(MOCK_TX_HASH);
    expect(set).not.toHaveBeenCalled();
    expect(await store.get(refundKey("0"))).toBe(MOCK_TX_HASH);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it.each([
    ["reverts", { status: "reverted", logs: [] }, Errors.ErrTransactionReverted],
    ["has no Refunded event", { status: "success", logs: [] }, Errors.ErrRefundedEventMismatch],
    ["has no receipt logs", { status: "success" }, Errors.ErrReceiptLogsUnavailable],
  ])(
    "is terminal and clears the entry when the recorded refund %s",
    async (_name, receipt, reason) => {
      const signer = buildSigner({ waitForTransactionReceipt: vi.fn().mockResolvedValue(receipt) });
      await store.set(refundKey("0"), MOCK_TX_HASH);

      const result = await settleRefund(signer);

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(reason);
      expect(signer.writeContract).not.toHaveBeenCalled();
      expect(await store.get(refundKey("0"))).toBeUndefined();
    },
  );

  it("fails closed without touching the chain when the store read fails", async () => {
    const signer = buildSigner();
    vi.spyOn(store, "get").mockRejectedValue(new Error("redis down"));

    const result = await settleRefund(signer);

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundTransactionFailed);
    expect(result.errorMessage).toBe("failed to read pending refund store: redis down");
    expect(mockedMulticall).not.toHaveBeenCalled();
    expect(signer.readContract).not.toHaveBeenCalled();
    expect(signer.writeContract).not.toHaveBeenCalled();
    expect(signer.waitForTransactionReceipt).not.toHaveBeenCalled();
  });
});
