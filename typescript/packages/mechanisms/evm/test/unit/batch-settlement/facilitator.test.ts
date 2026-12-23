import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { MockedFunction } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  concat,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  isAddress,
  parseAbiParameters,
} from "viem";
import type { Log } from "viem";

vi.mock("../../../src/multicall", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/multicall")>();
  return { ...actual, multicall: vi.fn() };
});

vi.mock("../../../src/batch-settlement/facilitator/deposit-permit2", async importOriginal => {
  const actual =
    await importOriginal<
      typeof import("../../../src/batch-settlement/facilitator/deposit-permit2")
    >();
  return { ...actual, resolvePermit2DepositBranch: vi.fn(actual.resolvePermit2DepositBranch) };
});

import { multicall } from "../../../src/multicall";
import {
  buildDepositTransaction,
  buildPermit2DepositCollectorData,
  getPermit2DepositCollectorAddress,
  resolvePermit2DepositBranch,
  verifyPermit2DepositAuthorization,
} from "../../../src/batch-settlement/facilitator/deposit-permit2";
import { BatchSettlementEvmScheme } from "../../../src/batch-settlement/facilitator/scheme";
import { computeChannelId as computeChannelIdForNetwork } from "../../../src/batch-settlement/utils";
import {
  BATCH_SETTLEMENT_ADDRESS,
  CHANNEL_STATE_REREAD_DELAYS_MS,
  ERC3009_DEPOSIT_COLLECTOR_ADDRESS,
  PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
} from "../../../src/batch-settlement/constants";
import { batchSettlementABI, channelConfigComponents } from "../../../src/batch-settlement/abi";
import * as Errors from "../../../src/batch-settlement/errors";
import { ErrErc20ApprovalFromMismatch } from "../../../src/exact/facilitator/errors";
import type {
  ChannelConfig,
  AuthorizerSigner,
  BatchSettlementDepositPayload,
  BatchSettlementVoucherPayload,
  BatchSettlementRefundPayload,
  BatchSettlementClaimPayload,
  BatchSettlementSettlePayload,
  BatchSettlementEnrichedRefundPayload,
} from "../../../src/batch-settlement/types";
import type { FacilitatorEvmSigner } from "../../../src/signer";
import type { Erc20ApprovalGasSponsoringSigner } from "../../../src/exact/extensions";
import { ERC20_APPROVAL_GAS_SPONSORING_KEY } from "../../../src/exact/extensions";
import { signVoucher } from "../../../src/batch-settlement/client/voucher";
import type { FacilitatorContext, PaymentPayload, PaymentRequirements } from "@x402/core/types";

const mockedMulticall = multicall as unknown as MockedFunction<typeof multicall>;
const mockedResolvePermit2DepositBranch = resolvePermit2DepositBranch as unknown as MockedFunction<
  typeof resolvePermit2DepositBranch
>;

const PAYER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as `0x${string}`;
const RECEIVER = "0x9876543210987654321098765432109876543210" as `0x${string}`;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`;
const FACILITATOR_ADDRESS = "0xFAC11174700123456789012345678901234aBCDe" as `0x${string}`;
const NETWORK = "eip155:84532";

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

const ZERO_ADDR = "0x0000000000000000000000000000000000000000" as `0x${string}`;
const RECEIVER_AUTHORIZER = "0x1111111111111111111111111111111111111111" as `0x${string}`;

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
    // The strict signature primitive added in the 7702 fix calls readContract
    // with functionName="isValidSignature". Return ERC-1271 magic by default so
    // existing tests' mock placeholder signatures pass through. Tests that need
    // an invalid signature override readContract to return "0xffffffff".
    readContract: vi.fn().mockImplementation(args => {
      if (args.functionName === "isValidSignature") return Promise.resolve("0x1626ba7e");
      if (args.functionName === "receivers") return Promise.resolve([2500n, 0n]);
      return Promise.resolve(undefined);
    }),
    verifyTypedData: vi.fn().mockResolvedValue(true),
    writeContract: vi.fn().mockResolvedValue(("0x" + "ab".repeat(32)) as `0x${string}`),
    sendTransaction: vi.fn(),
    waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success" }),
    // Default: contract bytecode so the strict primitive takes the EIP-1271 path
    // and uses the readContract mock above. Tests that need an EOA path can
    // override getCode to return "0x".
    getCode: vi.fn().mockResolvedValue("0x6080604052"),
    ...overrides,
  };
}

function buildSettledLog(
  overrides: {
    receiver?: `0x${string}`;
    token?: `0x${string}`;
    sender?: `0x${string}`;
    amount?: string;
    address?: `0x${string}`;
  } = {},
): Log {
  const receiver = overrides.receiver ?? RECEIVER;
  const token = overrides.token ?? ASSET;
  const sender = overrides.sender ?? FACILITATOR_ADDRESS;

  return {
    address: overrides.address ?? BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Settled",
      args: { receiver, token, sender },
    }),
    data: encodeAbiParameters([{ type: "uint128" }], [BigInt(overrides.amount ?? "2500")]),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

function buildRefundedLog(
  overrides: {
    channelId?: `0x${string}`;
    sender?: `0x${string}`;
    amount?: string;
    address?: `0x${string}`;
  } = {},
): Log {
  const channelId = overrides.channelId ?? (("0x" + "11".repeat(32)) as `0x${string}`);
  const sender = overrides.sender ?? FACILITATOR_ADDRESS;

  return {
    address: overrides.address ?? BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Refunded",
      args: { channelId, sender },
    }),
    data: encodeAbiParameters([{ type: "uint128" }], [BigInt(overrides.amount ?? "9000")]),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

function buildDepositedLog(overrides: {
  channelId: `0x${string}`;
  newBalance: string;
  amount?: string;
  address?: `0x${string}`;
}): Log {
  return {
    address: overrides.address ?? BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Deposited",
      args: { channelId: overrides.channelId, sender: FACILITATOR_ADDRESS },
    }),
    data: encodeAbiParameters(
      [{ type: "uint128" }, { type: "uint128" }],
      [BigInt(overrides.amount ?? "10000"), BigInt(overrides.newBalance)],
    ),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

const channelClosedABI = [
  {
    type: "event",
    name: "ChannelClosed",
    inputs: [
      { name: "channelId", type: "bytes32", indexed: true },
      { name: "config", type: "tuple", components: channelConfigComponents, indexed: false },
    ],
    anonymous: false,
  },
] as const;

function buildChannelClosedLog(overrides: {
  channelId: `0x${string}`;
  config: ChannelConfig;
  address?: `0x${string}`;
}): Log {
  return {
    address: overrides.address ?? BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: channelClosedABI,
      eventName: "ChannelClosed",
      args: { channelId: overrides.channelId },
    }),
    data: encodeAbiParameters(
      [{ type: "tuple", components: channelConfigComponents }],
      [
        {
          ...overrides.config,
          payer: getAddress(overrides.config.payer),
          payerAuthorizer: getAddress(overrides.config.payerAuthorizer),
          receiver: getAddress(overrides.config.receiver),
          receiverAuthorizer: getAddress(overrides.config.receiverAuthorizer),
          token: getAddress(overrides.config.token),
        },
      ],
    ),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

function buildClaimedLog(overrides: {
  channelId: `0x${string}`;
  newTotalClaimed: string;
  claimAmount?: string;
}): Log {
  return {
    address: BATCH_SETTLEMENT_ADDRESS,
    topics: encodeEventTopics({
      abi: batchSettlementABI,
      eventName: "Claimed",
      args: { channelId: overrides.channelId, sender: FACILITATOR_ADDRESS },
    }),
    data: encodeAbiParameters(
      [{ type: "uint128" }, { type: "uint128" }],
      [BigInt(overrides.claimAmount ?? "1"), BigInt(overrides.newTotalClaimed)],
    ),
    blockHash: null,
    blockNumber: null,
    logIndex: null,
    transactionHash: null,
    transactionIndex: null,
    removed: false,
  } as Log;
}

function successReceipt(logs: Log[] | undefined) {
  return vi.fn().mockResolvedValue({ status: "success", logs });
}

function buildSuccessfulRefundSigner(
  channelId: `0x${string}`,
  amount: string,
): FacilitatorEvmSigner {
  return buildSigner({
    waitForTransactionReceipt: vi.fn().mockResolvedValue({
      status: "success",
      logs: [buildRefundedLog({ channelId, amount })],
    }),
  });
}

function envelopeVoucher(payload: BatchSettlementVoucherPayload): PaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: "batch-settlement", network: NETWORK },
    payload: payload as unknown as Record<string, unknown>,
  } as unknown as PaymentPayload;
}

function envelopeRefund(payload: BatchSettlementRefundPayload): PaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: "batch-settlement", network: NETWORK },
    payload: payload as unknown as Record<string, unknown>,
  } as unknown as PaymentPayload;
}

function envelopeDeposit(payload: BatchSettlementDepositPayload): PaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: "batch-settlement", network: NETWORK },
    payload: payload as unknown as Record<string, unknown>,
  } as unknown as PaymentPayload;
}

function envelopeSettle(payload: Record<string, unknown>): PaymentPayload {
  return {
    x402Version: 2,
    accepted: { scheme: "batch-settlement", network: NETWORK },
    payload,
  } as unknown as PaymentPayload;
}

beforeEach(() => {
  mockedMulticall.mockReset();
  mockedResolvePermit2DepositBranch.mockClear();
});

describe("BatchSettlementEvmScheme (Facilitator) — construction & metadata", () => {
  const authorizer = buildAuthorizerSigner();

  it("exposes scheme id and CAIP family", () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    expect(scheme.scheme).toBe("batch-settlement");
    expect(scheme.caipFamily).toBe("eip155:*");
  });

  it("getExtra returns the receiver-authorizer address and delegatedRefund: false from authorizerSigner", () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    expect(scheme.getExtra(NETWORK)).toEqual({
      receiverAuthorizer: authorizer.address,
      delegatedRefund: false,
    });
  });

  it("getExtra returns undefined when no authorizerSigner is configured", () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner());
    expect(scheme.getExtra(NETWORK)).toBeUndefined();
  });

  it("getSigners returns the facilitator addresses", () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    expect(scheme.getSigners(NETWORK)).toEqual([FACILITATOR_ADDRESS]);
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — verify routing", () => {
  const authorizer = buildAuthorizerSigner();

  it("rejects with InvalidScheme when accepted.scheme mismatches", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const config = buildChannelConfig();
    const result = await scheme.verify(
      {
        x402Version: 2,
        accepted: { scheme: "exact", network: NETWORK },
        payload: { type: "voucher", channelConfig: config } as Record<string, unknown>,
      } as unknown as PaymentPayload,
      makeRequirements(),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrInvalidScheme);
  });

  it("rejects with NetworkMismatch when accepted.network mismatches requirements", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const voucher: BatchSettlementVoucherPayload = {
      type: "voucher",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "1000",
        signature: "0xdead",
      },
    };
    const result = await scheme.verify(
      {
        x402Version: 2,
        accepted: { scheme: "batch-settlement", network: "eip155:1" },
        payload: voucher as unknown as Record<string, unknown>,
      } as unknown as PaymentPayload,
      makeRequirements(),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrNetworkMismatch);
  });

  it("rejects with InvalidPayloadType for an unknown payload shape", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const result = await scheme.verify(
      {
        x402Version: 2,
        accepted: { scheme: "batch-settlement", network: NETWORK },
        payload: { foo: "bar" } as Record<string, unknown>,
      } as unknown as PaymentPayload,
      makeRequirements(),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrInvalidPayloadType);
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — verifyVoucher", () => {
  const authorizer = buildAuthorizerSigner();

  function makeVoucherPayload(
    overrides: {
      config?: ChannelConfig;
      voucher?: Partial<BatchSettlementVoucherPayload["voucher"]>;
    } = {},
  ): { payload: PaymentPayload; channelId: `0x${string}`; config: ChannelConfig } {
    const config = overrides.config ?? buildChannelConfig();
    const channelId = computeChannelId(config);
    const voucher: BatchSettlementVoucherPayload = {
      type: "voucher",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: overrides.voucher?.maxClaimableAmount ?? "1000",
        signature: overrides.voucher?.signature ?? ("0xdead" as `0x${string}`),
      },
    };
    return { payload: envelopeVoucher(voucher), channelId, config };
  }

  it("returns isValid=true with channel state in extra on happy path", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload, channelId } = makeVoucherPayload();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(true);
    expect(result.payer).toBe(PAYER);
    expect(result.extra?.channelId).toBe(channelId);
    expect(result.extra?.balance).toBe("10000");
    expect(result.extra?.totalClaimed).toBe("0");
  });

  it("rejects a voucher with WithdrawalPending and the channel snapshot while a withdrawal is pending", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue(channelRead(10000n, 0n, 1_700_000_000n));
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload, channelId } = makeVoucherPayload();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrWithdrawalPending,
      payer: PAYER,
      extra: { channelId, balance: "10000", withdrawRequestedAt: 1_700_000_000 },
    });
  });

  it("still verifies a refund while a withdrawal is pending", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue(channelRead(10000n, 1000n, 1_700_000_000n));
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = envelopeRefund({
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xdead" },
    });

    const result = await scheme.verify(payload, makeRequirements({ amount: "0" }));
    expect(result.isValid).toBe(true);
    expect(result.extra?.withdrawRequestedAt).toBe(1_700_000_000);
  });

  it("returns InvalidVoucherSignature when isValidSignature returns failure", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return "0xffffffff";
        if (args.functionName === "receivers") return [2500n, 0n];
        return undefined;
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({
      payerAuthorizer: "0x0000000000000000000000000000000000000000",
    });
    const channelId = computeChannelId(config);
    const payload = envelopeVoucher({
      type: "voucher",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "1000",
        signature: "0xdead",
      },
    });

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrInvalidVoucherSignature);
  });

  it("uses ECDSA path (not ERC-1271) when payerAuthorizer is non-zero", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const account = privateKeyToAccount(
      "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    );
    const config = buildChannelConfig({ payerAuthorizer: account.address });
    const channelId = computeChannelId(config);
    const sig = await account.signTypedData({
      domain: {
        name: "x402 Batch Settlement",
        version: "1",
        chainId: 84532,
        verifyingContract: getAddress(BATCH_SETTLEMENT_ADDRESS),
      },
      types: {
        Voucher: [
          { name: "channelId", type: "bytes32" },
          { name: "maxClaimableAmount", type: "uint128" },
        ],
      },
      primaryType: "Voucher",
      message: { channelId, maxClaimableAmount: 1000n },
    });

    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);

    const payload = envelopeVoucher({
      type: "voucher",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "1000",
        signature: sig,
      },
    });

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(true);
    expect(signer.verifyTypedData).not.toHaveBeenCalled();
  });

  it("propagates ErrRpcReadFailed when multicall reads fail", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "failure", error: new Error("revert") },
      { status: "failure", error: new Error("revert") },
      { status: "failure", error: new Error("revert") },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload();

    await expect(scheme.verify(payload, makeRequirements())).rejects.toThrow(
      Errors.ErrRpcReadFailed,
    );
  });

  async function withFakeTimers<T>(run: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      const pending = run();
      await vi.runAllTimersAsync();
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  function channelRead(balance: bigint, totalClaimed = 0n, withdrawRequestedAt = 0n) {
    return [
      { status: "success" as const, result: [balance, totalClaimed] },
      { status: "success" as const, result: [0n, withdrawRequestedAt] },
      { status: "success" as const, result: 0n },
    ];
  }

  it("returns ChannelNotFound when balance stays zero through the re-read window", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue(channelRead(0n));
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload();

    const result = await withFakeTimers(() => scheme.verify(payload, makeRequirements()));
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrChannelNotFound);
    expect(mockedMulticall).toHaveBeenCalledTimes(CHANNEL_STATE_REREAD_DELAYS_MS.length + 1);
  });

  it("returns CumulativeExceedsBalance when maxClaimable stays above balance through the re-read window", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue(channelRead(500n));
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1000" } });

    const result = await withFakeTimers(() => scheme.verify(payload, makeRequirements()));
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeExceedsBalance);
    expect(mockedMulticall).toHaveBeenCalledTimes(CHANNEL_STATE_REREAD_DELAYS_MS.length + 1);
  });

  it("re-reads a stale balance until it covers maxClaimable", async () => {
    const signer = buildSigner();
    mockedMulticall
      .mockResolvedValueOnce(channelRead(500n))
      .mockResolvedValueOnce(channelRead(500n))
      .mockResolvedValue(channelRead(10000n));
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1000" } });

    const result = await withFakeTimers(() => scheme.verify(payload, makeRequirements()));
    expect(result.isValid).toBe(true);
    expect(result.extra?.balance).toBe("10000");
    expect(mockedMulticall).toHaveBeenCalledTimes(3);
  });

  it("reads once when the first balance already covers maxClaimable", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue(channelRead(1000n));
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1000" } });

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(true);
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
  });

  it("returns CumulativeAmountBelowClaimed when maxClaimable <= totalClaimed", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 1000n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1000" } });

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
  });

  it("returns CumulativeAmountBelowClaimed when maxClaimable advances totalClaimed by less than the price", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 500n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1000" } });

    const result = await scheme.verify(payload, makeRequirements({ amount: "1000" }));
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
  });

  it("accepts a voucher that advances totalClaimed by exactly the price", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 500n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1500" } });

    const result = await scheme.verify(payload, makeRequirements({ amount: "1000" }));
    expect(result.isValid).toBe(true);
  });

  it("rejects a zero-price voucher whose maxClaimable equals totalClaimed", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 500n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "500" } });

    const result = await scheme.verify(payload, makeRequirements({ amount: "0" }));
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
  });

  it.each(["", "abc", "-1", "+5", " 5", "1.5", "0x10", "1_0"])(
    "returns ErrInvalidVoucherPayload for malformed requirements.amount %j",
    async amount => {
      const signer = buildSigner();
      mockedMulticall.mockResolvedValue([
        { status: "success", result: [10000n, 500n] },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
      const scheme = new BatchSettlementEvmScheme(signer, authorizer);
      const { payload } = makeVoucherPayload({ voucher: { maxClaimableAmount: "1500" } });

      const result = await scheme.verify(payload, makeRequirements({ amount }));
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidVoucherPayload);
    },
  );

  it("accepts a refund payload whose maxClaimable equals totalClaimed", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 1000n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const refundVoucher: BatchSettlementRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "1000",
        signature: "0xdead",
      },
    };

    const result = await scheme.verify(envelopeRefund(refundVoucher), makeRequirements());
    expect(result.isValid).toBe(true);
  });

  it("still rejects a refund payload whose maxClaimable is below totalClaimed", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 1000n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const refundVoucher: BatchSettlementRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "500",
        signature: "0xdead",
      },
    };

    const result = await scheme.verify(envelopeRefund(refundVoucher), makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
  });

  it("returns ChannelIdMismatch when payload channelId does not match config", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig();
    const payload = envelopeVoucher({
      type: "voucher",
      channelConfig: config,
      voucher: {
        channelId:
          "0x0000000000000000000000000000000000000000000000000000000000000099" as `0x${string}`,
        maxClaimableAmount: "1000",
        signature: "0xdead",
      },
    });

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrChannelIdMismatch);
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — verifyDeposit", () => {
  const authorizer = buildAuthorizerSigner();

  function buildDeposit(
    overrides: Partial<BatchSettlementDepositPayload["deposit"]> = {},
    maxClaimableAmount = "1000",
  ): {
    payload: PaymentPayload;
    channelId: `0x${string}`;
  } {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const dp: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount,
        signature: "0xcafebabe",
      },
      deposit: {
        amount: "10000",
        authorization: {
          erc3009Authorization: {
            validAfter: String(now - 600),
            validBefore: String(now + 3600),
            salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
            signature: "0xfeedface",
          },
        },
        ...overrides,
      },
    };
    return { payload: envelopeDeposit(dp), channelId };
  }

  it("returns isValid=true on the happy path", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload, channelId } = buildDeposit();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(true);
    expect(result.payer).toBe(PAYER);
    expect(result.extra?.channelId).toBe(channelId);
  });

  it("rejects a deposit with WithdrawalPending and the channel snapshot while a withdrawal is pending", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [500n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [500n, 1_700_000_000n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload, channelId } = buildDeposit();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrWithdrawalPending,
      extra: { channelId, balance: "500", withdrawRequestedAt: 1_700_000_000 },
    });
  });

  it("returns CumulativeAmountBelowClaimed when the voucher advances totalClaimed by less than the price", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [1000n, 500n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit({}, "1000");

    const result = await scheme.verify(payload, makeRequirements({ amount: "1000" }));
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
  });

  it("rejects a zero-price deposit whose voucher equals totalClaimed", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [1000n, 500n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit({}, "500");

    const result = await scheme.verify(payload, makeRequirements({ amount: "0" }));
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
  });

  it.each(["", "abc", "-1", "+5", " 5", "1.5", "0x10", "1_0"])(
    "returns ErrInvalidDepositPayload for malformed requirements.amount %j",
    async amount => {
      const signer = buildSigner();
      mockedMulticall.mockResolvedValue([
        { status: "success", result: [1000n, 500n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
      const scheme = new BatchSettlementEvmScheme(signer, authorizer);
      const { payload } = buildDeposit({}, "1500");

      const result = await scheme.verify(payload, makeRequirements({ amount }));
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrInvalidDepositPayload);
    },
  );

  it("returns InsufficientBalance when payer balance < deposit amount", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrInsufficientBalance);
  });

  it("returns InvalidReceiveAuthorizationSignature when isValidSignature returns failure", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") return "0xffffffff";
        if (args.functionName === "receivers") return [2500n, 0n];
        return undefined;
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrInvalidReceiveAuthorizationSignature);
  });

  it("returns RpcReadFailed, not an invalid signature, when the isValidSignature read fails", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(async (args: { functionName: string }) => {
        if (args.functionName === "isValidSignature") {
          throw new Error("HTTP request failed. Status: 503");
        }
        if (args.functionName === "receivers") return [2500n, 0n];
        return undefined;
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit();

    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrRpcReadFailed);
    expect(result.invalidMessage).toContain("Status: 503");
  });

  it("returns ErrErc3009AuthorizationRequired when authorization is absent", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const dp: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {} as BatchSettlementDepositPayload["deposit"]["authorization"],
      },
    };
    const result = await scheme.verify(envelopeDeposit(dp), makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrErc3009AuthorizationRequired);
  });

  it("returns ErrMissingEip712Domain when extra lacks name/version", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit();
    const reqs = makeRequirements({
      extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, assetTransferMethod: "eip3009" },
    });
    const result = await scheme.verify(payload, reqs);
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrMissingEip712Domain);
  });

  it("returns ErrInvalidPayloadType when assetTransferMethod is not eip3009", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit();
    const reqs = makeRequirements({
      extra: {
        name: "USDC",
        version: "2",
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        assetTransferMethod: "permit2",
      },
    });
    const result = await scheme.verify(payload, reqs);
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrInvalidPayloadType);
  });

  it("returns ErrValidBeforeExpired when validBefore is in the past", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildDeposit({
      authorization: {
        erc3009Authorization: {
          validAfter: "0",
          validBefore: "1",
          salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
          signature: "0xfeedface",
        },
      },
    });
    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrValidBeforeExpired);
  });

  function buildPermit2Deposit(
    overrides: Partial<
      NonNullable<BatchSettlementDepositPayload["deposit"]["authorization"]["permit2Authorization"]>
    > = {},
  ): { payload: PaymentPayload; channelId: `0x${string}` } {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const authorization = {
      from: PAYER,
      permitted: { token: ASSET, amount: "10000" },
      spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
      nonce: "123",
      deadline: String(now + 3600),
      witness: { channelId },
      signature: "0xfeedface" as `0x${string}`,
      ...overrides,
    };
    const dp: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: { permit2Authorization: authorization },
      },
    };
    return { payload: envelopeDeposit(dp), channelId };
  }

  it("accepts a Permit2 deposit and simulates with the Permit2 collector", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "isValidSignature") return "0x1626ba7e";
      if (functionName === "allowance") return 1_000_000n;
      return undefined;
    });
    const signer = buildSigner({ readContract });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit();

    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );

    expect(result.isValid).toBe(true);
    expect(readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "deposit",
        args: expect.arrayContaining([getAddress(PERMIT2_DEPOSIT_COLLECTOR_ADDRESS)]),
      }),
    );
  });

  it("rejects Permit2 deposits with a wrong spender", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit({
      spender: "0x0000000000000000000000000000000000000001",
    });

    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2InvalidSpender);
  });

  it("rejects Permit2 deposits whose amount differs from deposit.amount", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit({
      permitted: { token: ASSET, amount: "9999" },
    });

    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2AmountMismatch);
  });

  it("rejects Permit2 deposits without Permit2 allowance or sponsoring data", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "isValidSignature") return "0x1626ba7e";
      if (functionName === "allowance") return 1n;
      return undefined;
    });
    const signer = buildSigner({ readContract });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit();

    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2AllowanceRequired);
  });

  it("rejects Permit2 deposits whose from does not match the channel payer", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const { payload } = buildPermit2Deposit({
      from: "0x0000000000000000000000000000000000000001",
    });
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2InvalidSignature);
  });

  it("rejects Permit2 deposits whose token does not match requirements.asset", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const { payload } = buildPermit2Deposit({
      permitted: { token: "0x0000000000000000000000000000000000000001", amount: "10000" },
    });
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrTokenMismatch);
  });

  it("rejects Permit2 deposits whose witness channelId does not match the voucher", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const { payload } = buildPermit2Deposit({
      witness: { channelId: ("0x" + "11".repeat(32)) as `0x${string}` },
    });
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrChannelIdMismatch);
  });

  it("rejects Permit2 deposits whose deadline is already expired", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const { payload } = buildPermit2Deposit({ deadline: "1" });
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2DeadlineExpired);
  });

  it("rejects a Permit2 deposit when the typed-data signature is invalid", async () => {
    const signer = buildSigner({
      getCode: vi.fn().mockResolvedValue("0x6080604052"),
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "isValidSignature") return Promise.resolve("0xffffffff");
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit();
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2InvalidSignature);
  });

  it("returns RpcReadFailed for a Permit2 deposit when the isValidSignature read fails", async () => {
    const signer = buildSigner({
      getCode: vi.fn().mockResolvedValue("0x6080604052"),
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "isValidSignature") {
          return Promise.reject(new Error("HTTP request failed. Status: 503"));
        }
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit();
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrRpcReadFailed);
    expect(result.invalidMessage).toContain("Status: 503");
  });

  it("maps an allowance RPC failure to permit2_allowance_required", async () => {
    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "isValidSignature") return "0x1626ba7e";
      if (functionName === "allowance") throw new Error("rpc down");
      return undefined;
    });
    const signer = buildSigner({ readContract });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = buildPermit2Deposit();
    const result = await scheme.verify(
      payload,
      makeRequirements({
        extra: {
          assetTransferMethod: "permit2",
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
        },
      }),
    );
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrPermit2AllowanceRequired);
  });
});

describe("deposit-permit2 helpers", () => {
  it("throws when collector data is requested without a Permit2 authorization", () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: { amount: "10000", authorization: {} },
    };
    expect(() => buildPermit2DepositCollectorData(payload)).toThrow(
      Errors.ErrPermit2AuthorizationRequired,
    );
  });

  it("builds a deposit transaction targeting the batch contract and Permit2 collector", () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {
          permit2Authorization: {
            from: PAYER,
            permitted: { token: ASSET, amount: "10000" },
            spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface",
          },
        },
      },
    };
    const tx = buildDepositTransaction(payload, "0xabcd", "0xef");
    expect(tx.to).toBe(getAddress(BATCH_SETTLEMENT_ADDRESS));
    expect(tx.data.endsWith("ef")).toBe(true);
    expect(tx.gas).toBe(300_000n);
    expect(getPermit2DepositCollectorAddress()).toBe(getAddress(PERMIT2_DEPOSIT_COLLECTOR_ADDRESS));
  });

  it("rejects an EIP-2612 branch whose approved amount does not match the deposit", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {
          permit2Authorization: {
            from: PAYER,
            permitted: { token: ASSET, amount: "10000" },
            spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface",
          },
        },
      },
    };
    const payment = envelopeDeposit(payload);
    payment.extensions = {
      eip2612GasSponsoring: {
        info: {
          from: PAYER,
          asset: ASSET,
          spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
          amount: "1",
          nonce: "1",
          deadline: String(now + 3600),
          signature: `0x${"aa".repeat(65)}`,
          version: "1",
        },
      },
    };
    const result = await resolvePermit2DepositBranch(
      buildSigner(),
      payment,
      payload,
      makeRequirements(),
    );
    expect(result).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrEip2612AmountMismatch,
      payer: PAYER,
    });
  });

  it("rejects an EIP-2612 branch whose owner does not match the payer", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {
          permit2Authorization: {
            from: PAYER,
            permitted: { token: ASSET, amount: "10000" },
            spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface",
          },
        },
      },
    };
    const payment = envelopeDeposit(payload);
    payment.extensions = {
      eip2612GasSponsoring: {
        info: {
          from: "0x0000000000000000000000000000000000000001",
          asset: ASSET,
          spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
          amount: "10000",
          nonce: "1",
          deadline: String(now + 3600),
          signature: `0x${"aa".repeat(65)}`,
          version: "1",
        },
      },
    };
    const result = await resolvePermit2DepositBranch(
      buildSigner(),
      payment,
      payload,
      makeRequirements(),
    );
    expect(result).toMatchObject({ isValid: false, payer: PAYER });
  });

  it("verifyPermit2DepositAuthorization fails closed when the authorization is missing", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: { amount: "10000", authorization: {} },
    };
    const result = await verifyPermit2DepositAuthorization(
      buildSigner(),
      envelopeDeposit(payload),
      payload,
      makeRequirements(),
      84532,
    );
    expect(result).toEqual({
      isValid: false,
      invalidReason: Errors.ErrPermit2AuthorizationRequired,
      payer: PAYER,
    });
  });

  it("rejects an ERC-20 approval branch when the extension signer is not registered", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {
          permit2Authorization: {
            from: PAYER,
            permitted: { token: ASSET, amount: "10000" },
            spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface",
          },
        },
      },
    };
    const payment = envelopeDeposit(payload);
    payment.extensions = {
      erc20ApprovalGasSponsoring: {
        info: {
          from: PAYER,
          asset: ASSET,
          spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
          amount: "10000",
          signedTransaction: "0x01",
          version: "1",
        },
        schema: {},
      },
    };
    const result = await resolvePermit2DepositBranch(
      buildSigner(),
      payment,
      payload,
      makeRequirements(),
    );
    expect(result).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrErc20ApprovalUnavailable,
      payer: PAYER,
    });
  });

  it("rejects an ERC-20 approval branch when the registered signer payload does not match the payer", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const now = Math.floor(Date.now() / 1000);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "1000", signature: "0xcafebabe" },
      deposit: {
        amount: "10000",
        authorization: {
          permit2Authorization: {
            from: PAYER,
            permitted: { token: ASSET, amount: "10000" },
            spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface",
          },
        },
      },
    };
    const payment = envelopeDeposit(payload);
    payment.extensions = {
      erc20ApprovalGasSponsoring: {
        info: {
          from: "0x0000000000000000000000000000000000000001",
          asset: ASSET,
          spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
          amount: "10000",
          signedTransaction: "0x01",
          version: "1",
        },
        schema: {},
      },
    };
    const context = {
      getExtension: vi.fn().mockImplementation((key: string) => {
        if (key === ERC20_APPROVAL_GAS_SPONSORING_KEY) {
          return {
            signer: {
              sendTransactions: vi.fn(),
              waitForTransactionReceipt: vi.fn(),
            },
          };
        }
        return undefined;
      }),
    } as unknown as FacilitatorContext;
    const result = await resolvePermit2DepositBranch(
      buildSigner(),
      payment,
      payload,
      makeRequirements(),
      context,
    );
    expect(result).toMatchObject({
      isValid: false,
      invalidReason: ErrErc20ApprovalFromMismatch,
      payer: PAYER,
    });
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — settle routing", () => {
  const authorizer = buildAuthorizerSigner();

  it("returns InvalidPayloadType for an unknown settle payload", async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const result = await scheme.settle(envelopeSettle({ unknown: true }), makeRequirements());
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrInvalidPayloadType);
  });

  function buildEip3009Deposit(): { channelId: `0x${string}`; dp: BatchSettlementDepositPayload } {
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
          erc3009Authorization: {
            validAfter: String(now - 600),
            validBefore: String(now + 3600),
            salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
            signature: "0xfeedface",
          },
        },
      },
    };
    return { channelId, dp };
  }

  it("dispatches deposit settle payloads via settleDeposit", async () => {
    const { channelId, dp } = buildEip3009Deposit();
    const signer = buildSigner({
      waitForTransactionReceipt: successReceipt([
        buildDepositedLog({ channelId, newBalance: "10000" }),
      ]),
    });
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());
    expect(result.success).toBe(true);
    expect(result.amount).toBe("10000");
    expect(result.extra).toMatchObject({
      channelState: {
        channelId,
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "0",
      },
    });
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: getAddress(BATCH_SETTLEMENT_ADDRESS),
        functionName: "deposit",
      }),
    );
  });

  it("fails a deposit settle with WithdrawalPending and extra.channelState before broadcasting", async () => {
    const { channelId, dp } = buildEip3009Deposit();
    const signer = buildSigner();
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [500n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [500n, 1_700_000_000n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());
    expect(result).toMatchObject({
      success: false,
      errorReason: Errors.ErrWithdrawalPending,
      extra: { channelState: { channelId, withdrawRequestedAt: 1_700_000_000 } },
    });
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("takes the balance from Deposited and the other fields from the verify snapshot, with no read after the receipt", async () => {
    const { channelId, dp } = buildEip3009Deposit();
    const depositedNewBalance = "12345";
    const signer = buildSigner({
      waitForTransactionReceipt: successReceipt([
        buildDepositedLog({ channelId, newBalance: depositedNewBalance }),
      ]),
    });
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [500n, 200n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 3n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements({ amount: "100" }));

    expect(result.success).toBe(true);
    expect(result.extra).toEqual({
      channelState: {
        channelId,
        balance: depositedNewBalance,
        totalClaimed: "200",
        withdrawRequestedAt: 0,
        refundNonce: "3",
      },
    });
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
  });

  it("uses the last Deposited.newBalance when several events share the channel and amount", async () => {
    const { channelId, dp } = buildEip3009Deposit();
    const signer = buildSigner({
      waitForTransactionReceipt: successReceipt([
        buildDepositedLog({ channelId, newBalance: "10000", amount: "10000" }),
        buildDepositedLog({ channelId, newBalance: "99999", amount: "1" }),
        buildDepositedLog({ channelId, newBalance: "25000", amount: "10000" }),
      ]),
    });
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [500n, 200n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 3n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements({ amount: "100" }));

    expect(result.success).toBe(true);
    expect(result.extra).toMatchObject({
      channelState: { balance: "25000" },
    });
  });

  it.each([
    ["empty logs", () => [] as Log[]],
    [
      "a Deposited log from another contract",
      (channelId: `0x${string}`) => [
        buildDepositedLog({ channelId, newBalance: "10000", address: RECEIVER }),
      ],
    ],
    [
      "a Deposited log for another channel",
      () => [buildDepositedLog({ channelId: `0x${"77".repeat(32)}`, newBalance: "10000" })],
    ],
    [
      "a Deposited log for another amount",
      (channelId: `0x${string}`) => [
        buildDepositedLog({ channelId, newBalance: "10001", amount: "10001" }),
      ],
    ],
  ])("fails terminally when the deposit receipt has %s", async (_, logs) => {
    const { channelId, dp } = buildEip3009Deposit();
    const signer = buildSigner({ waitForTransactionReceipt: successReceipt(logs(channelId)) });
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrDepositTransactionFailed);
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
  });

  it("returns ErrTransactionReverted when the deposit receipt reverts", async () => {
    const { dp } = buildEip3009Deposit();
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "reverted" }),
    });
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrTransactionReverted);
  });

  it("fails with ErrReceiptLogsUnavailable when the signer drops the deposit receipt logs", async () => {
    const { dp } = buildEip3009Deposit();
    const signer = buildSigner({ waitForTransactionReceipt: successReceipt(undefined) });
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrReceiptLogsUnavailable);
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
  });

  it("maps a deposit broadcast failure after verify succeeds", async () => {
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const signer = buildSigner({
      writeContract: vi.fn().mockRejectedValue(new Error("replacement underpriced")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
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
          erc3009Authorization: {
            validAfter: String(now - 600),
            validBefore: String(now + 3600),
            salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
            signature: "0xfeedface",
          },
        },
      },
    };

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrDepositTransactionFailed);
    expect(result.errorMessage).toContain("replacement underpriced");
  });

  it("returns settlement_pending when the deposit receipt wait fails", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("rpc: timeout")),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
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
          erc3009Authorization: {
            validAfter: String(now - 600),
            validBefore: String(now + 3600),
            salt: "0x0000000000000000000000000000000000000000000000000000000000000003",
            signature: "0xfeedface",
          },
        },
      },
    };

    const result = await scheme.settle(envelopeDeposit(dp), makeRequirements());
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("settlement_pending");
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
  });

  function buildErc20ApprovalPermit2Deposit(): {
    config: ChannelConfig;
    channelId: `0x${string}`;
    dp: BatchSettlementDepositPayload;
    reqs: PaymentRequirements;
  } {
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
            spender: PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
            nonce: "123",
            deadline: String(now + 3600),
            witness: { channelId },
            signature: "0xfeedface",
          },
        },
      },
    };
    const reqs = makeRequirements({
      extra: {
        assetTransferMethod: "permit2",
        name: "USDC",
        version: "2",
        receiverAuthorizer: RECEIVER_AUTHORIZER,
      },
    });
    return { config, channelId, dp, reqs };
  }

  /**
   * Mocks `resolvePermit2DepositBranch` (consumed twice per settle call — once via
   * `verifyDeposit`, once via `settleDeposit`'s own execution resolution) to force the
   * erc20Approval branch without needing a full ERC-20-approval-extension payload.
   */
  function mockErc20ApprovalBranch(
    sendTransactions: () => Promise<`0x${string}`[]>,
    receiptLogs?: Log[],
  ): void {
    const branch = {
      kind: "erc20Approval" as const,
      collectorData: "0x" as `0x${string}`,
      signedTransaction: "0xsigned" as `0x${string}`,
      extensionSigner: {
        ...buildSigner({ waitForTransactionReceipt: successReceipt(receiptLogs) }),
        sendTransactions: vi.fn(sendTransactions),
      } as Erc20ApprovalGasSponsoringSigner,
    };
    mockedResolvePermit2DepositBranch.mockResolvedValueOnce(branch);
    mockedResolvePermit2DepositBranch.mockResolvedValueOnce(branch);
  }

  it("accepts a single extension-signer hash for an erc20-approval deposit bundle whose receipt carries Deposited", async () => {
    const signer = buildSigner();
    const bundleTxHash = ("0x" + "ab".repeat(32)) as `0x${string}`;
    const { channelId, dp, reqs } = buildErc20ApprovalPermit2Deposit();
    mockErc20ApprovalBranch(
      async () => [bundleTxHash],
      [buildDepositedLog({ channelId, newBalance: "10000" })],
    );
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, buildAuthorizerSigner());

    const result = await scheme.settle(envelopeDeposit(dp), reqs);

    expect(result.success).toBe(true);
    expect(result.transaction).toBe(bundleTxHash);
    expect(result.extra).toMatchObject({ channelState: { balance: "10000" } });
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
  });

  it("fails settle when deposit execution cannot be resolved after verify succeeded", async () => {
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    mockedResolvePermit2DepositBranch
      .mockResolvedValueOnce({ kind: "standard", collectorData: "0x" })
      .mockResolvedValueOnce({
        isValid: false,
        invalidReason: Errors.ErrPermit2AllowanceRequired,
        payer: PAYER,
      });
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const { dp, reqs } = buildErc20ApprovalPermit2Deposit();
    const result = await scheme.settle(envelopeDeposit(dp), reqs);
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrPermit2AllowanceRequired);
  });

  it("fails a deposit when the extension signer returns an unexpected hash count", async () => {
    const signer = buildSigner();
    mockErc20ApprovalBranch(async () => [
      ("0x" + "11".repeat(32)) as `0x${string}`,
      ("0x" + "22".repeat(32)) as `0x${string}`,
      ("0x" + "33".repeat(32)) as `0x${string}`,
    ]);
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, buildAuthorizerSigner());
    const { dp, reqs } = buildErc20ApprovalPermit2Deposit();

    const result = await scheme.settle(envelopeDeposit(dp), reqs);
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrDepositTransactionFailed);
    expect(result.errorMessage).toMatch(/expected 1 \(atomic bundle\) or 2/);
  });

  it("fails a single-hash erc20-approval deposit bundle whose receipt has no Deposited event", async () => {
    const signer = buildSigner();
    const bundleTxHash = ("0x" + "ab".repeat(32)) as `0x${string}`;
    mockErc20ApprovalBranch(async () => [bundleTxHash], []);
    mockedMulticall.mockResolvedValueOnce([
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 1_000_000n },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, buildAuthorizerSigner());
    const { dp, reqs } = buildErc20ApprovalPermit2Deposit();

    const result = await scheme.settle(envelopeDeposit(dp), reqs);

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrDepositTransactionFailed);
    expect(result.transaction).toBe(bundleTxHash);
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
  });

  it('rejects voucher-less type:"deposit" envelopes as unknown payload type', async () => {
    const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer);
    const config = buildChannelConfig();
    const now = Math.floor(Date.now() / 1000);

    const voucherLessDeposit = {
      type: "deposit",
      channelConfig: config,
      deposit: {
        amount: "10000",
        authorization: {
          erc3009Authorization: {
            validAfter: String(now - 600),
            validBefore: String(now + 3600),
            salt: "0x0000000000000000000000000000000000000000000000000000000000000002",
            signature: "0xfeedface",
          },
        },
      },
    };

    const result = await scheme.settle(
      envelopeSettle(voucherLessDeposit as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrInvalidPayloadType);
  });

  it("dispatches settle payloads via executeSettle", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [buildSettledLog({ amount: "4321" })],
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(result.amount).toBe("4321");
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "settle",
      }),
    );
  });

  it("submits settle with an explicit gas limit (not an auto-estimate)", async () => {
    // `settle` is bimodal on-chain — a no-op early-return when nothing is
    // claimed, an ERC-20 transfer otherwise. An auto-estimate that races a
    // node lagging the just-mined `claim` budgets the no-op path and reverts
    // out of gas. executeSettle must pass an explicit `gas`.
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [buildSettledLog({ amount: "4321" })],
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    const settleCall = (signer.writeContract as ReturnType<typeof vi.fn>).mock.calls.find(
      ([arg]) => arg?.functionName === "settle",
    );
    expect(settleCall).toBeDefined();
    expect(typeof settleCall?.[0].gas).toBe("bigint");
    expect(settleCall?.[0].gas).toBeGreaterThan(0n);
  });

  it("returns zero amount for no-op settle receipts without a Settled event", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [] }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(result.amount).toBe("0");
  });

  it("returns ErrNothingToSettle without submitting when receiver has no pending settlement", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "receivers") return Promise.resolve([2500n, 2500n]);
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };

    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrNothingToSettle);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("returns empty amount when settle receipt logs are unavailable", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(result.amount).toBe("");
  });

  it("returns settlement_pending when the settle receipt wait fails", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("rpc: timeout")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("settlement_pending");
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
  });

  it("fails terminally (not settlement_pending) when the settle broadcast returns an invalid hash", async () => {
    const signer = buildSigner({
      writeContract: vi.fn().mockResolvedValue("not-a-hash" as `0x${string}`),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrSettleTransactionFailed);
    expect(result.transaction).toBe("");
  });

  it("returns settlement_pending when the settle receipt wait throws a programmer error", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi
        .fn()
        .mockRejectedValue(new TypeError("Cannot read properties of undefined (reading 'status')")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("settlement_pending");
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
  });

  it("dispatches claim payloads via executeClaimWithSignature", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(result.amount).toBeUndefined();
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "claimWithSignature" }),
    );
  });

  it("returns settlement_pending when the claim receipt wait fails", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("rpc: timeout")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("settlement_pending");
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
  });

  it("returns ErrClaimSimulationFailed when claimWithSignature simulation reverts", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "isValidSignature") return Promise.resolve("0x1626ba7e");
        if (args.functionName === "claimWithSignature") {
          return Promise.reject(new Error("execution reverted: InvalidClaim"));
        }
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrClaimSimulationFailed);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("returns onchain channelState when a single-claim batch fails simulation", async () => {
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [110000n, 110000n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 2n },
    ]);
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "claimWithSignature") {
          return Promise.reject(new Error("execution reverted: ClaimExceedsBalance()"));
        }
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "160000" },
          signature: "0xcafe",
          totalClaimed: "160000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.errorReason).toBe(Errors.ErrClaimSimulationFailed);
    expect(result.extra).toEqual({
      channelState: {
        channelId: computeChannelId(config),
        balance: "110000",
        totalClaimed: "110000",
        withdrawRequestedAt: 0,
        refundNonce: "2",
      },
    });
  });

  it("omits channelState when a multi-claim batch fails simulation", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "claimWithSignature") {
          return Promise.reject(new Error("execution reverted"));
        }
        return Promise.resolve(undefined);
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const claim = (salt: `0x${string}`) => ({
      voucher: {
        channel: buildChannelConfig({ receiverAuthorizer: authorizer.address, salt }),
        maxClaimableAmount: "1000",
      },
      signature: "0xcafe" as const,
      totalClaimed: "1000",
    });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [claim(`0x${"00".repeat(32)}`), claim(`0x${"00".repeat(31)}01`)],
    };
    mockedMulticall.mockClear();
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.errorReason).toBe(Errors.ErrClaimSimulationFailed);
    expect(result.extra).toBeUndefined();
    expect(mockedMulticall).not.toHaveBeenCalled();
  });

  it("returns ErrClaimTransactionFailed when claim broadcast throws", async () => {
    const signer = buildSigner({
      writeContract: vi.fn().mockRejectedValue(new Error("nonce too low")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrClaimTransactionFailed);
  });

  it("returns ErrTransactionReverted when the claim receipt reverts", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "reverted" }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrTransactionReverted);
  });

  it("returns AuthorizerAddressMismatch when claim authorizer doesn't match config", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({
      receiverAuthorizer: "0x1111111111111111111111111111111111111111",
    });
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };
    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrAuthorizerAddressMismatch);
  });

  it("dispatches enriched refund payloads via executeRefundWithSignature", async () => {
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [buildRefundedLog({ channelId, amount: "9000" })],
      }),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "0",
        signature: "0xdead",
      },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };
    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(result.amount).toBe("9000");
    expect(result.extra).toMatchObject({
      channelState: {
        channelId,
        balance: "1000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "1",
      },
    });
    expect(mockedMulticall).toHaveBeenCalledTimes(1);
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "refundWithSignature" }),
    );
  });

  it("fails closed when refund receipt has no Refunded event", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "success", logs: [] }),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "0",
        signature: "0xdead",
      },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };
    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundedEventMismatch);
  });

  it("returns settlement_pending when the refund receipt wait fails", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockRejectedValue(new Error("rpc: timeout")),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "0",
        signature: "0xdead",
      },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };
    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe("settlement_pending");
    expect(result.transaction).toBe("0x" + "ab".repeat(32));
  });

  it("returns ErrRefundSimulationFailed when refundWithSignature simulation reverts", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "isValidSignature") return Promise.resolve("0x1626ba7e");
        if (args.functionName === "refundWithSignature") {
          return Promise.reject(new Error("execution reverted: RefundExpired"));
        }
        return Promise.resolve(undefined);
      }),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };
    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundSimulationFailed);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("batches claim+refund via multicall and maps a simulation revert", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "isValidSignature") return Promise.resolve("0x1626ba7e");
        if (args.functionName === "multicall") {
          return Promise.reject(new Error("execution reverted: ClaimFailed"));
        }
        return Promise.resolve(undefined);
      }),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "1000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "0",
        },
      ],
    };
    const failed = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(failed.success).toBe(false);
    expect(failed.errorReason).toBe(Errors.ErrRefundSimulationFailed);

    const okSigner = buildSuccessfulRefundSigner(channelId, "9000");
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const ok = await new BatchSettlementEvmScheme(okSigner, authorizer).settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(ok.success).toBe(true);
    expect(okSigner.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "multicall" }),
    );
  });

  it("rejects an unsigned refund instead of signing it with the configured authorizer", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      claims: [],
    };
    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundAuthorizerSignature);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  describe("delegatedRefund opt-in", () => {
    const unsignedRefund = (config: ChannelConfig): BatchSettlementEnrichedRefundPayload => ({
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId: computeChannelId(config),
        maxClaimableAmount: "0",
        signature: "0xdead",
      },
      amount: "9000",
      refundNonce: "0",
      claims: [],
    });

    const delegatedRequirements = (overrides: Partial<PaymentRequirements> = {}) => {
      const base = makeRequirements(overrides);
      return { ...base, extra: { ...base.extra, receiverAuthorizer: authorizer.address } };
    };

    it("advertises delegatedRefund: true in getExtra", () => {
      const scheme = new BatchSettlementEvmScheme(buildSigner(), authorizer, {
        delegatedRefund: true,
      });
      expect(scheme.getExtra(NETWORK)).toEqual({
        receiverAuthorizer: authorizer.address,
        delegatedRefund: true,
      });
    });

    it("throws at construction without an authorizerSigner", () => {
      expect(
        () => new BatchSettlementEvmScheme(buildSigner(), undefined, { delegatedRefund: true }),
      ).toThrow(/delegatedRefund requires an authorizerSigner/);
    });

    it("signs and submits an unsigned refund with the authorizer signer", async () => {
      const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
      const signer = buildSuccessfulRefundSigner(computeChannelId(config), "9000");
      mockedMulticall.mockResolvedValue([
        { status: "success", result: [10000n, 0n] },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
      const signTypedData = vi.fn(authorizer.signTypedData);
      const scheme = new BatchSettlementEvmScheme(
        signer,
        { address: authorizer.address, signTypedData },
        { delegatedRefund: true },
      );

      const result = await scheme.settle(
        envelopeSettle(unsignedRefund(config) as unknown as Record<string, unknown>),
        delegatedRequirements(),
      );

      expect(result.success).toBe(true);
      expect(signTypedData).toHaveBeenCalledTimes(1);
      expect(signer.writeContract).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "refundWithSignature" }),
      );
    });

    it("rejects an unsigned refund whose channel does not match the requirements without signing", async () => {
      const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
      const signer = buildSigner();
      const signTypedData = vi.fn(authorizer.signTypedData);
      const scheme = new BatchSettlementEvmScheme(
        signer,
        { address: authorizer.address, signTypedData },
        { delegatedRefund: true },
      );

      const result = await scheme.settle(
        envelopeSettle(unsignedRefund(config) as unknown as Record<string, unknown>),
        delegatedRequirements({ payTo: PAYER }),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrReceiverMismatch);
      expect(signTypedData).not.toHaveBeenCalled();
      expect(signer.writeContract).not.toHaveBeenCalled();
    });

    it("rejects an unsigned refund when the channel receiverAuthorizer is not the facilitator", async () => {
      const config = buildChannelConfig();
      const signer = buildSigner();
      mockedMulticall.mockResolvedValue([
        { status: "success", result: [10000n, 0n] },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
      const scheme = new BatchSettlementEvmScheme(signer, authorizer, { delegatedRefund: true });

      const result = await scheme.settle(
        envelopeSettle(unsignedRefund(config) as unknown as Record<string, unknown>),
        makeRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrAuthorizerAddressMismatch);
      expect(signer.writeContract).not.toHaveBeenCalled();
    });

    it("does not sign a delegated refund that would transfer zero tokens", async () => {
      const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
      const signer = buildSigner();
      mockedMulticall.mockResolvedValue([
        { status: "success", result: [10000n, 10000n] },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
      const signTypedData = vi.fn(authorizer.signTypedData);
      const scheme = new BatchSettlementEvmScheme(
        signer,
        { address: authorizer.address, signTypedData },
        { delegatedRefund: true },
      );

      const result = await scheme.settle(
        envelopeSettle(unsignedRefund(config) as unknown as Record<string, unknown>),
        delegatedRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrRefundNoBalance);
      expect(signTypedData).not.toHaveBeenCalled();
      expect(signer.writeContract).not.toHaveBeenCalled();
    });

    it("does not sign a delegated refund when the pre-read fails", async () => {
      const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
      const signer = buildSigner();
      mockedMulticall.mockRejectedValue(new Error("rpc down"));
      const signTypedData = vi.fn(authorizer.signTypedData);
      const scheme = new BatchSettlementEvmScheme(
        signer,
        { address: authorizer.address, signTypedData },
        { delegatedRefund: true },
      );

      const result = await scheme.settle(
        envelopeSettle(unsignedRefund(config) as unknown as Record<string, unknown>),
        delegatedRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrRpcReadFailed);
      expect(signTypedData).not.toHaveBeenCalled();
      expect(signer.writeContract).not.toHaveBeenCalled();
    });
  });

  it("returns RefundNoBalance without submitting when a refund would transfer zero tokens", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 10000n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: {
        channelId,
        maxClaimableAmount: "10000",
        signature: "0xdead",
      },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundNoBalance);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  describe("refund channelState derivation", () => {
    const config = buildChannelConfig({ receiverAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);

    function refundPayload(
      overrides: Partial<BatchSettlementEnrichedRefundPayload> = {},
    ): PaymentPayload {
      const rp: BatchSettlementEnrichedRefundPayload = {
        type: "refund",
        channelConfig: config,
        voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
        amount: "2000",
        refundNonce: "7",
        refundAuthorizerSignature: "0xserversig" as `0x${string}`,
        claims: [],
        ...overrides,
      };
      return envelopeSettle(rp as unknown as Record<string, unknown>);
    }

    function mockPreState(
      balance: bigint,
      totalClaimed: bigint,
      withdrawAmount: bigint,
      withdrawRequestedAt: bigint,
    ): void {
      mockedMulticall.mockResolvedValueOnce([
        { status: "success", result: [balance, totalClaimed] },
        { status: "success", result: [withdrawAmount, withdrawRequestedAt] },
        { status: "success", result: 7n },
      ]);
    }

    it.each([
      ["keeps withdrawRequestedAt on a partial withdrawal reduction", 5000n, 1234],
      ["clears withdrawRequestedAt when the refund covers the withdrawal", 2000n, 0],
    ])(
      "omits balance for a pending withdrawal: %s, with no read after the receipt",
      async (_, withdrawAmount, expectedRequestedAt) => {
        const signer = buildSigner({
          waitForTransactionReceipt: successReceipt([
            buildRefundedLog({ channelId, amount: "2000" }),
          ]),
        });
        mockPreState(10000n, 0n, withdrawAmount, 1234n);

        const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
          refundPayload(),
          makeRequirements(),
        );

        expect(result.success).toBe(true);
        expect(result.amount).toBe("2000");
        expect(result.extra).toEqual({
          channelState: {
            channelId,
            totalClaimed: "0",
            withdrawRequestedAt: expectedRequestedAt,
            refundNonce: "8",
          },
        });
        expect(mockedMulticall).toHaveBeenCalledTimes(1);
      },
    );

    it("reports pre-read balance and zero withdrawRequestedAt with no pending withdrawal", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildRefundedLog({ channelId, amount: "2000" }),
        ]),
      });
      mockPreState(10000n, 0n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.extra).toEqual({
        channelState: {
          channelId,
          balance: "8000",
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "8",
        },
      });
      expect(mockedMulticall).toHaveBeenCalledTimes(1);
    });

    describe("pre-read age", () => {
      const readTime = new Date("2026-01-01T00:00:00Z").getTime();

      function receiptAfter(elapsedMs: number, logs: Log[]) {
        return vi.fn().mockImplementation(async () => {
          vi.setSystemTime(readTime + elapsedMs);
          return { status: "success", logs };
        });
      }

      beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(readTime);
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it("keeps the pre-read balance just under half of withdrawDelay", async () => {
        const signer = buildSigner({
          waitForTransactionReceipt: receiptAfter(449_999, [
            buildRefundedLog({ channelId, amount: "2000" }),
          ]),
        });
        mockPreState(10000n, 0n, 0n, 0n);

        const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
          refundPayload(),
          makeRequirements(),
        );

        expect(result.extra).toMatchObject({ channelState: { balance: "8000" } });
      });

      it("omits balance once half of withdrawDelay has elapsed with no pending withdrawal", async () => {
        const signer = buildSigner({
          waitForTransactionReceipt: receiptAfter(450_000, [
            buildRefundedLog({ channelId, amount: "2000" }),
          ]),
        });
        mockPreState(10000n, 0n, 0n, 0n);

        const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
          refundPayload(),
          makeRequirements(),
        );

        expect(result.success).toBe(true);
        expect(result.extra).toEqual({
          channelState: { channelId, totalClaimed: "0", withdrawRequestedAt: 0, refundNonce: "8" },
        });
      });

      it("scales the threshold with the channel's withdrawDelay", async () => {
        const longConfig = buildChannelConfig({
          receiverAuthorizer: authorizer.address,
          withdrawDelay: 86_400,
        });
        const longId = computeChannelId(longConfig);
        const signer = buildSigner({
          waitForTransactionReceipt: receiptAfter(450_000, [
            buildRefundedLog({ channelId: longId, amount: "2000" }),
          ]),
        });
        mockPreState(10000n, 0n, 0n, 0n);

        const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
          refundPayload({
            channelConfig: longConfig,
            voucher: { channelId: longId, maxClaimableAmount: "0", signature: "0xdead" },
          }),
          makeRequirements({ extra: { ...makeRequirements().extra, withdrawDelay: 86_400 } }),
        );

        expect(result.extra).toMatchObject({ channelState: { balance: "8000" } });
      });
    });

    it("reports a closed channel when the receipt has ChannelClosed despite a pending withdrawal", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildRefundedLog({ channelId, amount: "2000" }),
          buildChannelClosedLog({ channelId, config }),
        ]),
      });
      mockPreState(10000n, 0n, 5000n, 1234n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.extra).toEqual({
        channelState: {
          channelId,
          balance: "0",
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "8",
        },
      });
    });

    it("ignores ChannelClosed for another channel or emitter", async () => {
      const otherId = `0x${"77".repeat(32)}` as `0x${string}`;
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildRefundedLog({ channelId, amount: "2000" }),
          buildChannelClosedLog({ channelId: otherId, config }),
          buildChannelClosedLog({ channelId, config, address: RECEIVER }),
        ]),
      });
      mockPreState(10000n, 0n, 5000n, 1234n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.extra).toEqual({
        channelState: { channelId, totalClaimed: "0", withdrawRequestedAt: 1234, refundNonce: "8" },
      });
    });

    it("uses Deposited.newBalance even with a pending withdrawal in the pre-read", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildDepositedLog({ channelId, newBalance: "6000", amount: "5000" }),
          buildRefundedLog({ channelId, amount: "2000" }),
        ]),
      });
      mockPreState(1000n, 0n, 5000n, 1234n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.extra).toMatchObject({ channelState: { balance: "4000" } });
    });

    it("uses Deposited.newBalance when a deposit lands ahead of the refund", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildDepositedLog({ channelId, newBalance: "6000", amount: "5000" }),
          buildRefundedLog({ channelId, amount: "2000" }),
        ]),
      });
      mockPreState(1000n, 0n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.extra).toMatchObject({
        channelState: { balance: "4000" },
      });
    });

    it("omits balance when the pre-read is below Refunded.amount", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildRefundedLog({ channelId, amount: "2000" }),
        ]),
      });
      mockPreState(500n, 0n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.extra).toEqual({
        channelState: {
          channelId,
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "8",
        },
      });
    });

    it("subtracts the capped Refunded amount, not the requested amount", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildRefundedLog({ channelId, amount: "6000" }),
        ]),
      });
      mockPreState(10000n, 4000n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload({ amount: "9000" }),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.amount).toBe("6000");
      expect(result.extra).toMatchObject({
        channelState: { balance: "4000", totalClaimed: "4000", refundNonce: "8" },
      });
    });

    it("takes totalClaimed from the channel's last Claimed event in a claim+refund", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildClaimedLog({ channelId, newTotalClaimed: "1500" }),
          buildClaimedLog({ channelId, newTotalClaimed: "3000" }),
          buildClaimedLog({ channelId: `0x${"77".repeat(32)}`, newTotalClaimed: "9999" }),
          buildRefundedLog({ channelId, amount: "2000" }),
        ]),
      });
      mockPreState(10000n, 1000n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload({
          claims: [
            {
              voucher: { channel: config, maxClaimableAmount: "3000" },
              signature: "0xcafe",
              totalClaimed: "3000",
            },
            {
              voucher: { channel: config, maxClaimableAmount: "1500" },
              signature: "0xcafe",
              totalClaimed: "1500",
            },
          ],
        }),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.extra).toMatchObject({
        channelState: { balance: "8000", totalClaimed: "3000" },
      });
    });

    it("keeps the pre-refund totalClaimed when the bundled claim was a no-op", async () => {
      const signer = buildSigner({
        waitForTransactionReceipt: successReceipt([
          buildRefundedLog({ channelId, amount: "2000" }),
        ]),
      });
      mockPreState(10000n, 3000n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload({
          claims: [
            {
              voucher: { channel: config, maxClaimableAmount: "2500" },
              signature: "0xcafe",
              totalClaimed: "2500",
            },
          ],
        }),
        makeRequirements(),
      );

      expect(result.success).toBe(true);
      expect(result.extra).toMatchObject({
        channelState: { balance: "8000", totalClaimed: "3000" },
      });
    });

    it("fails with ErrReceiptLogsUnavailable when the signer drops the refund receipt logs", async () => {
      const signer = buildSigner({ waitForTransactionReceipt: successReceipt(undefined) });
      mockPreState(10000n, 0n, 0n, 0n);

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrReceiptLogsUnavailable);
      expect(result.transaction).toBe("0x" + "ab".repeat(32));
    });

    it("does not broadcast when the pre-refund state read fails", async () => {
      const signer = buildSigner();
      mockedMulticall.mockRejectedValueOnce(new Error("rpc down"));

      const result = await new BatchSettlementEvmScheme(signer, authorizer).settle(
        refundPayload(),
        makeRequirements(),
      );

      expect(result.success).toBe(false);
      expect(result.errorReason).toBe(Errors.ErrRpcReadFailed);
      expect(result.transaction).toBe("");
      expect(signer.writeContract).not.toHaveBeenCalled();
    });
  });

  it("returns ErrRpcReadFailed when the receivers() read throws", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockRejectedValue(new Error("rpc timeout")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const result = await scheme.settle(
      envelopeSettle({ type: "settle", receiver: RECEIVER, token: ASSET }),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRpcReadFailed);
  });

  it("returns ErrSettleSimulationFailed when settle simulation reverts", async () => {
    const signer = buildSigner({
      readContract: vi.fn().mockImplementation(args => {
        if (args.functionName === "receivers") return Promise.resolve([2500n, 0n]);
        return Promise.reject(new Error("revert"));
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrSettleSimulationFailed);
  });

  it("maps a settle broadcast throw to ErrSettleTransactionFailed", async () => {
    const signer = buildSigner({
      writeContract: vi.fn().mockRejectedValue(new Error("replacement underpriced")),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const result = await scheme.settle(
      envelopeSettle({ type: "settle", receiver: RECEIVER, token: ASSET }),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrSettleTransactionFailed);
    expect(result.errorMessage).toContain("replacement underpriced");
  });

  it("stringifies a non-Error settle broadcast rejection", async () => {
    const signer = buildSigner({
      writeContract: vi.fn().mockRejectedValue("replacement underpriced"),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const result = await scheme.settle(
      envelopeSettle({ type: "settle", receiver: RECEIVER, token: ASSET }),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrSettleTransactionFailed);
    expect(result.errorMessage).toBe("replacement underpriced");
  });

  it("returns ErrTransactionReverted when the settle receipt reverts", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "reverted" }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const sp: BatchSettlementSettlePayload = {
      type: "settle",
      receiver: RECEIVER,
      token: ASSET,
    };
    const result = await scheme.settle(
      envelopeSettle(sp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrTransactionReverted);
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — no authorizer configured", () => {
  it("returns AuthorizerNotConfigured for a claim without a client signature", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };

    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrAuthorizerNotConfigured);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("submits a claim that carries a server-supplied authorizer signature", async () => {
    const signer = buildSigner();
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const cp: BatchSettlementClaimPayload = {
      type: "claim",
      claimAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "1000",
        },
      ],
    };

    const result = await scheme.settle(
      envelopeSettle(cp as unknown as Record<string, unknown>),
      makeRequirements(),
    );

    expect(result.success).toBe(true);
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "claimWithSignature" }),
    );
  });

  it("returns RefundAuthorizerSignature for a refund without a client signature", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      claims: [],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );

    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundAuthorizerSignature);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("submits a refund that carries a server-supplied authorizer signature", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSuccessfulRefundSigner(channelId, "9000");
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );

    expect(result.success).toBe(true);
    expect(result.amount).toBe("9000");
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "refundWithSignature" }),
    );
  });

  it("returns AuthorizerNotConfigured when claims are present but no claim authorizer is available", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "1000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "1000" },
          signature: "0xcafe",
          totalClaimed: "0",
        },
      ],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrAuthorizerNotConfigured);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("maps a refund broadcast failure after a successful simulation", async () => {
    const signer = buildSigner({
      writeContract: vi.fn().mockRejectedValue(new Error("nonce too low")),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundTransactionFailed);
    expect(result.errorMessage).toContain("nonce too low");
  });

  it("returns ErrTransactionReverted when the refund receipt reverts", async () => {
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "reverted" }),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "0",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrTransactionReverted);
  });

  it("broadcasts but fails closed when a zero refund emits no Refunded event", async () => {
    const signer = buildSigner({ waitForTransactionReceipt: successReceipt([]) });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "0",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claims: [],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    // getRefundableAmount returns null for a zero request (not 0n), so the
    // ErrRefundNoBalance short-circuit does not fire and the signed refund is submitted.
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundedEventMismatch);
    expect(signer.writeContract).toHaveBeenCalled();
  });

  it("ignores claims for a different channel when computing refundable amount", async () => {
    const config = buildChannelConfig();
    const other = buildChannelConfig({
      salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
    });
    const channelId = computeChannelId(config);
    const signer = buildSigner({
      waitForTransactionReceipt: vi.fn().mockResolvedValue({
        status: "success",
        logs: [buildRefundedLog({ channelId, amount: "9000" })],
      }),
    });
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "0", signature: "0xdead" },
      amount: "9000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claimAuthorizerSignature: "0xclaimsig" as `0x${string}`,
      claims: [
        {
          voucher: { channel: other, maxClaimableAmount: "10000" },
          signature: "0xcafe",
          totalClaimed: "10000",
        },
      ],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(signer.writeContract).toHaveBeenCalled();
    // Cross-channel claims are ignored for the pre-flight refundable check, so
    // the refund still broadcasts instead of aborting as RefundNoBalance.
  });

  it("still broadcasts when bundled claims exceed channel balance so refundable amount is unknown", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const signer = buildSuccessfulRefundSigner(channelId, "1000");
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "15000", signature: "0xdead" },
      amount: "1000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claimAuthorizerSignature: "0xclaimsig" as `0x${string}`,
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "15000" },
          signature: "0xcafe",
          totalClaimed: "15000",
        },
      ],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(true);
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "multicall" }),
    );
  });

  it("refuses a refund whose bundled claims already consume the channel balance", async () => {
    const signer = buildSigner();
    mockedMulticall.mockResolvedValue([
      { status: "success", result: [10000n, 0n] },
      { status: "success", result: [0n, 0n] },
      { status: "success", result: 0n },
    ]);
    const scheme = new BatchSettlementEvmScheme(signer);
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const rp: BatchSettlementEnrichedRefundPayload = {
      type: "refund",
      channelConfig: config,
      voucher: { channelId, maxClaimableAmount: "10000", signature: "0xdead" },
      amount: "1000",
      refundNonce: "0",
      refundAuthorizerSignature: "0xserversig" as `0x${string}`,
      claimAuthorizerSignature: "0xclaimsig" as `0x${string}`,
      claims: [
        {
          voucher: { channel: config, maxClaimableAmount: "10000" },
          signature: "0xcafe",
          totalClaimed: "10000",
        },
      ],
    };

    const result = await scheme.settle(
      envelopeSettle(rp as unknown as Record<string, unknown>),
      makeRequirements(),
    );
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrRefundNoBalance);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — ERC-6492 deposit", () => {
  const authorizer = buildAuthorizerSigner();
  const FACTORY = "0xca11bde05977b3631167028862be2a173976ca11" as `0x${string}`;
  const ERC6492_MAGIC =
    "0x6492649264926492649264926492649264926492649264926492649264926492" as const;

  function wrapErc6492(
    factory: `0x${string}`,
    factoryCalldata: `0x${string}`,
    inner: `0x${string}`,
  ): `0x${string}` {
    const encoded = encodeAbiParameters(parseAbiParameters("address, bytes, bytes"), [
      factory,
      factoryCalldata,
      inner,
    ]);
    return concat([encoded, ERC6492_MAGIC]);
  }

  async function buildCounterfactualDeposit() {
    const config = buildChannelConfig({ payerAuthorizer: authorizer.address });
    const channelId = computeChannelId(config);
    const voucher = await signVoucher(
      { address: authorizer.address, signTypedData: authorizer.signTypedData },
      channelId,
      "1000",
      NETWORK,
    );
    const now = Math.floor(Date.now() / 1000);
    const payload: BatchSettlementDepositPayload = {
      type: "deposit",
      channelConfig: config,
      voucher,
      deposit: {
        amount: "10000",
        authorization: {
          erc3009Authorization: {
            validAfter: String(now - 600),
            validBefore: String(now + 3600),
            salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
            signature: wrapErc6492(
              FACTORY,
              "0xdeadbeef",
              ("0x" + "33".repeat(65)) as `0x${string}`,
            ),
          },
        },
      },
    };
    return { payload: envelopeDeposit(payload), channelId };
  }

  it("rejects a counterfactual deposit when the deploy+deposit simulation reverts", async () => {
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValueOnce([
        { status: "success", result: undefined },
        { status: "failure", error: new Error("inner signature rejected") },
      ]);
    const signer = buildSigner({
      getCode: vi
        .fn()
        .mockImplementation(({ address }: { address: `0x${string}` }) =>
          Promise.resolve(address.toLowerCase() === PAYER.toLowerCase() ? "0x" : "0x6080604052"),
        ),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      eip6492AllowedFactories: [FACTORY],
    });
    const { payload } = await buildCounterfactualDeposit();
    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toBe(Errors.ErrDepositSimulationFailed);
  });

  it("accepts a counterfactual deposit when the deploy+deposit simulation succeeds", async () => {
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValueOnce([
        { status: "success", result: undefined },
        { status: "success", result: undefined },
      ]);
    const signer = buildSigner({
      getCode: vi
        .fn()
        .mockImplementation(({ address }: { address: `0x${string}` }) =>
          Promise.resolve(address.toLowerCase() === PAYER.toLowerCase() ? "0x" : "0x6080604052"),
        ),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      eip6492AllowedFactories: [FACTORY],
    });
    const { payload, channelId } = await buildCounterfactualDeposit();
    const result = await scheme.verify(payload, makeRequirements());
    expect(result.isValid).toBe(true);
    expect(result.extra?.channelId).toBe(channelId);
  });

  it.each([
    ["an allowlisted", [FACTORY]],
    ["a non-allowlisted", []],
  ])(
    "reports a failed payer getCode as RpcReadFailed for %s factory, not as an undeployed wallet",
    async (_label, factories) => {
      mockedMulticall.mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
      const signer = buildSigner({
        getCode: vi
          .fn()
          .mockImplementation(({ address }: { address: `0x${string}` }) =>
            address.toLowerCase() === PAYER.toLowerCase()
              ? Promise.reject(new Error("HTTP request failed. Status: 429"))
              : Promise.resolve("0x6080604052"),
          ),
      });
      const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
        eip6492AllowedFactories: factories,
      });
      const { payload } = await buildCounterfactualDeposit();
      const result = await scheme.verify(payload, makeRequirements());
      expect(result.isValid).toBe(false);
      expect(result.invalidReason).toBe(Errors.ErrRpcReadFailed);
      expect(result.invalidMessage).toContain("Status: 429");
    },
  );

  it("deploys an undeployed ERC-6492 wallet before settling the deposit", async () => {
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValueOnce([
        { status: "success", result: undefined },
        { status: "success", result: undefined },
      ]);
    const { payload, channelId } = await buildCounterfactualDeposit();
    const signer = buildSigner({
      getCode: vi
        .fn()
        .mockImplementation(({ address }: { address: `0x${string}` }) =>
          Promise.resolve(address.toLowerCase() === PAYER.toLowerCase() ? "0x" : "0x6080604052"),
        ),
      sendTransaction: vi.fn().mockResolvedValue(("0x" + "dd".repeat(32)) as `0x${string}`),
      waitForTransactionReceipt: successReceipt([
        buildDepositedLog({ channelId, newBalance: "10000" }),
      ]),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      eip6492AllowedFactories: [FACTORY],
    });
    const result = await scheme.settle(payload, makeRequirements());
    expect(result.success).toBe(true);
    expect(signer.sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ to: getAddress(FACTORY), data: "0xdeadbeef" }),
    );
    expect(signer.writeContract).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "deposit" }),
    );
  });

  it("fails settle when the ERC-6492 factory transaction reverts", async () => {
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValueOnce([
        { status: "success", result: undefined },
        { status: "success", result: undefined },
      ]);
    const signer = buildSigner({
      getCode: vi
        .fn()
        .mockImplementation(({ address }: { address: `0x${string}` }) =>
          Promise.resolve(address.toLowerCase() === PAYER.toLowerCase() ? "0x" : "0x6080604052"),
        ),
      sendTransaction: vi.fn().mockResolvedValue(("0x" + "dd".repeat(32)) as `0x${string}`),
      waitForTransactionReceipt: vi.fn().mockResolvedValue({ status: "reverted" }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      eip6492AllowedFactories: [FACTORY],
    });
    const { payload } = await buildCounterfactualDeposit();
    const result = await scheme.settle(payload, makeRequirements());
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrSmartWalletDeploymentFailed);
    expect(signer.writeContract).not.toHaveBeenCalled();
  });

  it("skips factory deployment when getCode later reports the wallet is already deployed", async () => {
    let payerLookups = 0;
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValueOnce([
        { status: "success", result: undefined },
        { status: "success", result: undefined },
      ]);
    const { payload, channelId } = await buildCounterfactualDeposit();
    const signer = buildSigner({
      getCode: vi.fn().mockImplementation(({ address }: { address: `0x${string}` }) => {
        if (address.toLowerCase() !== PAYER.toLowerCase()) {
          return Promise.resolve("0x6080604052");
        }
        payerLookups += 1;
        // First lookup (verify) is undeployed; settle's deploy check sees code.
        return Promise.resolve(payerLookups === 1 ? "0x" : "0x6080604052");
      }),
      waitForTransactionReceipt: successReceipt([
        buildDepositedLog({ channelId, newBalance: "10000" }),
      ]),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      eip6492AllowedFactories: [FACTORY],
    });
    const result = await scheme.settle(payload, makeRequirements());
    expect(result.success).toBe(true);
    expect(signer.sendTransaction).not.toHaveBeenCalled();
  });

  it("treats a getCode RPC failure as undeployed and still deploys when the factory is allowlisted", async () => {
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValueOnce([
        { status: "success", result: undefined },
        { status: "success", result: undefined },
      ]);
    let payerLookups = 0;
    const { payload, channelId } = await buildCounterfactualDeposit();
    const signer = buildSigner({
      getCode: vi.fn().mockImplementation(({ address }: { address: `0x${string}` }) => {
        if (address.toLowerCase() !== PAYER.toLowerCase()) {
          return Promise.resolve("0x6080604052");
        }
        payerLookups += 1;
        if (payerLookups === 1) return Promise.resolve("0x");
        return Promise.reject(new Error("eth_getCode timeout"));
      }),
      sendTransaction: vi.fn().mockResolvedValue(("0x" + "dd".repeat(32)) as `0x${string}`),
      waitForTransactionReceipt: successReceipt([
        buildDepositedLog({ channelId, newBalance: "10000" }),
      ]),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer, {
      eip6492AllowedFactories: [FACTORY],
    });
    const result = await scheme.settle(payload, makeRequirements());
    expect(result.success).toBe(true);
    expect(signer.sendTransaction).toHaveBeenCalled();
  });

  it("rejects settle when verify saw a deployed wallet but settle's getCode reports undeployed and the factory is not allowlisted", async () => {
    mockedMulticall
      .mockResolvedValueOnce([
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 1_000_000n },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ])
      .mockResolvedValue([
        { status: "success", result: [10_000n, 0n] },
        { status: "success", result: [0n, 0n] },
        { status: "success", result: 0n },
      ]);
    let payerLookups = 0;
    const signer = buildSigner({
      getCode: vi.fn().mockImplementation(({ address }: { address: `0x${string}` }) => {
        if (address.toLowerCase() !== PAYER.toLowerCase()) {
          return Promise.resolve("0x6080604052");
        }
        payerLookups += 1;
        // Verify's classify + ERC-1271 lookups see a deployed wallet; settle's
        // later deploy check sees it undeployed (RPC race) and then gates the factory.
        return Promise.resolve(payerLookups <= 2 ? "0x6080604052" : "0x");
      }),
    });
    const scheme = new BatchSettlementEvmScheme(signer, authorizer);
    const { payload } = await buildCounterfactualDeposit();
    const result = await scheme.settle(payload, makeRequirements());
    expect(result.success).toBe(false);
    expect(result.errorReason).toBe(Errors.ErrFactoryNotAllowed);
    expect(signer.sendTransaction).not.toHaveBeenCalled();
  });
});

describe("BatchSettlementEvmScheme (Facilitator) — handler contract constants", () => {
  it("exposes well-formed distinct contract addresses", () => {
    const addrs = [
      BATCH_SETTLEMENT_ADDRESS,
      ERC3009_DEPOSIT_COLLECTOR_ADDRESS,
      PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
    ];
    for (const a of addrs) {
      expect(isAddress(a)).toBe(true);
    }
    expect(new Set(addrs.map(a => getAddress(a))).size).toBe(3);
  });
});
