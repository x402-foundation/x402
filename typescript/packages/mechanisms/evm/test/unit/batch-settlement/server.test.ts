import { describe, it, expect, beforeEach, vi } from "vitest";
import { BatchSettlementEvmScheme } from "../../../src/batch-settlement/server/scheme";
import { BatchSettlementChannelManager } from "../../../src/batch-settlement/server/channelManager";
import {
  InMemoryChannelStorage,
  raiseWithdrawRequestedAt,
  type Channel,
  type ChannelLockStorage,
  type ChannelStorage,
} from "../../../src/batch-settlement/server/storage";
import { computeChannelId as computeChannelIdForNetwork } from "../../../src/batch-settlement/utils";
import { planCancel, type CancelPlan } from "../../../src/batch-settlement/server/verify";
import { signVoucher } from "../../../src/batch-settlement/client/voucher";
import type {
  ChannelConfig,
  AuthorizerSigner,
  BatchSettlementVoucherPayload,
  BatchSettlementDepositPayload,
  BatchSettlementRefundPayload,
} from "../../../src/batch-settlement/types";
import {
  SettleError,
  type Network,
  type PaymentRequirements,
  type PaymentPayload,
  type VerifyResponse,
  type SettleResponse,
} from "@x402/core/types";
import {
  x402ResourceServer,
  AfterSettleAbortError,
  isAfterSettleAborted,
  resolveFailurePathSettlement,
  type FacilitatorClient,
  type VerifiedPaymentCanceledContext,
} from "@x402/core/server";
import { privateKeyToAccount } from "viem/accounts";
import { MIN_WITHDRAW_DELAY } from "../../../src/batch-settlement/constants";
import * as Errors from "../../../src/batch-settlement/errors";

function buildManager(scheme: BatchSettlementEvmScheme): BatchSettlementChannelManager {
  return new BatchSettlementChannelManager({
    scheme,
    facilitator: {} as FacilitatorClient,
    receiver: RECEIVER,
    token: ASSET_BASE_SEPOLIA,
    network: NETWORK,
  });
}

async function storeChannel(
  storage: InMemoryChannelStorage,
  channelId: string,
  channel: Channel,
): Promise<void> {
  await storage.updateChannel(channelId, () => channel);
}

async function deleteChannel(storage: InMemoryChannelStorage, channelId: string): Promise<void> {
  await storage.updateChannel(channelId, () => undefined);
}

async function runBeforeVerify(
  server: BatchSettlementEvmScheme,
  paymentPayload: PaymentPayload,
  requirements: PaymentRequirements,
) {
  return server.schemeHooks.onBeforeVerify!({
    paymentPayload,
    requirements,
  } as never);
}

function inferCharged(signedMaxClaimable: string, amount: string, isPaid: boolean): string {
  if (!isPaid) return signedMaxClaimable;
  const signed = BigInt(signedMaxClaimable);
  const amt = BigInt(amount);
  return signed < amt ? "0" : (signed - amt).toString();
}

function lockStorage(server: BatchSettlementEvmScheme): ChannelLockStorage {
  const locks = server.getLockStorage();
  if (!locks) {
    throw new Error("expected self-managed lock storage");
  }
  return locks;
}

/**
 * Runs the afterSettle hook and reports an AfterSettleAbortError as `{ abort, reason }`.
 *
 * @param server - Scheme under test.
 * @param ctx - Post-settle lifecycle context.
 * @returns The abort directive, or undefined when the hook resolves without aborting.
 */
async function settleAbort(
  server: BatchSettlementEvmScheme,
  ctx: never,
): Promise<{ abort: true; reason: string } | undefined> {
  try {
    await server.schemeHooks.onAfterSettle!(ctx);
    return undefined;
  } catch (error) {
    if (error instanceof AfterSettleAbortError) {
      return { abort: true, reason: error.reason };
    }
    throw error;
  }
}

/**
 * Simulates the post-verify reserved state for settle/cleanup tests: acquires an
 * admission lock and records the matching request context.
 */
async function reservePending(
  server: BatchSettlementEvmScheme,
  paymentPayload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<void> {
  const raw = paymentPayload.payload as unknown as {
    type: string;
    channelConfig: ChannelConfig;
    voucher: { channelId: `0x${string}`; maxClaimableAmount: string; signature: `0x${string}` };
  };
  const channelId = raw.voucher.channelId;
  const isPaid = raw.type === "voucher" || raw.type === "deposit";
  const pendingId = `pending-${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  const snapshot = await server.getStorage().get(channelId);
  const channelSnapshot: Channel = snapshot
    ? { ...snapshot, onchainSyncedAt: now }
    : {
        channelId,
        channelConfig: raw.channelConfig,
        chargedCumulativeAmount: inferCharged(
          raw.voucher.maxClaimableAmount,
          requirements.amount,
          isPaid,
        ),
        signedMaxClaimable: raw.voucher.maxClaimableAmount,
        signature: raw.voucher.signature,
        balance: "0",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        onchainSyncedAt: now,
        lastRequestTimestamp: now,
      };

  await lockStorage(server).acquire(channelId, pendingId, 600_000);
  server.mergeRequestContext(paymentPayload, {
    channelId,
    pendingId,
    channelSnapshot,
    reservationCommitted: true,
  });
}

const PAYER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as `0x${string}`;
const RECEIVER = "0x9876543210987654321098765432109876543210" as `0x${string}`;
const RECEIVER_AUTHORIZER = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const ASSET_BASE_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`;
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

function buildChannelConfig(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    payer: PAYER,
    payerAuthorizer: PAYER,
    receiver: RECEIVER,
    receiverAuthorizer: RECEIVER_AUTHORIZER,
    token: ASSET_BASE_SEPOLIA,
    withdrawDelay: 900,
    salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
    ...overrides,
  };
}

function buildVoucherPayload(
  channelId: string,
  maxClaimableAmount: string,
  config: ChannelConfig,
  signature: `0x${string}` = "0xdeadbeef",
): PaymentPayload {
  const payload: BatchSettlementVoucherPayload = {
    type: "voucher",
    channelConfig: config,
    voucher: {
      channelId: channelId as `0x${string}`,
      maxClaimableAmount,
      signature,
    },
  };
  return {
    x402Version: 2,
    accepted: makeRequirements(),
    payload: payload as unknown as Record<string, unknown>,
  };
}

async function buildSignedVoucherPayload(
  channelId: `0x${string}`,
  maxClaimableAmount: string,
  config: ChannelConfig,
): Promise<PaymentPayload> {
  const voucher = await signVoucher(
    buildAuthorizerSigner(),
    channelId,
    maxClaimableAmount,
    NETWORK,
  );
  return buildVoucherPayload(channelId, maxClaimableAmount, config, voucher.signature);
}

function buildRefundPayload(
  channelId: string,
  maxClaimableAmount: string,
  config: ChannelConfig,
  amount?: string,
): PaymentPayload {
  const payload: BatchSettlementRefundPayload = {
    type: "refund",
    channelConfig: config,
    voucher: {
      channelId: channelId as `0x${string}`,
      maxClaimableAmount,
      signature: "0xdeadbeef",
    },
    ...(amount !== undefined ? { amount } : {}),
  };
  return {
    x402Version: 2,
    accepted: makeRequirements(),
    payload: payload as unknown as Record<string, unknown>,
  };
}

function buildDepositPayload(
  channelId: string,
  config: ChannelConfig,
  amount: string,
  maxClaimable: string,
): PaymentPayload {
  const payload: BatchSettlementDepositPayload = {
    type: "deposit",
    channelConfig: config,
    voucher: {
      channelId: channelId as `0x${string}`,
      maxClaimableAmount: maxClaimable,
      signature: "0xcafebabe",
    },
    deposit: {
      amount,
      authorization: {
        erc3009Authorization: {
          validAfter: "0",
          validBefore: "9999999999",
          salt: "0x0000000000000000000000000000000000000000000000000000000000000001",
          signature: "0xfeedbeef",
        },
      },
    },
  };
  return {
    x402Version: 2,
    accepted: makeRequirements(),
    payload: payload as unknown as Record<string, unknown>,
  };
}

function makeRequirements(overrides: Partial<PaymentRequirements> = {}): PaymentRequirements {
  return {
    scheme: "batch-settlement",
    network: NETWORK,
    amount: "1000",
    asset: ASSET_BASE_SEPOLIA,
    payTo: RECEIVER,
    maxTimeoutSeconds: 3600,
    extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
    ...overrides,
  };
}

class CountingChannelStorage extends InMemoryChannelStorage {
  readonly getCalls: string[] = [];

  override async get(channelId: string): Promise<Channel | undefined> {
    this.getCalls.push(channelId);
    return super.get(channelId);
  }
}

describe("BatchSettlementEvmScheme — construction", () => {
  it("uses an in-memory channel storage by default", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    expect(server.scheme).toBe("batch-settlement");
    expect(server.getEnforceMinDeposit()).toBe(false);
    expect(server.getStorage()).toBeInstanceOf(InMemoryChannelStorage);
    expect(server.getLockStorage()).toBe(server.getStorage());
    expect(server.getReceiverAddress()).toBe(RECEIVER);
    expect(server.getWithdrawDelay()).toBe(MIN_WITHDRAW_DELAY);
    expect(server.getOnchainStateTtlMs()).toBe(300_000);
    expect(server.getReceiverAuthorizerSigner()).toBeUndefined();
  });

  it("allows enforceMinDeposit to be enabled", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, { enforceMinDeposit: true });
    expect(server.getEnforceMinDeposit()).toBe(true);
  });

  it("allows custom storage, withdrawDelay, and onchain state TTL", () => {
    const storage = new InMemoryChannelStorage();
    const signer = buildAuthorizerSigner();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      withdrawDelay: 1800,
      onchainStateTtlMs: 45_000,
      receiverAuthorizerSigner: signer,
    });
    expect(server.getStorage()).toBe(storage);
    expect(server.getLockStorage()).toBe(storage);
    expect(server.getWithdrawDelay()).toBe(1800);
    expect(server.getOnchainStateTtlMs()).toBe(45_000);
    expect(server.getReceiverAuthorizerSigner()).toBe(signer);
  });

  it("uses a separate in-memory lock store when storage has no lock methods", () => {
    const inner = new InMemoryChannelStorage();
    const storage: ChannelStorage = {
      get: channelId => inner.get(channelId),
      list: () => inner.list(),
      updateChannel: (channelId, update) => inner.updateChannel(channelId, update),
    };
    const server = new BatchSettlementEvmScheme(RECEIVER, { storage });
    expect(server.getStorage()).toBe(storage);
    expect(server.getLockStorage()).not.toBe(storage);
    expect(server.getLockStorage()).toBeInstanceOf(InMemoryChannelStorage);
  });

  it("does not construct a local lock store in facilitator-managed mode", () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      storage,
    });
    expect(server.getStorage()).toBe(storage);
    expect(server.getLockStorage()).toBeUndefined();
  });
});

describe("BatchSettlementEvmScheme — parsePrice", () => {
  const server = new BatchSettlementEvmScheme(RECEIVER);

  it("converts $ strings to USDC base units on Base Sepolia", async () => {
    const result = await server.parsePrice("$0.10", NETWORK);
    expect(result.amount).toBe("100000");
    expect(result.asset).toBe(ASSET_BASE_SEPOLIA);
  });

  it("converts plain decimal strings", async () => {
    const result = await server.parsePrice("0.50", NETWORK);
    expect(result.amount).toBe("500000");
  });

  it("converts numeric prices", async () => {
    const result = await server.parsePrice(1, NETWORK);
    expect(result.amount).toBe("1000000");
  });

  it("returns AssetAmount as-is when an explicit asset is provided", async () => {
    const result = await server.parsePrice(
      {
        amount: "12345",
        asset: "0x1111111111111111111111111111111111111111",
        extra: { foo: "bar" },
      },
      NETWORK,
    );
    expect(result.amount).toBe("12345");
    expect(result.asset).toBe("0x1111111111111111111111111111111111111111");
    expect(result.extra).toEqual({ foo: "bar" });
  });

  it("throws when AssetAmount is missing the asset address", async () => {
    await expect(server.parsePrice({ amount: "100" } as never, NETWORK)).rejects.toThrow(
      /Asset address must be specified/,
    );
  });

  it("throws on invalid money strings", async () => {
    await expect(server.parsePrice("not-a-price!", NETWORK)).rejects.toThrow(
      /Invalid money format/,
    );
  });

  it("uses a registered custom money parser when it returns a result", async () => {
    const server2 = new BatchSettlementEvmScheme(RECEIVER);
    server2.registerMoneyParser(async (amount, network) => {
      if (network === NETWORK) {
        return {
          amount: (amount * 1_000_000_000_000_000_000).toString(),
          asset: "0x2222222222222222222222222222222222222222",
          extra: {},
        };
      }
      return null;
    });
    const result = await server2.parsePrice("1", NETWORK);
    expect(result.amount).toBe("1000000000000000000");
    expect(result.asset).toBe("0x2222222222222222222222222222222222222222");
  });

  it("falls back to default conversion when custom parser returns null", async () => {
    const server2 = new BatchSettlementEvmScheme(RECEIVER);
    server2.registerMoneyParser(async () => null);
    const result = await server2.parsePrice("1", NETWORK);
    expect(result.amount).toBe("1000000");
  });

  it("sets assetTransferMethod from the registry for permit2 tokens priced with $ strings", async () => {
    // Igra mainnet: permit2 without EIP-2612 — name/version omitted, assetTransferMethod set.
    const result = await server.parsePrice("$1.00", "eip155:38833" as Network);
    expect(result.extra?.assetTransferMethod).toBe("permit2");
    expect(result.extra?.name).toBeUndefined();
    expect(result.extra?.version).toBeUndefined();
  });

  it("keeps name/version for permit2 tokens that support EIP-2612", async () => {
    // MegaETH mainnet MegaUSD: permit2 + EIP-2612 — name/version retained for gasless permit.
    const result = await server.parsePrice("$1.00", "eip155:4326" as Network);
    expect(result.extra?.assetTransferMethod).toBe("permit2");
    expect(result.extra?.name).toBe("MegaUSD");
    expect(result.extra?.version).toBe("1");
  });
});

describe("BatchSettlementEvmScheme — enhancePaymentRequirements", () => {
  const baseReqs = makeRequirements();

  it("injects withdrawDelay, facilitator receiverAuthorizer, and passes through name/version", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, { withdrawDelay: 1800 });
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({ extra: { name: "USDC", version: "2" } }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.extra?.withdrawDelay).toBe(1800);
    expect(enhanced.extra?.receiverAuthorizer).toBe(RECEIVER_AUTHORIZER);
    expect(enhanced.extra?.minDeposit).toBe("10000");
    expect(enhanced.extra?.name).toBe("USDC");
    expect(enhanced.extra?.version).toBe("2");
  });

  it("does not throw for a network absent from the default-asset registry when asset is explicit", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, { withdrawDelay: 1800 });
    const unlistedNetwork = "eip155:56" as Network;
    const explicitAsset = "0x2222222222222222222222222222222222222222";
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({
        network: unlistedNetwork,
        asset: explicitAsset,
        extra: { name: "USD Coin", version: "2" },
      }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: unlistedNetwork,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.asset).toBe(explicitAsset);
    expect(enhanced.extra?.name).toBe("USD Coin");
    expect(enhanced.extra?.version).toBe("2");
    expect(enhanced.extra?.receiverAuthorizer).toBe(RECEIVER_AUTHORIZER);
    expect(enhanced.extra?.withdrawDelay).toBe(1800);
  });

  it("throws when neither server nor facilitator provides receiverAuthorizer", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    await expect(
      server.enhancePaymentRequirements(
        baseReqs,
        { x402Version: 2, scheme: "batch-settlement", network: NETWORK },
        [],
      ),
    ).rejects.toThrow(/receiverAuthorizer/);
  });

  it("propagates receiver-authorizer from configured signer", async () => {
    const signer = buildAuthorizerSigner();
    const server = new BatchSettlementEvmScheme(RECEIVER, { receiverAuthorizerSigner: signer });
    const enhanced = await server.enhancePaymentRequirements(
      baseReqs,
      { x402Version: 2, scheme: "batch-settlement", network: NETWORK },
      [],
    );
    expect(enhanced.extra?.receiverAuthorizer).toBe(signer.address);
  });

  it("falls back to receiverAuthorizer from supportedKind.extra when no signer is configured", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      baseReqs,
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: "0xabcdefABCDef0000000000000000000000000001" },
      },
      [],
    );
    expect(enhanced.extra?.receiverAuthorizer).toBe("0xaBCDEFABcdEf0000000000000000000000000001");
  });

  it("preserves existing extra entries", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({ extra: { custom: "yes" } }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );
    expect(enhanced.extra?.custom).toBe("yes");
  });

  it("preserves explicit assetTransferMethod from payment requirements", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({ extra: { assetTransferMethod: "permit2" } }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.extra?.assetTransferMethod).toBe("permit2");
  });

  it("defaults extra.minDeposit to 10x amount", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({ amount: "2500" }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.extra?.minDeposit).toBe("25000");
  });

  it("converts route extra.minDeposit Money on default assets", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({
        amount: "1000",
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, minDeposit: "$1" },
      }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.extra?.minDeposit).toBe("1000000");
  });

  it("uses request amount when it exceeds route extra.minDeposit Money", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({
        amount: "2000000",
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, minDeposit: "$1" },
      }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.extra?.minDeposit).toBe("2000000");
  });

  it("accepts route extra.minDeposit atomic strings for any asset", async () => {
    const customAsset = "0x00000000000000000000000000000000000000aa" as `0x${string}`;
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements({
        amount: "1000",
        asset: customAsset,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, minDeposit: "5000000" },
      }),
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: NETWORK,
        extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
      },
      [],
    );

    expect(enhanced.extra?.minDeposit).toBe("5000000");
  });

  it("rejects route extra.minDeposit Money for non-default assets", async () => {
    const customAsset = "0x00000000000000000000000000000000000000aa" as `0x${string}`;
    const server = new BatchSettlementEvmScheme(RECEIVER);

    await expect(
      server.enhancePaymentRequirements(
        makeRequirements({
          amount: "1000",
          asset: customAsset,
          extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, minDeposit: "$1" },
        }),
        {
          x402Version: 2,
          scheme: "batch-settlement",
          network: NETWORK,
          extra: { receiverAuthorizer: RECEIVER_AUTHORIZER },
        },
        [],
      ),
    ).rejects.toThrow(/only supported for default assets/);
  });
});

describe("BatchSettlementEvmScheme — createChannelManager", () => {
  it("uses the network's default asset when no token is given", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const manager = server.createChannelManager({} as FacilitatorClient, NETWORK);
    expect(manager).toBeInstanceOf(BatchSettlementChannelManager);
  });

  it("throws for a network absent from the default-asset registry when no token is given", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    expect(() =>
      server.createChannelManager({} as FacilitatorClient, "eip155:56" as Network),
    ).toThrow(/No default asset configured/);
  });

  it("uses an explicit token for a network absent from the default-asset registry", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const explicitToken = "0x2222222222222222222222222222222222222222" as `0x${string}`;
    const manager = server.createChannelManager(
      {} as FacilitatorClient,
      "eip155:56" as Network,
      explicitToken,
    );
    expect(manager).toBeInstanceOf(BatchSettlementChannelManager);
  });
});

describe("BatchSettlementEvmScheme — validateFacilitatorSupport", () => {
  const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

  function supportedKind(extra?: Record<string, unknown>) {
    return { x402Version: 2, scheme: "batch-settlement", network: NETWORK, extra };
  }

  it("returns a problem when no signer and the facilitator advertises no receiverAuthorizer", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const problem = server.validateFacilitatorSupport(NETWORK, supportedKind(), []);
    expect(problem).toMatch(/receiverAuthorizer/);
  });

  it("returns a problem when no signer and the facilitator advertises a zero receiverAuthorizer", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const problem = server.validateFacilitatorSupport(
      NETWORK,
      supportedKind({ receiverAuthorizer: ZERO_ADDRESS }),
      [],
    );
    expect(problem).toMatch(/receiverAuthorizer/);
  });

  it("returns void when the server has its own receiver-authorizer signer", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      receiverAuthorizerSigner: buildAuthorizerSigner(),
    });
    expect(server.validateFacilitatorSupport(NETWORK, supportedKind(), [])).toBeUndefined();
  });

  it("returns void when the facilitator advertises a valid receiverAuthorizer", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const problem = server.validateFacilitatorSupport(
      NETWORK,
      supportedKind({ receiverAuthorizer: RECEIVER_AUTHORIZER }),
      [],
    );
    expect(problem).toBeUndefined();
  });
});

describe("BatchSettlementEvmScheme — onBeforeVerify", () => {
  let server: BatchSettlementEvmScheme;
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("rejects a client-supplied pendingId before taking the admission lock", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildVoucherPayload(channelId, "2000", config);
    (paymentPayload.payload as { pendingId?: string }).pendingId = "0xclient";
    const acquireSpy = vi.spyOn(lockStorage(server), "acquire");

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toMatchObject({
      abort: true,
      reason: Errors.ErrUnexpectedPendingId,
    });
    expect(acquireSpy).not.toHaveBeenCalled();
  });

  it.each([
    { field: "cancel", value: true },
    { field: "cancelAction", value: "rollback" },
    { field: "cancelAuthorizerSignature", value: "0xdeadbeef" },
    { field: "cancelCommitStamp", value: "1" },
  ])(
    "rejects a client-supplied $field before taking the admission lock",
    async ({ field, value }) => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const paymentPayload = buildVoucherPayload(channelId, "2000", config);
      (paymentPayload.payload as Record<string, unknown>)[field] = value;
      const acquireSpy = vi.spyOn(lockStorage(server), "acquire");

      const result = await server.schemeHooks.onBeforeVerify!({
        paymentPayload,
        requirements: makeRequirements({ amount: "1000" }),
      } as never);

      expect(result).toMatchObject({
        abort: true,
        reason: Errors.ErrUnexpectedCancel,
      });
      expect(acquireSpy).not.toHaveBeenCalled();
    },
  );

  it("does nothing when payload is not a batch-settlement cumulative payload", async () => {
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: {
        x402Version: 2,
        accepted: makeRequirements(),
        payload: { type: "other" },
      },
      requirements: makeRequirements(),
    } as never);
    expect(result).toBeUndefined();
  });

  it("does not reject deposits below minDeposit when enforcement is disabled", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const requirements = makeRequirements({
      amount: "1000",
      extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, minDeposit: "10000" },
    });
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "5000", "1000"),
      requirements,
    } as never);
    expect(result).toBeUndefined();
  });

  it("rejects deposits below minDeposit when enforcement is enabled", async () => {
    const enforcingServer = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      enforceMinDeposit: true,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const requirements = makeRequirements({
      amount: "1000",
      extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, minDeposit: "10000" },
    });

    const belowMin = await enforcingServer.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "5000", "1000"),
      requirements,
    } as never);
    expect(belowMin).toMatchObject({
      abort: true,
      reason: Errors.ErrDepositBelowMinDeposit,
    });

    const atMin = await enforcingServer.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements,
    } as never);
    expect(atMin).toBeUndefined();
  });

  it("enforces the default 10x minDeposit hint when extra.minDeposit is omitted", async () => {
    const enforcingServer = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      enforceMinDeposit: true,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const requirements = makeRequirements({ amount: "1000" });

    const belowDefault = await enforcingServer.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "5000", "1000"),
      requirements,
    } as never);
    expect(belowDefault).toMatchObject({
      abort: true,
      reason: Errors.ErrDepositBelowMinDeposit,
    });
  });

  it("does nothing when no channel record is stored yet", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "1000", config),
      requirements: makeRequirements(),
    } as never);
    expect(result).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(true);
  });

  it("fails closed when reading the channel snapshot throws", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    vi.spyOn(storage, "get").mockRejectedValueOnce(new Error("storage unavailable"));

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toMatchObject({
      abort: true,
      reason: Errors.ErrVerificationStateUnavailable,
    });
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("does nothing when client cumulative matches expected", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: 123,
      lastRequestTimestamp: 0,
    });

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);
    expect(result).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(true);
  });

  it("locally verifies a fresh EOA-authorized voucher", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 2,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    const paymentPayload = await buildSignedVoucherPayload(channelId, "2000", config);
    const requirements = makeRequirements({ amount: "1000" });
    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload,
      requirements,
    } as never)) as unknown as { skip: true; result: VerifyResponse };

    expect(result?.skip).toBe(true);
    expect(result.result).toMatchObject({
      isValid: true,
      payer: PAYER,
      extra: {
        channelId,
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "2",
      },
    });
    expect(await storage.isHeld(channelId)).toBe(true);

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: result.result,
    } as never);
    expect(await storage.isHeld(channelId)).toBe(true);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("1000");
  });

  it("falls through to facilitator verification when a withdrawal is pending despite fresh onchain state", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 1234,
      refundNonce: 2,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(true);
  });

  it("does not refresh onchain sync time after a local voucher verify", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const onchainSyncedAt = Date.now() - 1_000;
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt,
      lastRequestTimestamp: 0,
    });

    const paymentPayload = await buildSignedVoucherPayload(channelId, "2000", config);
    const verifyResult = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as unknown as { skip: true; result: VerifyResponse };

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
      result: verifyResult.result,
    } as never);

    expect((await storage.get(channelId))?.onchainSyncedAt).toBe(onchainSyncedAt);
  });

  it("falls through to facilitator verification when mirrored onchain state is stale", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: Date.now() - server.getOnchainStateTtlMs() - 1,
      lastRequestTimestamp: 0,
    });

    const paymentPayload = await buildSignedVoucherPayload(channelId, "2000", config);
    const requirements = makeRequirements({ amount: "1000" });
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload,
      requirements,
    } as never);

    expect(result).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(true);

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: {
        isValid: true,
        payer: PAYER,
        extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
      } as VerifyResponse,
    } as never);
    expect(await storage.isHeld(channelId)).toBe(true);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("1000");
  });

  it("falls through to facilitator verification for EIP-1271 vouchers", async () => {
    const config = buildChannelConfig({
      payerAuthorizer: "0x0000000000000000000000000000000000000000",
    });
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toBeUndefined();
  });

  it("rejects a locally invalid voucher signature without facilitator verification", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const acquire = vi.spyOn(storage, "acquire");

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };

    expect(result).toMatchObject({
      abort: true,
      reason: Errors.ErrInvalidVoucherSignature,
    });
    expect(acquire).not.toHaveBeenCalled();
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("rejects locally when the voucher cumulative amount exceeds balance", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "1500",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as unknown as { skip: true; result: VerifyResponse };

    expect(result?.skip).toBe(true);
    expect(result.result.invalidReason).toBe(Errors.ErrCumulativeExceedsBalance);
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("rejects locally when the voucher cumulative amount is already claimed", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "2000",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as unknown as { skip: true; result: VerifyResponse };

    expect(result?.skip).toBe(true);
    expect(result.result.invalidReason).toBe(Errors.ErrCumulativeAmountBelowClaimed);
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("does not abort initial deposit payloads with no server channel state", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1500"),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toBeUndefined();
  });

  it("accepts a deposit payload whose maxClaimable equals chargedCumulativeAmount plus amount", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: 123,
      lastRequestTimestamp: 0,
    });

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "2000"),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toBeUndefined();
  });

  it("aborts a deposit payload whose maxClaimable does not match chargedCumulativeAmount plus amount", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: 123,
      lastRequestTimestamp: 0,
    });

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1500"),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrCumulativeAmountMismatch);
  });

  it("does nothing for a refund voucher when no channel record exists (defers to facilitator for on-chain recovery)", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildRefundPayload(channelId, "0", config),
      requirements: makeRequirements({ amount: "0" }),
    } as never);

    expect(result).toBeUndefined();
  });

  it("accepts a zero-charge refund voucher whose maxClaimable equals chargedCumulativeAmount", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1500",
      signedMaxClaimable: "1500",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildRefundPayload(channelId, "1500", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);

    expect(result).toBeUndefined();
  });

  it("aborts a refund voucher whose maxClaimable does not match chargedCumulativeAmount", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1500",
      signedMaxClaimable: "1500",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildRefundPayload(channelId, "2500", config),
      requirements: makeRequirements({ amount: "0" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrCumulativeAmountMismatch);
  });

  it("aborts with cumulative_amount_mismatch when client cumulative is wrong", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const reqs = makeRequirements({ amount: "1000" });
    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "500", config),
      requirements: reqs,
    } as never)) as {
      abort: true;
      reason: string;
    };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrCumulativeAmountMismatch);
    expect(reqs.extra?.chargedCumulativeAmount).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("adds channel state to corrective payment-required accepts via fallback storage read", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const requirements = [makeRequirements({ amount: "1000" })];
    await server.enrichPaymentRequiredResponse({
      requirements,
      paymentPayload: buildVoucherPayload(channelId, "500", config),
      resourceInfo: { url: "https://example.com" },
      error: Errors.ErrCumulativeAmountMismatch,
      paymentRequiredResponse: {
        x402Version: 2,
        resource: { url: "https://example.com" },
        accepts: requirements,
      },
    });

    expect(requirements[0].extra.channelState).toMatchObject({
      channelId,
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: "0",
      chargedCumulativeAmount: "1000",
    });
    expect(requirements[0].extra.voucherState).toMatchObject({
      signedMaxClaimable: "1000",
      signature: "0xabcd",
    });
  });

  it("adds channel state to corrective payment-required accepts for deposit mismatches", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const requirements = [makeRequirements({ amount: "1000" })];
    await server.enrichPaymentRequiredResponse({
      requirements,
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1500"),
      resourceInfo: { url: "https://example.com" },
      error: Errors.ErrCumulativeAmountMismatch,
      paymentRequiredResponse: {
        x402Version: 2,
        resource: { url: "https://example.com" },
        accepts: requirements,
      },
    });

    expect(requirements[0].extra.channelState).toMatchObject({
      channelId,
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: "0",
      chargedCumulativeAmount: "1000",
    });
    expect(requirements[0].extra.voucherState).toMatchObject({
      signedMaxClaimable: "1000",
      signature: "0xabcd",
    });
  });

  it("soft-fails corrective enrich when the claimed channel id is malformed", async () => {
    const config = buildChannelConfig();
    const getSpy = vi.spyOn(storage, "get");
    const requirements = [makeRequirements({ amount: "1000" })];

    await expect(
      server.enrichPaymentRequiredResponse({
        requirements,
        paymentPayload: buildVoucherPayload("../../../etc/passwd", "500", config),
        resourceInfo: { url: "https://example.com" },
        error: Errors.ErrCumulativeAmountMismatch,
        paymentRequiredResponse: {
          x402Version: 2,
          resource: { url: "https://example.com" },
          accepts: requirements,
        },
      }),
    ).resolves.toBeUndefined();

    expect(requirements[0].extra.channelState).toBeUndefined();
    expect(requirements[0].extra.voucherState).toBeUndefined();
    expect(getSpy).not.toHaveBeenCalled();
  });

  it("reuses the mismatch channel snapshot for corrective payment-required accepts", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const countingStorage = new CountingChannelStorage();
    const snapshotServer = new BatchSettlementEvmScheme(RECEIVER, { storage: countingStorage });
    const channel: Channel = {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    };
    await storeChannel(countingStorage, channelId, channel);

    const paymentPayload = await buildSignedVoucherPayload(channelId, "500", config);
    const result = (await snapshotServer.schemeHooks.onBeforeVerify!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as {
      abort: true;
      reason: string;
    };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrCumulativeAmountMismatch);
    expect(countingStorage.getCalls).toHaveLength(1);

    await deleteChannel(countingStorage, channelId);
    const requirements = [makeRequirements({ amount: "1000" })];
    await snapshotServer.enrichPaymentRequiredResponse({
      requirements,
      paymentPayload,
      resourceInfo: { url: "https://example.com" },
      error: Errors.ErrCumulativeAmountMismatch,
      paymentRequiredResponse: {
        x402Version: 2,
        resource: { url: "https://example.com" },
        accepts: requirements,
      },
    });

    expect(requirements[0].extra.channelState).toMatchObject({
      channelId,
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: "0",
      chargedCumulativeAmount: "1000",
    });
    expect(requirements[0].extra.voucherState).toMatchObject({
      signedMaxClaimable: "1000",
      signature: "0xabcd",
    });
    expect(countingStorage.getCalls).toHaveLength(1);

    const laterRequirements = [makeRequirements({ amount: "1000" })];
    await snapshotServer.enrichPaymentRequiredResponse({
      requirements: laterRequirements,
      paymentPayload,
      resourceInfo: { url: "https://example.com" },
      error: Errors.ErrCumulativeAmountMismatch,
      paymentRequiredResponse: {
        x402Version: 2,
        resource: { url: "https://example.com" },
        accepts: laterRequirements,
      },
    });

    expect(laterRequirements[0].extra.channelState).toBeUndefined();
    expect(countingStorage.getCalls).toHaveLength(2);
  });

  it("rejects a concurrent same-channel reservation as busy in before-verify", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    await reservePending(
      server,
      buildVoucherPayload(channelId, "1000", config),
      makeRequirements({ amount: "1000" }),
    );

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrChannelBusy);
  });

  it("replaces an expired admission lock in before-verify", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await storage.acquire(channelId, "expired", 1);
    await new Promise(resolve => setTimeout(resolve, 5));

    const payload = await buildSignedVoucherPayload(channelId, "1000", config);
    await runBeforeVerify(server, payload, makeRequirements({ amount: "1000" }));

    expect(await storage.isHeld(channelId, "expired")).toBe(false);
    expect(await storage.isHeld(channelId)).toBe(true);
  });

  it("clamps admission-lock TTL to 5s–600s from maxTimeoutSeconds", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const acquire = vi.spyOn(storage, "acquire").mockResolvedValue(true);
    const payload = await buildSignedVoucherPayload(channelId, "1000", config);

    await runBeforeVerify(
      server,
      payload,
      makeRequirements({ amount: "1000", maxTimeoutSeconds: 3600 }),
    );
    expect(acquire).toHaveBeenLastCalledWith(channelId, expect.any(String), 600_000);

    await runBeforeVerify(
      server,
      payload,
      makeRequirements({ amount: "1000", maxTimeoutSeconds: 0 }),
    );
    expect(acquire).toHaveBeenLastCalledWith(channelId, expect.any(String), 5_000);
  });

  it("never acquires on a cheap bind or EOA signature reject", async () => {
    const config = buildChannelConfig();
    const acquire = vi.spyOn(storage, "acquire");
    const otherId =
      "0x0000000000000000000000000000000000000000000000000000000000000001" as `0x${string}`;

    const bindResult = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildVoucherPayload(otherId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };
    expect(bindResult).toMatchObject({
      abort: true,
      reason: Errors.ErrChannelIdMismatch,
    });

    const sigResult = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildVoucherPayload(computeChannelId(config), "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };
    expect(sigResult).toMatchObject({
      abort: true,
      reason: Errors.ErrInvalidVoucherSignature,
    });

    expect(acquire).not.toHaveBeenCalled();
  });
});

describe("BatchSettlementEvmScheme — two-phase reservation (security)", () => {
  let server: BatchSettlementEvmScheme;
  let storage: InMemoryChannelStorage;
  const validResult = {
    isValid: true,
    payer: PAYER,
    extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
  } as VerifyResponse;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("aborts a first-seen non-canonical channel id before any storage access", async () => {
    const config = buildChannelConfig();
    const traversalId = "../../../etc/passwd";

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildVoucherPayload(traversalId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrInvalidChannelId);
    expect(await storage.list()).toEqual([]);
  });

  it("aborts a channel id that does not match its channel config", async () => {
    const config = buildChannelConfig();
    const otherId =
      "0x0000000000000000000000000000000000000000000000000000000000000001" as `0x${string}`;

    const result = (await server.schemeHooks.onBeforeVerify!({
      paymentPayload: buildVoucherPayload(otherId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrChannelIdMismatch);
    expect(await storage.list()).toEqual([]);
  });

  it("leaves storage byte-for-byte unchanged when facilitator verification fails", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const stored: Channel = {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: 123,
      lastRequestTimestamp: 7,
    };
    await storeChannel(storage, channelId, stored);
    const before = JSON.stringify(await storage.get(channelId));

    const payload = await buildSignedVoucherPayload(channelId, "2000", config);
    await runBeforeVerify(server, payload, makeRequirements({ amount: "1000" }));
    await server.schemeHooks.onAfterVerify!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        isValid: false,
        invalidReason: Errors.ErrInvalidVoucherSignature,
      } as VerifyResponse,
    } as never);

    expect(JSON.stringify(await storage.get(channelId))).toBe(before);
  });

  describe("pending withdrawal", () => {
    const pendingWithdrawAt = 1_700_000_000;
    const pendingExtra = {
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: pendingWithdrawAt,
      refundNonce: "0",
    };

    async function seedStored(channelId: string, config: ChannelConfig): Promise<void> {
      await storeChannel(storage, channelId, {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "1000",
        signedMaxClaimable: "1000",
        signature: "0xabcd",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 7,
      });
    }

    it.each([
      [
        "voucher rejected by the facilitator",
        "voucher",
        { isValid: false, invalidReason: Errors.ErrWithdrawalPending, extra: pendingExtra },
        false,
      ],
      [
        "voucher admitted by the facilitator",
        "voucher",
        { isValid: true, payer: PAYER, extra: pendingExtra },
        true,
      ],
      [
        "deposit admitted by the facilitator",
        "deposit",
        { isValid: true, payer: PAYER, extra: pendingExtra },
        true,
      ],
    ] as const)(
      "%s mirrors withdrawRequestedAt and releases the lock",
      async (_name, kind, result, wantAbort) => {
        const config = buildChannelConfig();
        const channelId = computeChannelId(config);
        await seedStored(channelId, config);
        const payload =
          kind === "voucher"
            ? await buildSignedVoucherPayload(channelId, "2000", config)
            : buildDepositPayload(channelId, config, "10000", "2000");
        const requirements = makeRequirements({ amount: "1000" });
        expect(await runBeforeVerify(server, payload, requirements)).toBeUndefined();

        const directive = await server.schemeHooks.onAfterVerify!({
          paymentPayload: payload,
          requirements,
          result: result as VerifyResponse,
        } as never);

        if (wantAbort) {
          expect(directive).toMatchObject({ abort: true, reason: Errors.ErrWithdrawalPending });
        } else {
          expect(directive).toBeUndefined();
        }
        expect(await storage.get(channelId)).toMatchObject({
          withdrawRequestedAt: pendingWithdrawAt,
          chargedCumulativeAmount: "1000",
        });
        expect(await storage.isHeld(channelId)).toBe(false);
      },
    );

    it("mirrors withdrawRequestedAt when a deposit settle fails with ErrWithdrawalPending", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      await seedStored(channelId, config);
      const payload = buildDepositPayload(channelId, config, "10000", "2000");
      const requirements = makeRequirements({ amount: "1000" });
      expect(await runBeforeVerify(server, payload, requirements)).toBeUndefined();

      await server.schemeHooks.onSettleFailure!({
        paymentPayload: payload,
        requirements,
        error: new Error(Errors.ErrWithdrawalPending),
        result: {
          success: false,
          errorReason: Errors.ErrWithdrawalPending,
          transaction: "",
          network: NETWORK,
          extra: { channelState: pendingExtra },
        } as SettleResponse,
      } as never);

      expect(await storage.get(channelId)).toMatchObject({
        withdrawRequestedAt: pendingWithdrawAt,
        chargedCumulativeAmount: "1000",
      });
      expect(await storage.isHeld(channelId)).toBe(false);
    });

    it("mirrors withdrawRequestedAt from a SettleError when result is absent", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      await seedStored(channelId, config);
      const payload = buildDepositPayload(channelId, config, "10000", "2000");
      const requirements = makeRequirements({ amount: "1000" });
      expect(await runBeforeVerify(server, payload, requirements)).toBeUndefined();

      await server.schemeHooks.onSettleFailure!({
        paymentPayload: payload,
        requirements,
        error: new SettleError(400, {
          success: false,
          errorReason: Errors.ErrWithdrawalPending,
          transaction: "",
          network: NETWORK,
          extra: { channelState: pendingExtra },
        }),
      } as never);

      const stored = await storage.get(channelId);
      expect(stored?.withdrawRequestedAt).toBe(pendingWithdrawAt);
      expect(stored?.onchainSyncedAt).toBeGreaterThan(0);
      expect(await storage.isHeld(channelId)).toBe(false);
    });

    it("clears withdrawRequestedAt on a fresh verify after finalizeWithdraw and ignores stale verifies", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      await storage.updateChannel(channelId, () => ({
        channelId,
        channelConfig: config,
        network: NETWORK,
        chargedCumulativeAmount: "1000",
        signedMaxClaimable: "1000",
        signature: "0xsig",
        balance: "10000",
        totalClaimed: "1000",
        withdrawRequestedAt: pendingWithdrawAt,
        refundNonce: 0,
        onchainSyncedAt: Date.now() - 10_000,
        lastRequestTimestamp: 0,
      }));
      const requirements = makeRequirements({ amount: "1000" });
      const payload = await buildSignedVoucherPayload(channelId, "2000", config);
      expect(await runBeforeVerify(server, payload, requirements)).toBeUndefined();
      expect(
        await server.schemeHooks.onAfterVerify!({
          paymentPayload: payload,
          requirements,
          result: {
            isValid: true,
            payer: PAYER,
            extra: {
              channelId,
              balance: "10000",
              totalClaimed: "1000",
              withdrawRequestedAt: 0,
              refundNonce: "0",
            },
          } as VerifyResponse,
        }),
      ).toBeUndefined();
      expect(
        await server.schemeHooks.onBeforeSettle!({ paymentPayload: payload, requirements }),
      ).toMatchObject({ skip: true });
      expect((await storage.get(channelId))?.withdrawRequestedAt).toBe(0);

      // Expire cache so the second verify goes remote, mirror a new pending withdrawal
      // while it is in flight, and confirm the stale verify does not clear it.
      await storage.updateChannel(channelId, ch => (ch ? { ...ch, onchainSyncedAt: 1 } : ch));
      const payload2 = await buildSignedVoucherPayload(channelId, "3000", config);
      expect(await runBeforeVerify(server, payload2, requirements)).toBeUndefined();
      await new Promise(resolve => setTimeout(resolve, 2));
      await raiseWithdrawRequestedAt(storage, channelId, pendingWithdrawAt + 10);
      expect(
        await server.schemeHooks.onAfterVerify!({
          paymentPayload: payload2,
          requirements,
          result: {
            isValid: true,
            payer: PAYER,
            extra: {
              channelId,
              balance: "10000",
              totalClaimed: "1000",
              withdrawRequestedAt: 0,
              refundNonce: "0",
            },
          } as VerifyResponse,
        }),
      ).toBeUndefined();
      expect(
        await server.schemeHooks.onBeforeSettle!({ paymentPayload: payload2, requirements }),
      ).toMatchObject({ skip: true });
      expect((await storage.get(channelId))?.withdrawRequestedAt).toBe(pendingWithdrawAt + 10);
    });

    it("does not clobber a resync that landed while remote verify was in flight", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      await seedStored(channelId, config);
      const payload = await buildSignedVoucherPayload(channelId, "2000", config);
      const requirements = makeRequirements({ amount: "1000" });
      expect(await runBeforeVerify(server, payload, requirements)).toBeUndefined();

      // Simulate a concurrent syncUnclaimableChannel (e.g. after finalizeWithdraw,
      // refundNonce unchanged) updating storage while remote /verify is in flight.
      const resyncedAt = Date.now() + 10;
      await storage.updateChannel(channelId, current =>
        current ? { ...current, balance: "1000", onchainSyncedAt: resyncedAt } : current,
      );

      expect(
        await server.schemeHooks.onAfterVerify!({
          paymentPayload: payload,
          requirements,
          result: {
            isValid: true,
            payer: PAYER,
            extra: {
              channelId,
              balance: "10000",
              totalClaimed: "0",
              withdrawRequestedAt: 0,
              refundNonce: "0",
            },
          } as VerifyResponse,
        } as never),
      ).toBeUndefined();

      const settleRes = await server.schemeHooks.onBeforeSettle!({
        paymentPayload: payload,
        requirements,
      } as never);
      expect(settleRes).toMatchObject({
        abort: true,
        reason: Errors.ErrCumulativeExceedsBalance,
      });
      expect(await storage.get(channelId)).toMatchObject({
        balance: "1000",
        chargedCumulativeAmount: "1000",
      });
    });

    it("still admits a refund while a withdrawal is pending", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const payload = buildRefundPayload(channelId, "0", config);
      const requirements = makeRequirements({ amount: "0" });
      await runBeforeVerify(server, payload, requirements);

      const directive = await server.schemeHooks.onAfterVerify!({
        paymentPayload: payload,
        requirements,
        result: { isValid: true, payer: PAYER, extra: pendingExtra } as VerifyResponse,
      } as never);

      expect(directive).toMatchObject({ skipHandler: true });
      expect(server.readRequestContext(payload)?.channelSnapshot?.withdrawRequestedAt).toBe(
        pendingWithdrawAt,
      );
    });
  });

  it("clears a committed reservation when a later extension aborts verification", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    const facilitator = {
      verify: vi.fn().mockResolvedValue(validResult),
      settle: vi.fn(),
      getSupported: vi.fn(),
    } as unknown as FacilitatorClient;
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, server);
    resourceServer.registerExtension({
      key: "abort-after-reserve",
      hooks: {
        onAfterVerify: async () => ({
          abort: true,
          reason: "extension_rejected",
        }),
      },
    });

    const result = await resourceServer.verifyPayment(paymentPayload, requirements, {
      "abort-after-reserve": {},
    });

    expect(result).toMatchObject({
      isValid: false,
      invalidReason: "extension_rejected",
    });
    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("lets exactly one of two concurrent requests reserve; the other aborts busy", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const first = await buildSignedVoucherPayload(channelId, "1000", config);
    const second = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });

    const firstResult = await runBeforeVerify(server, first, requirements);
    const secondResult = (await runBeforeVerify(server, second, requirements)) as {
      abort: true;
      reason: string;
    };

    expect(firstResult).toBeUndefined();
    expect(secondResult?.abort).toBe(true);
    expect(secondResult?.reason).toBe(Errors.ErrChannelBusy);
    expect(await storage.isHeld(channelId)).toBe(true);

    await server.schemeHooks.onAfterVerify!({
      paymentPayload: first,
      requirements,
      result: validResult,
    } as never);
  });

  it("aborts a stale voucher at BeforeVerify Get under the lock and does not leave a hold", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const result = (await runBeforeVerify(
      server,
      await buildSignedVoucherPayload(channelId, "1000", config),
      makeRequirements({ amount: "1000" }),
    )) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrCumulativeAmountMismatch);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("1000");
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("lets both handlers run when the lock store throws; one charge wins", async () => {
    const lockStorage: ChannelLockStorage = {
      acquire: async () => {
        throw new Error("lock down");
      },
      release: async () => {
        throw new Error("lock down");
      },
      isHeld: async () => {
        throw new Error("lock down");
      },
    };
    const optimisticStorage = new InMemoryChannelStorage();
    const optimisticServer = new BatchSettlementEvmScheme(RECEIVER, {
      storage: optimisticStorage,
      lockStorage,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(optimisticStorage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const first = await buildSignedVoucherPayload(channelId, "1000", config);
    const second = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    await runBeforeVerify(optimisticServer, first, requirements);
    await runBeforeVerify(optimisticServer, second, requirements);
    await optimisticServer.schemeHooks.onAfterVerify!({
      paymentPayload: first,
      requirements,
      result: validResult,
    } as never);
    await optimisticServer.schemeHooks.onAfterVerify!({
      paymentPayload: second,
      requirements,
      result: validResult,
    } as never);

    const results = await Promise.all([
      optimisticServer.schemeHooks.onBeforeSettle!({
        paymentPayload: first,
        requirements,
      } as never),
      optimisticServer.schemeHooks.onBeforeSettle!({
        paymentPayload: second,
        requirements,
      } as never),
    ]);

    expect(results.filter(result => result && "skip" in result && result.skip)).toHaveLength(1);
    expect(results.filter(result => result && "abort" in result && result.abort)).toHaveLength(1);
    expect((await optimisticStorage.get(channelId))?.chargedCumulativeAmount).toBe("1000");
  });
});

describe("BatchSettlementEvmScheme — lock-store implementation errors", () => {
  function lockStorageThrowingOnIsHeld(err: Error): ChannelLockStorage {
    return {
      acquire: async () => true,
      release: async () => undefined,
      isHeld: async () => {
        throw err;
      },
    };
  }

  it("rejects refund enrich when isHeld throws a TypeError", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new TypeError("corrupt hold")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const payload = buildRefundPayload(channelId, "500", config);
    await reservePending(scheme, payload, makeRequirements({ amount: "0" }));

    await expect(
      scheme.enrichSettlementPayload({
        paymentPayload: payload,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(TypeError);
  });

  it("still enriches a refund when isHeld throws a store I/O error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new Error("lock down")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const payload = buildRefundPayload(channelId, "500", config);
    await reservePending(scheme, payload, makeRequirements({ amount: "0" }));

    const enrichment = await scheme.enrichSettlementPayload({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(enrichment?.refundNonce).toBe("0");
  });

  it("aborts deposit afterSettle when isHeld throws a TypeError", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new TypeError("corrupt hold")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const outcome = await settleAbort(scheme, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);
    expect(outcome).toEqual({ abort: true, reason: Errors.ErrVoucherStoreUnavailable });
  });

  it("does not resurrect a voucher row from snapshot when isHeld throws a store I/O error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new Error("lock down")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    scheme.mergeRequestContext(payload, {
      channelId,
      pendingId: "self",
      reservationCommitted: true,
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "0",
        signedMaxClaimable: "0",
        signature: "0x",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      },
    });

    const result = (await scheme.schemeHooks.onBeforeSettle!({
      paymentPayload: payload,
      requirements,
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrMissingChannel);
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("rejects refund enrich from snapshot alone when isHeld throws a store I/O error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new Error("lock down")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildRefundPayload(channelId, "500", config);
    scheme.mergeRequestContext(payload, {
      channelId,
      pendingId: "self",
      reservationCommitted: true,
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "500",
        signedMaxClaimable: "500",
        signature: "0xdeadbeef",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      },
    });

    await expect(
      scheme.enrichSettlementPayload({
        paymentPayload: payload,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrMissingChannel);
  });

  it("does not resurrect a refund row from snapshot when isHeld throws a store I/O error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new Error("lock down")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildRefundPayload(channelId, "500", config);
    scheme.mergeRequestContext(payload, {
      channelId,
      pendingId: "self",
      reservationCommitted: true,
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "500",
        signedMaxClaimable: "500",
        signature: "0xdeadbeef",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      },
    });

    await expect(
      scheme.schemeHooks.onAfterSettle!({
        paymentPayload: payload,
        requirements: makeRequirements({ amount: "0" }),
        result: {
          success: true,
          transaction: "0xref",
          network: NETWORK,
          payer: PAYER,
          extra: {
            channelState: {
              channelId,
              balance: "8000",
              totalClaimed: "500",
              withdrawRequestedAt: 0,
              refundNonce: "1",
            },
          },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow(Errors.ErrChannelBusy);
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("aborts MissingChannel without resurrecting a deposit row when isHeld throws a store I/O error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new Error("lock down")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildDepositPayload(channelId, config, "10000", "1000");
    scheme.mergeRequestContext(payload, {
      channelId,
      pendingId: "self",
      reservationCommitted: true,
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "0",
        signedMaxClaimable: "0",
        signature: "0x",
        balance: "0",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      },
    });

    const depositAbort = await settleAbort(scheme, {
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);
    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrMissingChannel });
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("still charges a deposit afterSettle when isHeld throws a store I/O error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: lockStorageThrowingOnIsHeld(new Error("lock down")),
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    await scheme.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("1000");
  });

  it("fails beforeVerify closed when acquire throws a TypeError", async () => {
    const lockStorage: ChannelLockStorage = {
      acquire: async () => {
        throw new TypeError("broken acquire");
      },
      release: async () => undefined,
      isHeld: async () => false,
    };
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, { storage, lockStorage });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });

    await expect(runBeforeVerify(scheme, payload, requirements)).resolves.toMatchObject({
      abort: true,
      reason: Errors.ErrVerificationStateUnavailable,
    });
    expect(scheme.readRequestContext(payload)).toBeUndefined();
  });

  it("fails beforeVerify closed when acquire throws a SyntaxError", async () => {
    const lockStorage: ChannelLockStorage = {
      acquire: async () => {
        throw new SyntaxError("corrupt hold");
      },
      release: async () => undefined,
      isHeld: async () => false,
    };
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, { storage, lockStorage });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);

    await expect(
      runBeforeVerify(
        scheme,
        await buildSignedVoucherPayload(channelId, "1000", config),
        makeRequirements({ amount: "1000" }),
      ),
    ).resolves.toMatchObject({ abort: true, reason: Errors.ErrVerificationStateUnavailable });
  });

  it("rejects releasePendingRequest when release throws a TypeError", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, { storage });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildVoucherPayload(channelId, "1000", config);
    await reservePending(scheme, payload, makeRequirements({ amount: "1000" }));
    vi.spyOn(storage, "release").mockRejectedValueOnce(new TypeError("broken release"));

    await expect(scheme.releasePendingRequest(payload)).rejects.toThrow(TypeError);
    expect(scheme.readRequestContext(payload)?.reservationCommitted).toBe(true);
  });
});

describe("BatchSettlementEvmScheme — fail-closed through x402ResourceServer", () => {
  const validResult = {
    isValid: true,
    payer: PAYER,
    extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
  } as VerifyResponse;

  const depositSettleResult = (channelId: string): SettleResponse =>
    ({
      success: true,
      transaction: "0xdeposittx",
      network: NETWORK,
      payer: PAYER,
      extra: {
        channelState: {
          channelId,
          balance: "10000",
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "0",
        },
      },
    }) as SettleResponse;

  function buildResourceServer(scheme: BatchSettlementEvmScheme, facilitator: FacilitatorClient) {
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);
    return resourceServer;
  }

  function mockFacilitator(settleResult?: SettleResponse): FacilitatorClient {
    return {
      verify: vi.fn().mockResolvedValue(validResult),
      settle: vi.fn().mockResolvedValue(settleResult),
      getSupported: vi.fn(),
    } as unknown as FacilitatorClient;
  }

  async function seedChannel(
    storage: InMemoryChannelStorage,
    channelId: string,
    config: ChannelConfig,
    chargedCumulativeAmount: string,
  ): Promise<void> {
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount,
      signedMaxClaimable: chargedCumulativeAmount,
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
  }

  it("does not reach facilitator verify when lock acquire throws an implementation error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: {
        acquire: async () => {
          throw new SyntaxError("corrupt hold");
        },
        release: async () => undefined,
        isHeld: async () => false,
      },
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    // Durable offchain charges exceed onchain totalClaimed; a stale voucher must not be admitted.
    await seedChannel(storage, channelId, config, "5000");
    const facilitator = mockFacilitator();
    const resourceServer = buildResourceServer(scheme, facilitator);
    const payload = await buildSignedVoucherPayload(channelId, "1000", config);

    const result = await resourceServer.verifyPayment(
      payload,
      makeRequirements({ amount: "1000" }),
    );

    expect(result).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrVerificationStateUnavailable,
    });
    expect(facilitator.verify).not.toHaveBeenCalled();
    expect(scheme.readRequestContext(payload)).toBeUndefined();
  });

  it("fails verification closed when the stored channel row is corrupt and a lock is held", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, { storage });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await seedChannel(storage, channelId, config, "not-a-number");
    const facilitator = mockFacilitator();
    const resourceServer = buildResourceServer(scheme, facilitator);
    const payload = await buildSignedVoucherPayload(channelId, "1000", config);

    const result = await resourceServer.verifyPayment(
      payload,
      makeRequirements({ amount: "1000" }),
    );

    expect(result).toMatchObject({
      isValid: false,
      invalidReason: Errors.ErrVerificationStateUnavailable,
    });
    expect(facilitator.verify).not.toHaveBeenCalled();
    expect(await storage.isHeld(channelId)).toBe(false);
    expect(scheme.readRequestContext(payload)).toBeUndefined();
  });

  it("fails a deposit settle closed when persisting the charge throws an implementation error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, { storage });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await seedChannel(storage, channelId, config, "0");
    vi.spyOn(storage, "updateChannel").mockRejectedValueOnce(new TypeError("corrupt hold"));
    const resourceServer = buildResourceServer(
      scheme,
      mockFacilitator(depositSettleResult(channelId)),
    );

    const result = await resourceServer.settlePayment(
      buildDepositPayload(channelId, config, "10000", "1000"),
      makeRequirements({ amount: "1000" }),
    );

    expect(result).toMatchObject({
      success: false,
      errorReason: Errors.ErrVoucherStoreUnavailable,
      transaction: "0xdeposittx",
    });
    expect(isAfterSettleAborted(result)).toBe(true);
  });

  it("fails a deposit settle closed when the admission lock check throws an implementation error", async () => {
    const storage = new InMemoryChannelStorage();
    const scheme = new BatchSettlementEvmScheme(RECEIVER, {
      storage,
      lockStorage: {
        acquire: async () => true,
        release: async () => undefined,
        isHeld: async () => {
          throw new SyntaxError("corrupt hold");
        },
      },
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await seedChannel(storage, channelId, config, "0");
    const resourceServer = buildResourceServer(
      scheme,
      mockFacilitator(depositSettleResult(channelId)),
    );

    const result = await resourceServer.settlePayment(
      buildDepositPayload(channelId, config, "10000", "1000"),
      makeRequirements({ amount: "1000" }),
    );

    expect(result).toMatchObject({
      success: false,
      errorReason: Errors.ErrVoucherStoreUnavailable,
      transaction: "0xdeposittx",
    });
    expect(isAfterSettleAborted(result)).toBe(true);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("0");
  });
});

describe("BatchSettlementEvmScheme — upfront flow through x402ResourceServer", () => {
  let storage: InMemoryChannelStorage;
  let scheme: BatchSettlementEvmScheme;
  const config = buildChannelConfig();
  const channelId = computeChannelId(config);
  const requirements = makeRequirements({
    amount: "1000",
    extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, paymentFlow: "upfront" },
  });

  const verifyResult = {
    isValid: true,
    payer: PAYER,
    extra: { balance: "10000", totalClaimed: "0", withdrawRequestedAt: 0, refundNonce: "0" },
  } as VerifyResponse;

  const depositSettleResult = {
    success: true,
    transaction: "0xdeposittx",
    network: NETWORK,
    payer: PAYER,
    extra: {
      channelState: {
        channelId,
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "0",
      },
    },
  } as SettleResponse;

  function mockFacilitator(): FacilitatorClient {
    return {
      verify: vi.fn().mockResolvedValue(verifyResult),
      settle: vi.fn().mockResolvedValue(depositSettleResult),
      getSupported: vi.fn(),
    } as unknown as FacilitatorClient;
  }

  function upfront(payload: PaymentPayload): PaymentPayload {
    return { ...payload, accepted: requirements };
  }

  async function seedChannel(overrides: Partial<Channel> = {}): Promise<void> {
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xprior",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
      ...overrides,
    });
  }

  async function payBeforeHandler(
    resourceServer: x402ResourceServer,
    payload: PaymentPayload,
  ): Promise<SettleResponse> {
    const verified = await resourceServer.verifyPayment(payload, requirements);
    expect(verified.isValid).toBe(true);
    return resourceServer.settlePayment(
      payload,
      requirements,
      undefined,
      undefined,
      undefined,
      "before-handler",
    );
  }

  function cancelAfterHandler(
    resourceServer: x402ResourceServer,
    payload: PaymentPayload,
    reason: "handler_failed" | "handler_threw" = "handler_failed",
  ): Promise<SettleResponse | void> {
    return resourceServer
      .createPaymentCancellationDispatcher(payload, requirements, undefined, undefined, [
        "before-handler",
      ])
      .cancel({ reason });
  }

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    scheme = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("commits a locally verified voucher before the handler without facilitator calls", async () => {
    await seedChannel();
    const facilitator = mockFacilitator();
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);
    const payload = upfront(await buildSignedVoucherPayload(channelId, "2000", config));

    const result = await payBeforeHandler(resourceServer, payload);

    expect(result).toMatchObject({
      success: true,
      extra: { channelState: { chargedCumulativeAmount: "2000" }, chargedAmount: "1000" },
    });
    expect(facilitator.verify).not.toHaveBeenCalled();
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(await storage.get(channelId)).toMatchObject({ chargedCumulativeAmount: "2000" });
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("forces facilitator /verify for a voucher it cannot verify locally", async () => {
    await seedChannel({ onchainSyncedAt: undefined });
    const facilitator = mockFacilitator();
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);
    const payload = upfront(await buildSignedVoucherPayload(channelId, "2000", config));

    const result = await payBeforeHandler(resourceServer, payload);

    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(await storage.get(channelId)).toMatchObject({ chargedCumulativeAmount: "2000" });
  });

  it("forces facilitator /verify for a refund", async () => {
    await seedChannel();
    const facilitator = mockFacilitator();
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);

    const verified = await resourceServer.verifyPayment(
      upfront(buildRefundPayload(channelId, "1000", config)),
      requirements,
    );

    expect(facilitator.verify).toHaveBeenCalledTimes(1);
    expect(verified).toMatchObject({ isValid: true, skipHandler: expect.anything() });
  });

  it.each(["handler_failed", "handler_threw"] as const)(
    "rolls back the voucher charge on %s and returns a zero-charge receipt",
    async reason => {
      await seedChannel();
      const facilitator = mockFacilitator();
      const resourceServer = new x402ResourceServer(facilitator);
      resourceServer.register(NETWORK as Network, scheme);
      const payload = upfront(await buildSignedVoucherPayload(channelId, "2000", config));
      await payBeforeHandler(resourceServer, payload);

      const receipt = await cancelAfterHandler(resourceServer, payload, reason);

      expect(receipt).toEqual({
        success: true,
        payer: PAYER.toLowerCase(),
        transaction: "",
        network: NETWORK,
        amount: "",
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
            chargedCumulativeAmount: "1000",
          },
          chargedAmount: "0",
        },
      });
      expect(facilitator.settle).not.toHaveBeenCalled();
      expect(await storage.get(channelId)).toMatchObject({
        chargedCumulativeAmount: "1000",
        signedMaxClaimable: "2000",
        signature: (payload.payload as { voucher: { signature: string } }).voucher.signature,
      });
    },
  );

  it("rejects a replayed cancel and leaves the reverted row unchanged", async () => {
    await seedChannel();
    const resourceServer = new x402ResourceServer(mockFacilitator());
    resourceServer.register(NETWORK as Network, scheme);
    const payload = upfront(await buildSignedVoucherPayload(channelId, "2000", config));
    await payBeforeHandler(resourceServer, payload);
    await cancelAfterHandler(resourceServer, payload);
    const afterFirstCancel = await storage.get(channelId);

    const replay = await cancelAfterHandler(resourceServer, payload);

    expect(replay).toMatchObject({ success: false, errorReason: Errors.ErrChargeNotRevertible });
    expect(await storage.get(channelId)).toEqual(afterFirstCancel);
  });

  it.each([
    {
      name: "a later voucher advanced the channel",
      concurrent: {
        chargedCumulativeAmount: "3000",
        signedMaxClaimable: "3000",
        signature: "0xnext",
      },
    },
    {
      name: "onchain claims passed the pre-charge watermark",
      concurrent: { totalClaimed: "2000" },
    },
  ])("refuses to roll back once $name", async ({ concurrent }) => {
    await seedChannel();
    const resourceServer = new x402ResourceServer(mockFacilitator());
    resourceServer.register(NETWORK as Network, scheme);
    const payload = upfront(await buildSignedVoucherPayload(channelId, "2000", config));
    await payBeforeHandler(resourceServer, payload);
    await storage.updateChannel(channelId, current => ({ ...current!, ...concurrent }));
    const beforeCancel = await storage.get(channelId);

    const receipt = await cancelAfterHandler(resourceServer, payload);

    expect(receipt).toMatchObject({
      success: false,
      errorReason: Errors.ErrChargeNotRevertible,
      extra: {
        channelState: {
          channelId,
          chargedCumulativeAmount: beforeCancel!.chargedCumulativeAmount,
          totalClaimed: beforeCancel!.totalClaimed,
        },
        voucherState: {
          signedMaxClaimable: beforeCancel!.signedMaxClaimable,
          signature: beforeCancel!.signature,
        },
      },
    });
    expect(await storage.get(channelId)).toEqual(beforeCancel);
  });

  it("initializes a first deposit from the settled state and rolls its charge back on cancel", async () => {
    const facilitator = mockFacilitator();
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);
    const payload = upfront(buildDepositPayload(channelId, config, "10000", "1000"));

    const settled = await payBeforeHandler(resourceServer, payload);

    expect(facilitator.verify).not.toHaveBeenCalled();
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(settled).toMatchObject({
      success: true,
      transaction: "0xdeposittx",
      extra: { channelState: { chargedCumulativeAmount: "1000" }, chargedAmount: "1000" },
    });
    expect(await storage.get(channelId)).toMatchObject({
      chargedCumulativeAmount: "1000",
      totalClaimed: "0",
      balance: "10000",
    });
    expect(await storage.isHeld(channelId)).toBe(false);

    const receipt = await cancelAfterHandler(resourceServer, payload);

    // The scheme receipt leaves the deposit funds empty; core fills them from the before-handler settle.
    expect(receipt).toMatchObject({
      success: true,
      transaction: "",
      amount: "",
      extra: {
        channelState: { chargedCumulativeAmount: "0", balance: "10000" },
        chargedAmount: "0",
      },
    });
    expect(facilitator.settle).toHaveBeenCalledTimes(1);
    expect(await storage.get(channelId)).toMatchObject({
      chargedCumulativeAmount: "0",
      balance: "10000",
    });
    expect(resolveFailurePathSettlement(receipt, { result: settled })).toMatchObject({
      success: true,
      transaction: "0xdeposittx",
      amount: settled.amount,
      extra: { chargedAmount: "0" },
    });
  });

  it("aborts afterSettle when a cold upfront deposit has a mismatched maxClaimableAmount", async () => {
    const facilitator = mockFacilitator();
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);
    // totalClaimed is 0 and requirements.amount is 1000, but maxClaimableAmount is 5000.
    const payload = upfront(buildDepositPayload(channelId, config, "10000", "5000"));

    const verify = await resourceServer.verifyPayment(payload, requirements);
    expect(verify.isValid).toBe(true);
    const settled = await resourceServer.settlePayment(
      payload,
      requirements,
      undefined,
      undefined,
      undefined,
      "before-handler",
    );
    expect(settled.success).toBe(false);
    expect(settled.errorReason).toBe(Errors.ErrCumulativeAmountMismatch);
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("keeps cancel as lock cleanup only when nothing settled before the handler", async () => {
    await seedChannel();
    const facilitator = mockFacilitator();
    const resourceServer = new x402ResourceServer(facilitator);
    resourceServer.register(NETWORK as Network, scheme);
    const payload = upfront(await buildSignedVoucherPayload(channelId, "2000", config));
    await resourceServer.verifyPayment(payload, requirements);
    expect(await storage.isHeld(channelId)).toBe(true);

    const receipt = await resourceServer
      .createPaymentCancellationDispatcher(payload, requirements)
      .cancel({ reason: "settlement_preflight_failed" });

    expect(receipt).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(false);
    expect(await storage.get(channelId)).toMatchObject({ chargedCumulativeAmount: "1000" });
  });

  it("does not settle a refund cancel after the handler", () => {
    const payload = upfront(buildRefundPayload(channelId, "1000", config));

    expect(
      scheme.settleOnCancel({
        paymentPayload: payload,
        requirements,
        declaredExtensions: {},
        phase: "cancel",
        reason: "handler_failed",
        settledPhases: ["before-handler"],
      }),
    ).toBeUndefined();
  });
});

const CANCEL_PLAN_CHANNEL = {
  channelConfig: {
    payer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    payerAuthorizer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    receiver: "0x9876543210987654321098765432109876543210",
    receiverAuthorizer: "0x1111111111111111111111111111111111111111",
    token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    withdrawDelay: 900,
    salt: "0x0000000000000000000000000000000000000000000000000000000000000000",
  },
  voucher: {
    channelId: "0x1234",
    maxClaimableAmount: "1000",
    signature: "0xdeadbeef",
  },
};

const CANCEL_PLAN_PAYLOADS = {
  voucher: { type: "voucher", ...CANCEL_PLAN_CHANNEL },
  deposit: {
    type: "deposit",
    ...CANCEL_PLAN_CHANNEL,
    deposit: { amount: "10000", authorization: {} },
  },
  refund: { type: "refund", ...CANCEL_PLAN_CHANNEL },
  foreign: { type: "other" },
} as const;

type CancelPlanPayloadKind = keyof typeof CANCEL_PLAN_PAYLOADS;
type CancelReason = VerifiedPaymentCanceledContext["reason"];

function cancelContext(
  kind: CancelPlanPayloadKind,
  reason: CancelReason,
  settledPhases: VerifiedPaymentCanceledContext["settledPhases"],
): VerifiedPaymentCanceledContext {
  return {
    paymentPayload: {
      x402Version: 2,
      accepted: { scheme: "batch-settlement", network: NETWORK },
      payload: CANCEL_PLAN_PAYLOADS[kind],
    } as unknown as PaymentPayload,
    requirements: { scheme: "batch-settlement", network: NETWORK },
    phase: "cancel",
    reason,
    settledPhases,
  } as unknown as VerifiedPaymentCanceledContext;
}

describe("planCancel", () => {
  const none: CancelPlan = { kind: "none" };
  const release: CancelPlan = { kind: "release" };
  const rollback: CancelPlan = { kind: "rollback" };

  const cases: Array<{
    kind: CancelPlanPayloadKind;
    reason: CancelReason;
    phases: VerifiedPaymentCanceledContext["settledPhases"];
    expected: CancelPlan;
  }> = [];
  for (const reason of ["handler_failed", "handler_threw", "after_verify_aborted"] as const) {
    cases.push(
      { kind: "voucher", reason, phases: ["before-handler"], expected: rollback },
      { kind: "deposit", reason, phases: ["before-handler"], expected: rollback },
      { kind: "refund", reason, phases: ["before-handler"], expected: release },
      { kind: "voucher", reason, phases: [], expected: release },
      { kind: "deposit", reason, phases: [], expected: release },
      { kind: "refund", reason, phases: [], expected: release },
      { kind: "foreign", reason, phases: ["before-handler"], expected: none },
    );
  }
  for (const kind of ["voucher", "deposit", "refund"] as const) {
    cases.push({ kind, reason: "settlement_preflight_failed", phases: [], expected: release });
    // A preflight failure can follow a delivered handler, so it never rolls the charge back.
    cases.push({
      kind,
      reason: "settlement_preflight_failed",
      phases: ["before-handler"],
      expected: release,
    });
  }
  cases.push({
    kind: "foreign",
    reason: "settlement_preflight_failed",
    phases: [],
    expected: none,
  });

  it.each(cases)(
    "$kind payload, reason $reason, phases $phases -> $expected.kind",
    ({ kind, reason, phases, expected }) => {
      expect(planCancel(cancelContext(kind, reason, phases))).toEqual(expected);
    },
  );
});

describe("BatchSettlementEvmScheme — pending cleanup hooks", () => {
  let server: BatchSettlementEvmScheme;
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("does not update storage when facilitator verification returns invalid", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildDepositPayload(channelId, config, "10000", "1000");
    const updateSpy = vi.spyOn(storage, "updateChannel");
    await runBeforeVerify(server, payload, makeRequirements({ amount: "1000" }));

    await server.schemeHooks.onAfterVerify!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result: { isValid: false } as VerifyResponse,
    } as never);

    expect(await storage.get(channelId)).toBeUndefined();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("does not update storage when verification throws before reservation", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    await runBeforeVerify(server, payload, requirements);
    const updateSpy = vi.spyOn(storage, "updateChannel");

    await server.schemeHooks.onVerifyFailure!({
      paymentPayload: payload,
      requirements,
      declaredExtensions: {},
      error: new Error("facilitator unavailable"),
    } as never);

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("clears only its matching pending marker on verified-payment cancellation", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const payload = buildVoucherPayload(channelId, "1000", config);
    await reservePending(server, payload, makeRequirements({ amount: "1000" }));
    const firstPendingId = server.readRequestContext(payload)?.pendingId;
    expect(firstPendingId).toBeDefined();
    await storage.release(channelId, firstPendingId!);
    await storage.acquire(channelId, "newer", 60_000);

    await server.schemeHooks.onVerifiedPaymentCanceled!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      declaredExtensions: {},
      phase: "cancel",
      reason: "handler_failed",
      responseStatus: 500,
      settledPhases: [],
    } as never);

    expect(await storage.isHeld(channelId, "newer")).toBe(true);
    expect(await storage.isHeld(channelId, firstPendingId)).toBe(false);
  });

  it("releases the admission lock when settlement fails before reaching the facilitator", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildVoucherPayload(channelId, "1000", config);
    await reservePending(server, payload, makeRequirements({ amount: "1000" }));
    const pendingId = server.readRequestContext(payload)?.pendingId;
    expect(pendingId).toBeDefined();
    expect(await storage.isHeld(channelId, pendingId)).toBe(true);

    await server.schemeHooks.onVerifiedPaymentCanceled!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      declaredExtensions: {},
      phase: "cancel",
      reason: "settlement_preflight_failed",
      error: new Error("enrichment failed"),
      settledPhases: [],
    } as never);

    expect(await storage.isHeld(channelId, pendingId)).toBe(false);
    expect(server.readRequestContext(payload)).toBeUndefined();
  });

  it("ignores lock-store errors when releasing a reservation", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildVoucherPayload(channelId, "1000", config);
    await reservePending(server, payload, makeRequirements({ amount: "1000" }));
    vi.spyOn(storage, "release").mockRejectedValueOnce(new Error("lock down"));

    await server.releasePendingRequest(payload);

    expect(server.readRequestContext(payload)?.reservationCommitted).toBe(false);
  });

  it("clears a pending marker on verify and settle failures", async () => {
    const config = buildChannelConfig();
    const verifyChannelId = computeChannelId(config);
    const verifyPayload = buildVoucherPayload(verifyChannelId, "1000", config);
    await reservePending(server, verifyPayload, makeRequirements({ amount: "1000" }));

    await server.schemeHooks.onVerifyFailure!({
      paymentPayload: verifyPayload,
      requirements: makeRequirements({ amount: "1000" }),
      declaredExtensions: {},
      error: new Error("verify failed"),
    } as never);
    expect(await storage.isHeld(verifyChannelId)).toBe(false);

    const settleConfig = buildChannelConfig({
      salt: "0x00000000000000000000000000000000000000000000000000000000000000aa",
    });
    const settleChannelId = computeChannelId(settleConfig);
    const settlePayload = buildVoucherPayload(settleChannelId, "1000", settleConfig);
    await storeChannel(storage, settleChannelId, {
      channelId: settleChannelId,
      channelConfig: settleConfig,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await reservePending(server, settlePayload, makeRequirements({ amount: "1000" }));

    await server.schemeHooks.onSettleFailure!({
      paymentPayload: settlePayload,
      requirements: makeRequirements({ amount: "1000" }),
      declaredExtensions: {},
      error: new Error("settle failed"),
    } as never);
    expect(await storage.isHeld(settleChannelId)).toBe(false);
  });
});

describe("BatchSettlementEvmScheme — onAfterVerify", () => {
  let server: BatchSettlementEvmScheme;
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("fails closed when request context is missing", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);

    const result = await server.schemeHooks.onAfterVerify!({
      paymentPayload: buildVoucherPayload(channelId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        isValid: true,
        payer: PAYER,
        extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
      } as VerifyResponse,
    } as never);

    expect(result).toMatchObject({
      abort: true,
      reason: Errors.ErrVerificationStateUnavailable,
    });
  });

  it("continues when lock acquire throws", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    vi.spyOn(storage, "acquire").mockRejectedValueOnce(new Error("lock unavailable"));

    const before = await runBeforeVerify(server, paymentPayload, requirements);
    expect(before).toBeUndefined();

    const result = await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: {
        isValid: true,
        payer: PAYER,
        extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
      } as VerifyResponse,
    } as never);

    expect(result).toBeUndefined();
    expect(await storage.get(channelId)).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("does not persist a channel record from a deposit payload after verify", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildDepositPayload(channelId, config, "10000", "1000");
    const requirements = makeRequirements({ amount: "1000" });
    await runBeforeVerify(server, paymentPayload, requirements);
    const result: VerifyResponse = {
      isValid: true,
      payer: PAYER,
      extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
    } as VerifyResponse;

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result,
    } as never);

    expect(await storage.get(channelId)).toBeUndefined();
    expect(await storage.isHeld(channelId)).toBe(true);
    expect(server.readRequestContext(paymentPayload)?.channelSnapshot?.balance).toBe("10000");
    expect(server.readRequestContext(paymentPayload)?.channelSnapshot?.network).toBe(NETWORK);
  });

  it("does not create channel record when result.isValid is false", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await server.schemeHooks.onAfterVerify!({
      paymentPayload: buildVoucherPayload(channelId, "1000", config),
      requirements: makeRequirements(),
      result: { isValid: false } as VerifyResponse,
    } as never);
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("returns a skipHandler directive for a refund voucher", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildRefundPayload(channelId, "0", config);
    const requirements = makeRequirements({ amount: "0" });
    await runBeforeVerify(server, paymentPayload, requirements);
    const result: VerifyResponse = {
      isValid: true,
      payer: PAYER,
      extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
    } as VerifyResponse;

    const directive = await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result,
    } as never);

    expect(directive).toBeDefined();
    expect(directive!.skipHandler).toBe(true);
    expect(directive!.response?.contentType).toBe("application/json");
    expect((directive!.response?.body as { message: string }).message).toBe("Refund acknowledged");
    expect((directive!.response?.body as { channelId: string }).channelId).toBe(channelId);
  });

  it("does not return a skipHandler directive for a non-refund voucher", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    await runBeforeVerify(server, paymentPayload, requirements);
    const result: VerifyResponse = {
      isValid: true,
      payer: PAYER,
      extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
    } as VerifyResponse;

    const directive = await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result,
    } as never);

    expect(directive).toBeUndefined();
  });

  describe("charge baseline when no local channel record exists", () => {
    const afterVerify = (
      paymentPayload: PaymentPayload,
      requirements: PaymentRequirements,
      extra: Record<string, unknown>,
    ) =>
      server.schemeHooks.onAfterVerify!({
        paymentPayload,
        requirements,
        result: { isValid: true, payer: PAYER, extra } as VerifyResponse,
      } as never) as Promise<{ abort?: true; reason?: string } | undefined>;

    it("uses the onchain totalClaimed as the charged baseline", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const payload = await buildSignedVoucherPayload(channelId, "6000", config);
      const requirements = makeRequirements({ amount: "1000" });
      await runBeforeVerify(server, payload, requirements);

      const result = await afterVerify(payload, requirements, {
        balance: "10000",
        totalClaimed: "5000",
        refundNonce: "0",
      });

      expect(result).toBeUndefined();
      expect(server.readRequestContext(payload)?.channelSnapshot?.chargedCumulativeAmount).toBe(
        "5000",
      );
      expect(await storage.get(channelId)).toBeUndefined();
    });

    it("rejects a voucher advancing by less than the price above the onchain totalClaimed", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const payload = await buildSignedVoucherPayload(channelId, "5001", config);
      const requirements = makeRequirements({ amount: "1000" });
      expect(await runBeforeVerifyResult(payload, requirements)).toBeUndefined();

      const result = await afterVerify(payload, requirements, {
        balance: "10000",
        totalClaimed: "5000",
        withdrawRequestedAt: 0,
        refundNonce: "2",
      });

      expect(result).toMatchObject({ abort: true, reason: Errors.ErrCumulativeAmountMismatch });
      expect(await storage.get(channelId)).toBeUndefined();

      const corrective = server.takeChannelSnapshot(payload);
      expect(corrective?.chargedCumulativeAmount).toBe("5000");
      expect(corrective?.totalClaimed).toBe("5000");
      expect(corrective?.balance).toBe("10000");
      expect(corrective?.refundNonce).toBe(2);
      expect(corrective?.network).toBe(NETWORK);
    });

    it("rejects a deposit advancing by less than the price above the onchain totalClaimed", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const payload = buildDepositPayload(channelId, config, "2", "5001");
      const requirements = makeRequirements({ amount: "1000" });
      await runBeforeVerify(server, payload, requirements);

      const result = await afterVerify(payload, requirements, {
        balance: "10000",
        totalClaimed: "5000",
        refundNonce: "0",
      });

      expect(result).toMatchObject({ abort: true, reason: Errors.ErrCumulativeAmountMismatch });
      expect(await storage.get(channelId)).toBeUndefined();
    });

    it("recovers a refund voucher baseline from the onchain totalClaimed", async () => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const payload = buildRefundPayload(channelId, "5000", config);
      const requirements = makeRequirements({ amount: "0" });
      await runBeforeVerify(server, payload, requirements);

      const result = await afterVerify(payload, requirements, {
        balance: "10000",
        totalClaimed: "5000",
        refundNonce: "0",
      });

      expect(result).toMatchObject({ skipHandler: true });
      expect(server.readRequestContext(payload)?.channelSnapshot?.chargedCumulativeAmount).toBe(
        "5000",
      );
      expect(await storage.get(channelId)).toBeUndefined();
    });

    it.each([
      ["absent", undefined],
      ["non-numeric", "abc"],
      ["negative", "-1"],
    ])("fails closed when the facilitator totalClaimed is %s", async (_label, totalClaimed) => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      const payload = buildVoucherPayload(channelId, "1000", config);
      const requirements = makeRequirements({ amount: "1000" });
      await runBeforeVerify(server, payload, requirements);

      const result = await afterVerify(payload, requirements, {
        balance: "10000",
        ...(totalClaimed === undefined ? {} : { totalClaimed }),
        refundNonce: "0",
      });

      expect(result).toMatchObject({ abort: true, reason: Errors.ErrVerificationStateUnavailable });
      expect(await storage.get(channelId)).toBeUndefined();
    });

    /** Runs onBeforeVerify and returns its directive. */
    async function runBeforeVerifyResult(
      paymentPayload: PaymentPayload,
      requirements: PaymentRequirements,
    ): Promise<unknown> {
      return server.schemeHooks.onBeforeVerify!({ paymentPayload, requirements } as never);
    }
  });
});

describe("BatchSettlementEvmScheme — onBeforeSettle", () => {
  let server: BatchSettlementEvmScheme;
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("aborts a voucher payload when no channel record exists", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildVoucherPayload(channelId, "1000", config);
    server.mergeRequestContext(paymentPayload, {
      channelId,
      pendingId: "pending-without-lock",
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "0",
        signedMaxClaimable: "1000",
        signature: "0xdeadbeef",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      },
    });
    const result = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { abort: true; reason: string };
    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrMissingChannel);
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("aborts a voucher settle that has no verify context", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const result = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload: buildVoucherPayload(channelId, "100", config),
      requirements: makeRequirements({ amount: "100" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrChannelBusy);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("0");
  });

  it("does not charge a voucher a second time when settle is repeated", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "100000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const paymentPayload = await buildSignedVoucherPayload(channelId, "10000", config);
    const verified = makeRequirements({ amount: "10000" });
    expect(await runBeforeVerify(server, paymentPayload, verified)).toBeUndefined();
    expect(
      await server.schemeHooks.onAfterVerify!({
        paymentPayload,
        requirements: verified,
        result: {
          isValid: true,
          payer: PAYER,
          extra: { balance: "100000", totalClaimed: "0", refundNonce: "0" },
        } as VerifyResponse,
      } as never),
    ).toBeUndefined();

    const settleRequirements = makeRequirements({ amount: "700" });
    const first = await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements: settleRequirements,
    } as never);
    expect(first).toMatchObject({ skip: true });
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("700");

    const repeat = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements: settleRequirements,
    } as never)) as { abort: true; reason: string };
    expect(repeat?.abort).toBe(true);
    expect(repeat?.reason).toBe(Errors.ErrChannelBusy);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("700");
  });

  it("aborts when the stored charge moved after verify", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const paymentPayload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    expect(await runBeforeVerify(server, paymentPayload, requirements)).toBeUndefined();
    expect(
      await server.schemeHooks.onAfterVerify!({
        paymentPayload,
        requirements,
        result: {
          isValid: true,
          payer: PAYER,
          extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
        } as VerifyResponse,
      } as never),
    ).toBeUndefined();

    await storage.updateChannel(channelId, current =>
      current ? { ...current, chargedCumulativeAmount: "500" } : current,
    );

    const result = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements: makeRequirements({ amount: "100" }),
    } as never)) as { abort: true; reason: string };

    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrCumulativeAmountMismatch);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("500");
  });

  it("upserts and charges a first-seen channel at settle", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = await buildSignedVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({ amount: "1000" });
    await runBeforeVerify(server, paymentPayload, requirements);
    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: {
        isValid: true,
        payer: PAYER,
        extra: { balance: "10000", totalClaimed: "0", refundNonce: "0" },
      } as VerifyResponse,
    } as never);

    expect(await storage.get(channelId)).toBeUndefined();

    const result = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements,
    } as never)) as { skip: true; result: SettleResponse };

    expect(result?.skip).toBe(true);
    const created = await storage.get(channelId);
    expect(created?.chargedCumulativeAmount).toBe("1000");
    expect(created?.balance).toBe("10000");
    expect(created?.network).toBe(NETWORK);
    expect(created?.onchainSyncedAt).toBeGreaterThan(0);
    expect(await storage.isHeld(channelId)).toBe(false);
    expect(server.readRequestContext(paymentPayload)).toBeUndefined();
  });

  it("enriches refund from verify snapshot without a pre-enrich durable write", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "182800",
      signedMaxClaimable: "182800",
      signature: "0xlastpaymentsig",
      balance: "227000",
      totalClaimed: "173700",
      withdrawRequestedAt: 0,
      refundNonce: 5,
      lastRequestTimestamp: 0,
    });

    const paymentPayload = buildRefundPayload(channelId, "182800", config);
    const requirements = makeRequirements({ amount: "0" });
    await runBeforeVerify(server, paymentPayload, requirements);
    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: {
        isValid: true,
        payer: PAYER,
        extra: { balance: "227000", totalClaimed: "173700", refundNonce: "5" },
      } as VerifyResponse,
    } as never);

    expect((await storage.get(channelId))?.signature).toBe("0xlastpaymentsig");

    const enrichment = await server.enrichSettlementPayload({
      paymentPayload,
      requirements,
    } as never);

    expect(enrichment?.amount).toBe("44200");
    expect((await storage.get(channelId))?.signature).toBe("0xlastpaymentsig");
  });

  it("aborts when charged exceeds the signed cap", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "900",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const paymentPayload = buildVoucherPayload(channelId, "950", config);
    await reservePending(server, paymentPayload, makeRequirements({ amount: "50" }));

    const result = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements: makeRequirements({ amount: "500" }),
    } as never)) as { abort: true; reason: string };
    expect(result?.abort).toBe(true);
    expect(result?.reason).toBe(Errors.ErrChargeExceedsSignedCumulative);
  });

  it("returns skip+result for a normal voucher and updates channel record", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: 123,
      lastRequestTimestamp: 0,
    });

    const paymentPayload = buildVoucherPayload(channelId, "1000", config);
    await reservePending(server, paymentPayload, makeRequirements({ amount: "1000" }));

    const result = (await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
    } as never)) as { skip: true; result: SettleResponse };

    expect(result?.skip).toBe(true);
    expect(result?.result.success).toBe(true);
    expect(Object.keys(result?.result ?? {}).slice(0, 5)).toEqual([
      "success",
      "payer",
      "transaction",
      "network",
      "amount",
    ]);
    expect(result?.result.amount).toBe("");
    expect(result?.result.extra?.chargedAmount).toBe("1000");
    expect(result?.result.extra?.channelState).toMatchObject({
      channelId,
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: "0",
      chargedCumulativeAmount: "1000",
    });

    const updated = await storage.get(channelId);
    expect(updated?.network).toBe(NETWORK);
    expect(updated?.chargedCumulativeAmount).toBe("1000");
    expect(updated?.signedMaxClaimable).toBe("1000");
    expect(updated?.onchainSyncedAt).toBeGreaterThan(123);
    expect(server.readRequestContext(paymentPayload)).toBeUndefined();
  });

  it("enriches a zero-charge refund voucher into a full refundWithSignature payload", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 1,
      lastRequestTimestamp: 0,
    });

    const payload = buildRefundPayload(channelId, "500", config);
    await reservePending(server, payload, makeRequirements({ amount: "0" }));
    const ret = await server.schemeHooks.onBeforeSettle!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(ret).toBeUndefined();

    const enrichment = await server.enrichSettlementPayload({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(enrichment?.amount).toBe("9500");
    expect(enrichment?.refundNonce).toBe("1");
  });

  it("recovers a refund voucher channel record from facilitator extras when local state was lost", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);

    expect(await storage.get(channelId)).toBeUndefined();

    const refundPayload = buildRefundPayload(channelId, "1500", config);
    await runBeforeVerify(server, refundPayload, makeRequirements({ amount: "0" }));

    const verifyResult: VerifyResponse = {
      isValid: true,
      payer: PAYER,
      extra: { balance: "10000", totalClaimed: "1500", refundNonce: "3" },
    } as VerifyResponse;
    await server.schemeHooks.onAfterVerify!({
      paymentPayload: refundPayload,
      requirements: makeRequirements({ amount: "0" }),
      result: verifyResult,
    } as never);
    expect(await storage.get(channelId)).toBeUndefined();
    const recovered = server.readRequestContext(refundPayload)?.channelSnapshot;
    expect(recovered).toBeDefined();
    expect(recovered?.balance).toBe("10000");
    expect(recovered?.totalClaimed).toBe("1500");
    expect(recovered?.chargedCumulativeAmount).toBe("1500");
    expect(recovered?.refundNonce).toBe(3);

    const settleRet = await server.schemeHooks.onBeforeSettle!({
      paymentPayload: refundPayload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(settleRet).toBeUndefined();
    expect(await storage.get(channelId)).toBeUndefined();

    const enrichment = await server.enrichSettlementPayload({
      paymentPayload: refundPayload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(enrichment?.amount).toBe("8500");
    expect(enrichment?.refundNonce).toBe("3");
  });

  it("aborts a recovered refund voucher with refund_no_balance when channel is fully drained", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);

    const verifyResult: VerifyResponse = {
      isValid: true,
      payer: PAYER,
      extra: { balance: "61800", totalClaimed: "61800", refundNonce: "1" },
    } as VerifyResponse;
    const settlePayload = buildRefundPayload(channelId, "61800", config);
    await runBeforeVerify(server, settlePayload, makeRequirements({ amount: "0" }));
    await server.schemeHooks.onAfterVerify!({
      paymentPayload: settlePayload,
      requirements: makeRequirements({ amount: "0" }),
      result: verifyResult,
    } as never);

    const ret = await server.schemeHooks.onBeforeSettle!({
      paymentPayload: settlePayload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(ret).toBeUndefined();

    await expect(
      server.enrichSettlementPayload({
        paymentPayload: settlePayload,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrRefundNoBalance);
  });

  it("honors refund amount on a partial refund payload", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const payload = buildRefundPayload(channelId, "500", config, "1000");
    await reservePending(server, payload, makeRequirements({ amount: "0" }));

    const ret = await server.schemeHooks.onBeforeSettle!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(ret).toBeUndefined();

    const enrichment = await server.enrichSettlementPayload({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "0" }),
    } as never);
    expect(enrichment?.amount).toBeUndefined();
    expect(enrichment?.refundNonce).toBe("0");
  });

  it("rejects a refund enrich when another request holds the lock", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await storage.acquire(channelId, "other", 60_000);

    await expect(
      server.enrichSettlementPayload({
        paymentPayload: buildRefundPayload(channelId, "500", config),
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrChannelBusy);
  });

  it("rejects a refund enrich when no channel row or snapshot exists", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await expect(
      server.enrichSettlementPayload({
        paymentPayload: buildRefundPayload(channelId, "500", config),
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrMissingChannel);
  });

  it("rejects a refund enrich whose voucher signature does not match the verify snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const payload = buildRefundPayload(channelId, "500", config);
    await reservePending(server, payload, makeRequirements({ amount: "0" }));

    await expect(
      server.enrichSettlementPayload({
        paymentPayload: payload,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrInvalidVoucherSignature);
  });

  it("rejects a refund whose channelId does not match channelConfig", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildRefundPayload(("0x" + "11".repeat(32)) as `0x${string}`, "500", config);
    await reservePending(server, payload, makeRequirements({ amount: "0" }));
    await expect(
      server.enrichSettlementPayload({
        paymentPayload: payload,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(/refund channelId does not match/);
    expect(channelId).toMatch(/^0x/);
  });

  it("rejects a non-integer or zero refund amount", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "500",
      signedMaxClaimable: "500",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const invalid = buildRefundPayload(channelId, "500", config, "1.5");
    await reservePending(server, invalid, makeRequirements({ amount: "0" }));
    await expect(
      server.enrichSettlementPayload({
        paymentPayload: invalid,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrRefundAmountInvalid);
    await server.clearPendingRequest(invalid);

    const zero = buildRefundPayload(channelId, "500", config, "0");
    await reservePending(server, zero, makeRequirements({ amount: "0" }));
    await expect(
      server.enrichSettlementPayload({
        paymentPayload: zero,
        requirements: makeRequirements({ amount: "0" }),
      } as never),
    ).rejects.toThrow(Errors.ErrRefundAmountInvalid);
  });
});

describe("BatchSettlementEvmScheme — onAfterSettle", () => {
  let server: BatchSettlementEvmScheme;
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
  });

  it("updates channel record and exposes deposit response enrichment", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildDepositPayload(channelId, config, "10000", "1000");
    await reservePending(server, payload, makeRequirements({ amount: "1000" }));
    const result: SettleResponse = {
      success: true,
      transaction: "0xtx",
      network: NETWORK,
      payer: PAYER,
      extra: {
        channelState: {
          channelId,
          balance: "10000",
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "0",
        },
      },
    } as SettleResponse;

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.chargedCumulativeAmount).toBe("1000");
    expect(channel?.balance).toBe("10000");
    expect(channel?.onchainSyncedAt).toBeGreaterThan(0);
    expect((result.extra as Record<string, string>).chargedCumulativeAmount).toBeUndefined();

    const enrichment = await server.enrichSettlementResponse({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result,
    } as never);
    expect(enrichment).toEqual({
      channelState: {
        chargedCumulativeAmount: "1000",
      },
      chargedAmount: "1000",
    });
  });

  it("deletes channel record and exposes refund response enrichment after a full refund", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const channel: Channel = {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    };
    await storeChannel(storage, channelId, channel);

    const refundPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: {
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: channelId as `0x${string}`,
          maxClaimableAmount: "1000",
          signature: "0xabcd",
        },
        amount: "9000",
        refundNonce: "0",
        claims: [
          {
            voucher: { channel: config, maxClaimableAmount: "1000" },
            signature: "0xabcd" as `0x${string}`,
            totalClaimed: "1000",
          },
        ],
      } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;
    await reservePending(server, refundPayload, makeRequirements({ amount: "0" }));
    server.rememberChannelSnapshot(refundPayload, channel);

    const result: SettleResponse = {
      success: true,
      transaction: "0xref",
      network: NETWORK,
      payer: PAYER,
      extra: {
        channelState: {
          channelId,
          balance: "1000",
          totalClaimed: "1000",
          withdrawRequestedAt: 0,
          refundNonce: "1",
        },
      },
    } as SettleResponse;

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: refundPayload,
      requirements: makeRequirements(),
      result,
    } as never);

    expect(await storage.get(channelId)).toBeUndefined();
    expect((result.extra as Record<string, unknown>).refund).toBeUndefined();

    const enrichment = await server.enrichSettlementResponse({
      paymentPayload: refundPayload,
      requirements: makeRequirements(),
      result,
    } as never);
    expect(enrichment).toEqual({
      channelState: {
        chargedCumulativeAmount: "1000",
      },
    });
  });

  it("retains channel record and increments refundNonce on a partial refundWithSignature", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const channel: Channel = {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 2,
      lastRequestTimestamp: 0,
    };
    await storeChannel(storage, channelId, channel);

    const refundPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: {
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: channelId as `0x${string}`,
          maxClaimableAmount: "1000",
          signature: "0xabcd",
        },
        amount: "2000",
        refundNonce: "2",
        claims: [
          {
            voucher: { channel: config, maxClaimableAmount: "1000" },
            signature: "0xabcd" as `0x${string}`,
            totalClaimed: "1000",
          },
        ],
      } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;
    await reservePending(server, refundPayload, makeRequirements({ amount: "0" }));
    server.rememberChannelSnapshot(refundPayload, channel);

    const result: SettleResponse = {
      success: true,
      transaction: "0xref",
      network: NETWORK,
      payer: PAYER,
      extra: {
        channelState: {
          channelId,
          balance: "8000",
          totalClaimed: "1000",
          withdrawRequestedAt: 0,
          refundNonce: "3",
        },
        refundedAmount: "2000",
      },
    } as SettleResponse;

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: refundPayload,
      requirements: makeRequirements(),
      result,
    } as never);

    const updated = await storage.get(channelId);
    expect(updated?.network).toBe(NETWORK);
    expect(updated).toBeDefined();
    expect(updated?.balance).toBe("8000");
    expect(updated?.refundNonce).toBe(3);
    expect(updated?.onchainSyncedAt).toBeGreaterThan(0);
    expect((result.extra as Record<string, unknown>).refundedAmount).toBe("2000");

    const enrichment = await server.enrichSettlementResponse({
      paymentPayload: refundPayload,
      requirements: makeRequirements(),
      result,
    } as never);
    expect(enrichment).toEqual({
      channelState: {
        chargedCumulativeAmount: "1000",
      },
    });
  });

  it("does not modify state when result.success is false", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements(),
      result: { success: false } as SettleResponse,
    } as never);
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it.each([NETWORK, ""])(
    "charges a deposit when no admission lock is present (network: %s)",
    async network => {
      const config = buildChannelConfig();
      const channelId = computeChannelId(config);
      await storeChannel(storage, channelId, {
        channelId,
        network: network ? undefined : NETWORK,
        channelConfig: config,
        chargedCumulativeAmount: "0",
        signedMaxClaimable: "0",
        signature: "0x",
        balance: "0",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: 0,
      });

      await server.schemeHooks.onAfterSettle!({
        paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
        requirements: makeRequirements({ amount: "1000", network: network as Network }),
        result: {
          success: true,
          transaction: "0xtx",
          network: NETWORK,
          payer: PAYER,
          extra: {
            channelState: {
              channelId,
              balance: "10000",
              totalClaimed: "0",
              withdrawRequestedAt: 0,
              refundNonce: "0",
            },
          },
        } as SettleResponse,
      } as never);

      expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("1000");
      expect((await storage.get(channelId))?.network).toBe(NETWORK);
    },
  );

  it.each([
    ["keeps a stored totalClaimed above the deposit snapshot", "700", "700"],
    ["advances totalClaimed to a higher deposit snapshot", "100", "300"],
  ])("%s", async (_, storedTotalClaimed, expected) => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: storedTotalClaimed,
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "11000",
            totalClaimed: "300",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.totalClaimed).toBe(expected);
    expect(channel?.balance).toBe("11000");
  });

  it("keeps a stored refundNonce above the deposit snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "400",
      withdrawRequestedAt: 77,
      refundNonce: 5,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "11000",
            totalClaimed: "400",
            withdrawRequestedAt: 77,
            refundNonce: "1",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.refundNonce).toBe(5);
    expect(channel?.totalClaimed).toBe("400");
    expect(channel?.withdrawRequestedAt).toBe(77);
  });

  it("keeps a stored withdrawRequestedAt when a deposit snapshot reports 0", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "400",
      withdrawRequestedAt: 77,
      refundNonce: 5,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "11000",
            totalClaimed: "400",
            withdrawRequestedAt: 0,
            refundNonce: "1",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.withdrawRequestedAt).toBe(77);
    expect(channel?.balance).toBe("11000");
    expect(channel?.refundNonce).toBe(5);
  });

  it("clears withdrawRequestedAt when a fresh post-deposit snapshot reports 0", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "400",
      withdrawRequestedAt: 77,
      refundNonce: 5,
      onchainSyncedAt: 1000,
      lastRequestTimestamp: 0,
    });
    const payload = buildDepositPayload(channelId, config, "10000", "1000");
    server.mergeRequestContext(payload, { verifyStartedAt: 2000 });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "11000",
            totalClaimed: "400",
            withdrawRequestedAt: 0,
            refundNonce: "5",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.withdrawRequestedAt).toBe(0);
    expect(channel?.balance).toBe("11000");
    expect(channel?.refundNonce).toBe(5);
  });

  it("keeps stored deposit fields when the response omits channelState", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "40",
      withdrawRequestedAt: 77,
      refundNonce: 5,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {},
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.chargedCumulativeAmount).toBe("1000");
    expect(channel?.balance).toBe("1000");
    expect(channel?.totalClaimed).toBe("40");
    expect(channel?.withdrawRequestedAt).toBe(77);
    expect(channel?.refundNonce).toBe(5);
  });

  it.each<[string, Record<string, string | number>]>([
    ["totalClaimed", { balance: "11000", withdrawRequestedAt: 77, refundNonce: "1" }],
    ["withdrawRequestedAt", { balance: "11000", totalClaimed: "40", refundNonce: "1" }],
  ])("leaves onchainSyncedAt unchanged when a deposit omits %s", async (_, fields) => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const onchainSyncedAt = Date.now() - 5_000;
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "40",
      withdrawRequestedAt: 77,
      refundNonce: 5,
      onchainSyncedAt,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            ...fields,
          },
        },
      } as SettleResponse,
    } as never);

    expect((await storage.get(channelId))?.onchainSyncedAt).toBe(onchainSyncedAt);
  });

  it("rejects a deposit channelState field that is not a canonical uint", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "40",
      withdrawRequestedAt: 77,
      refundNonce: 5,
      lastRequestTimestamp: 0,
    });

    await expect(
      server.schemeHooks.onAfterSettle!({
        paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
        requirements: makeRequirements({ amount: "1000" }),
        result: {
          success: true,
          transaction: "0xtx",
          network: NETWORK,
          payer: PAYER,
          extra: { channelState: { channelId, balance: "01", totalClaimed: "40" } },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow(Errors.ErrRefundPayload);

    const channel = await storage.get(channelId);
    expect(channel?.chargedCumulativeAmount).toBe("0");
    expect(channel?.balance).toBe("1000");
    expect(channel?.refundNonce).toBe(5);
  });

  it("clears withdrawRequestedAt when a refund snapshot reports 0", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "100",
      withdrawRequestedAt: 77,
      refundNonce: 2,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "0", config, "2000"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "8000",
            totalClaimed: "100",
            withdrawRequestedAt: 0,
            refundNonce: "3",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.withdrawRequestedAt).toBe(0);
    expect(channel?.balance).toBe("8000");
    expect(channel?.refundNonce).toBe(3);
  });

  it("keeps a stored withdrawRequestedAt when a refund response omits it", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "100",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "100",
      withdrawRequestedAt: 77,
      refundNonce: 2,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "0", config, "2000"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "8000",
            totalClaimed: "100",
            refundNonce: "3",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.withdrawRequestedAt).toBe(77);
    expect(channel?.balance).toBe("8000");
    expect(channel?.refundNonce).toBe(3);
  });

  it("keeps a stored refundNonce above the refund snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "100",
      withdrawRequestedAt: 0,
      refundNonce: 5,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "0", config, "2000"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "8000",
            totalClaimed: "100",
            withdrawRequestedAt: 0,
            refundNonce: "2",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.refundNonce).toBe(5);
    expect(channel?.balance).toBe("8000");
  });

  it("keeps the channel when a refund response omits balance", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "100",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "40",
      withdrawRequestedAt: 77,
      refundNonce: 4,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "0", config, "150"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            totalClaimed: "40",
            withdrawRequestedAt: 77,
            refundNonce: "5",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.balance).toBe("1000");
    expect(channel?.totalClaimed).toBe("40");
    expect(channel?.withdrawRequestedAt).toBe(77);
    expect(channel?.refundNonce).toBe(5);
  });

  it("clears onchainSyncedAt when a refund omits balance so the next voucher re-reads", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 2,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "1000", config, "2000"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "3",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.balance).toBe("10000");
    expect(channel?.onchainSyncedAt).toBe(0);

    const verify = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);
    expect(verify).toBeUndefined();
  });

  it("re-reads after a refund that omits balance while a withdrawal is pending", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 1234,
      refundNonce: 2,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "1000", config, "2000"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            totalClaimed: "0",
            withdrawRequestedAt: 1234,
            refundNonce: "3",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.withdrawRequestedAt).toBe(1234);
    expect(channel?.onchainSyncedAt).toBe(0);

    const verify = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: await buildSignedVoucherPayload(channelId, "2000", config),
      requirements: makeRequirements({ amount: "1000" }),
    } as never);
    expect(verify).toBeUndefined();
  });

  it("keeps the stored channel when a refund response omits channelState", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "100",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "40",
      withdrawRequestedAt: 77,
      refundNonce: 4,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "0", config, "150"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {},
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.balance).toBe("1000");
    expect(channel?.totalClaimed).toBe("40");
    expect(channel?.withdrawRequestedAt).toBe(77);
    expect(channel?.refundNonce).toBe(4);
    expect(channel?.lastRequestTimestamp).toBe(0);
  });

  it("rejects a refund channelState field that is not a canonical uint", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "100",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "1000",
      totalClaimed: "40",
      withdrawRequestedAt: 77,
      refundNonce: 4,
      lastRequestTimestamp: 0,
    });

    await expect(
      server.schemeHooks.onAfterSettle!({
        paymentPayload: buildRefundPayload(channelId, "0", config, "150"),
        requirements: makeRequirements({ amount: "0" }),
        result: {
          success: true,
          transaction: "0xtx",
          network: NETWORK,
          payer: PAYER,
          extra: { channelState: { channelId, balance: "01" } },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow(Errors.ErrRefundPayload);

    const channel = await storage.get(channelId);
    expect(channel?.balance).toBe("1000");
    expect(channel?.refundNonce).toBe(4);
  });

  it.each([
    ["keeps a stored totalClaimed above the refund snapshot", "700", "700"],
    ["advances totalClaimed to a higher refund snapshot", "100", "300"],
  ])("%s", async (_, storedTotalClaimed, expected) => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: storedTotalClaimed,
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload: buildRefundPayload(channelId, "0", config, "9000"),
      requirements: makeRequirements({ amount: "0" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "1000",
            totalClaimed: "300",
            withdrawRequestedAt: 0,
            refundNonce: "1",
          },
        },
      } as SettleResponse,
    } as never);

    const channel = await storage.get(channelId);
    expect(channel?.totalClaimed).toBe(expected);
    expect(channel?.balance).toBe("1000");
  });

  it("aborts MissingChannel when a deposit settle has no row and no verify snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);
    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrMissingChannel });
  });

  it("releases a self-held lock when deposit afterSettle aborts MissingChannel", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const payload = buildDepositPayload(channelId, config, "10000", "1000");
    const pendingId = "pending-self-deposit";
    await storage.acquire(channelId, pendingId, 600_000);
    server.mergeRequestContext(payload, {
      channelId,
      pendingId,
      reservationCommitted: true,
    });
    expect(await storage.isHeld(channelId)).toBe(true);

    const depositAbort = await settleAbort(server, {
      paymentPayload: payload,
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);
    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrMissingChannel });
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("aborts ChannelBusy when a successful deposit settle is held by another request", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await storage.acquire(channelId, "other", 60_000);
    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);
    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrChannelBusy });
  });

  it("aborts VoucherStoreUnavailable when deposit persist throws after onchain success", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockRejectedValueOnce(new Error("storage write failed"));

    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        amount: "1000",
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrVoucherStoreUnavailable });
  });

  it("surfaces the storage error message when the deposit persist throws", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildDepositPayload(channelId, config, "10000", "1000");
    await reservePending(server, paymentPayload, makeRequirements({ amount: "1000" }));
    vi.spyOn(storage, "updateChannel").mockRejectedValueOnce(new Error("storage write failed"));

    const error = await server.schemeHooks.onAfterSettle!({
      paymentPayload,
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never).then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(AfterSettleAbortError);
    expect((error as AfterSettleAbortError).message).toBe("storage write failed");
  });

  it("aborts ChannelBusy when deposit afterSettle update returns deleted", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockResolvedValueOnce({
      status: "deleted",
      channel: undefined,
    });

    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrChannelBusy });
  });

  it("aborts ChannelBusy when deposit afterSettle update returns conflict", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockResolvedValueOnce({
      status: "conflict",
      channel: undefined,
    });

    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrChannelBusy });
  });

  it("aborts ChannelBusy when deposit afterSettle update returns unchanged", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockResolvedValueOnce({
      status: "unchanged",
      channel: undefined,
    });

    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrChannelBusy });
  });

  it("aborts deposit afterSettle when persist throws a lock implementation error", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockRejectedValueOnce(new TypeError("corrupt hold"));

    const outcome = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);
    expect(outcome).toEqual({ abort: true, reason: Errors.ErrVoucherStoreUnavailable });
  });

  it("aborts ChannelBusy when deposit afterSettle update returns no channel row", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "0",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockResolvedValueOnce({
      status: "updated",
      channel: undefined,
    });

    const depositAbort = await settleAbort(server, {
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
          },
        },
      } as SettleResponse,
    } as never);

    expect(depositAbort).toEqual({ abort: true, reason: Errors.ErrChannelBusy });
  });

  it("throws ChannelBusy when a refund settle is held by another request", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await storage.acquire(channelId, "other", 60_000);
    const refundPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: {
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: channelId as `0x${string}`,
          maxClaimableAmount: "1000",
          signature: "0xabcd",
        },
        amount: "2000",
        refundNonce: "0",
        claims: [],
      } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;

    await expect(
      server.schemeHooks.onAfterSettle!({
        paymentPayload: refundPayload,
        requirements: makeRequirements(),
        result: {
          success: true,
          transaction: "0xref",
          network: NETWORK,
          payer: PAYER,
          extra: {
            channelState: {
              channelId,
              balance: "8000",
              totalClaimed: "1000",
              withdrawRequestedAt: 0,
              refundNonce: "1",
            },
          },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow(Errors.ErrChannelBusy);
  });

  it("throws ChannelBusy when a refund settle has no row and no verify snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const refundPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: {
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: channelId as `0x${string}`,
          maxClaimableAmount: "1000",
          signature: "0xabcd",
        },
        amount: "2000",
        refundNonce: "0",
        claims: [],
      } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;

    await expect(
      server.schemeHooks.onAfterSettle!({
        paymentPayload: refundPayload,
        requirements: makeRequirements(),
        result: {
          success: true,
          transaction: "0xref",
          network: NETWORK,
          payer: PAYER,
          extra: {
            channelState: {
              channelId,
              balance: "8000",
              totalClaimed: "1000",
              withdrawRequestedAt: 0,
              refundNonce: "1",
            },
          },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow(Errors.ErrChannelBusy);
  });

  it("propagates storage write failures after a successful refund settle", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    vi.spyOn(storage, "updateChannel").mockRejectedValueOnce(new Error("storage write failed"));
    const refundPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: {
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: channelId as `0x${string}`,
          maxClaimableAmount: "1000",
          signature: "0xabcd",
        },
        amount: "2000",
        refundNonce: "0",
        claims: [],
      } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;

    await expect(
      server.schemeHooks.onAfterSettle!({
        paymentPayload: refundPayload,
        requirements: makeRequirements(),
        result: {
          success: true,
          transaction: "0xref",
          network: NETWORK,
          payer: PAYER,
          extra: {
            channelState: {
              channelId,
              balance: "8000",
              totalClaimed: "1000",
              withdrawRequestedAt: 0,
              refundNonce: "1",
            },
          },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow("storage write failed");
  });

  it("releases a self-held lock when refund afterSettle throws ChannelBusy", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const refundPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: {
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: channelId as `0x${string}`,
          maxClaimableAmount: "1000",
          signature: "0xabcd",
        },
        amount: "2000",
        refundNonce: "0",
        claims: [],
      } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;
    const pendingId = "pending-self-refund";
    await storage.acquire(channelId, pendingId, 600_000);
    server.mergeRequestContext(refundPayload, {
      channelId,
      pendingId,
      reservationCommitted: true,
    });
    expect(await storage.isHeld(channelId)).toBe(true);

    await expect(
      server.schemeHooks.onAfterSettle!({
        paymentPayload: refundPayload,
        requirements: makeRequirements(),
        result: {
          success: true,
          transaction: "0xref",
          network: NETWORK,
          payer: PAYER,
          extra: {
            channelState: {
              channelId,
              balance: "8000",
              totalClaimed: "1000",
              withdrawRequestedAt: 0,
              refundNonce: "1",
            },
          },
        } as SettleResponse,
      } as never),
    ).rejects.toThrow(Errors.ErrChannelBusy);
    expect(await storage.isHeld(channelId)).toBe(false);
  });

  it("returns no enrichment for a voucher payload", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const enrichment = await server.enrichSettlementResponse({
      paymentPayload: buildVoucherPayload(channelId, "1000", config),
      requirements: makeRequirements({ amount: "1000" }),
      result: { success: true, transaction: "", network: NETWORK, payer: PAYER } as SettleResponse,
    } as never);
    expect(enrichment).toBeUndefined();
  });

  it("returns no enrichment when there is no channel snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const enrichment = await server.enrichSettlementResponse({
      paymentPayload: buildDepositPayload(channelId, config, "10000", "1000"),
      requirements: makeRequirements({ amount: "1000" }),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
      } as SettleResponse,
    } as never);
    expect(enrichment).toBeUndefined();
  });

  it("returns only chargedCumulativeAmount for an unrecognized payload that still has a snapshot", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = {
      x402Version: 2,
      scheme: "batch-settlement",
      network: NETWORK,
      payload: { type: "claim", claims: [] } as unknown as Record<string, unknown>,
    } as unknown as PaymentPayload;
    server.rememberChannelSnapshot(paymentPayload, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "2500",
      signedMaxClaimable: "2500",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const enrichment = await server.enrichSettlementResponse({
      paymentPayload,
      requirements: makeRequirements(),
      result: {
        success: true,
        transaction: "0xtx",
        network: NETWORK,
        payer: PAYER,
      } as SettleResponse,
    } as never);
    expect(enrichment).toEqual({
      channelState: { chargedCumulativeAmount: "2500" },
    });
  });
});

describe("BatchSettlementChannelManager — getClaimableVouchers", () => {
  let server: BatchSettlementEvmScheme;
  let manager: BatchSettlementChannelManager;
  let storage: InMemoryChannelStorage;

  beforeEach(() => {
    storage = new InMemoryChannelStorage();
    server = new BatchSettlementEvmScheme(RECEIVER, { storage });
    manager = buildManager(server);
  });

  it("returns [] when no channel records exist", async () => {
    expect(await manager.getClaimableVouchers()).toEqual([]);
  });

  it("filters out channel records that have nothing to claim", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "1000",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });
    expect(await manager.getClaimableVouchers()).toEqual([]);
  });

  it("returns claimable vouchers when charged > totalClaimed", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "5000",
      signedMaxClaimable: "5000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "1000",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });

    const claims = await manager.getClaimableVouchers();
    expect(claims).toHaveLength(1);
    expect(claims[0].voucher.maxClaimableAmount).toBe("5000");
    expect(claims[0].totalClaimed).toBe("5000");
    expect(claims[0].signature).toBe("0xabcd");
    expect(claims[0].voucher.channel).toEqual(config);
  });

  it("respects idleSecs filter", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "5000",
      signedMaxClaimable: "5000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "1000",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });

    expect(await manager.getClaimableVouchers({ idleSecs: 60 })).toEqual([]);
  });

  it("claims an older voucher while a live admission lock is held", async () => {
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "5000",
      signedMaxClaimable: "5000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "1000",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });
    await storage.acquire(channelId, "pending", 60_000);
    const facilitator = {
      settle: vi.fn(async () => ({
        success: true,
        transaction: "0xclaim",
      })),
    } as unknown as FacilitatorClient;
    const claimManager = new BatchSettlementChannelManager({
      scheme: server,
      facilitator,
      receiver: RECEIVER,
      token: ASSET_BASE_SEPOLIA,
      network: NETWORK,
    });

    const results = await claimManager.claim();

    expect(results).toEqual([{ vouchers: 1, transaction: "0xclaim" }]);
    const updated = await storage.get(channelId);
    expect(updated?.totalClaimed).toBe("5000");
    expect(await storage.isHeld(channelId, "pending")).toBe(true);
  });
});

describe("BatchSettlementChannelManager — refund pending channels", () => {
  it("skips channels with a live admission lock", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, { storage });
    const facilitator = {
      settle: vi.fn(async () => ({
        success: true,
        transaction: "0xref",
      })),
    } as unknown as FacilitatorClient;
    const manager = new BatchSettlementChannelManager({
      scheme: server,
      facilitator,
      receiver: RECEIVER,
      token: ASSET_BASE_SEPOLIA,
      network: NETWORK,
    });

    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xabcd",
      balance: "10000",
      totalClaimed: "1000",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await storage.acquire(channelId, "pending", 60_000);

    const result = await manager.refund();

    expect(result).toEqual([]);
    expect(facilitator.settle).not.toHaveBeenCalled();
    expect(await storage.get(channelId)).toBeDefined();
  });
});

describe("BatchSettlementChannelManager — getWithdrawalPendingSessions", () => {
  it("returns channel records with withdrawRequestedAt > 0", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, { storage });
    const manager = buildManager(server);

    const config1 = buildChannelConfig();
    const id1 = computeChannelId(config1);
    const config2 = buildChannelConfig({
      salt: "0x0000000000000000000000000000000000000000000000000000000000000099",
    });
    const id2 = computeChannelId(config2);

    await storeChannel(storage, id1, {
      channelId: id1,
      channelConfig: config1,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    await storeChannel(storage, id2, {
      channelId: id2,
      channelConfig: config2,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "0",
      signature: "0x",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 12345,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });

    const result = await manager.getWithdrawalPendingSessions();
    expect(result).toHaveLength(1);
    expect(result[0].channelId).toBe(id2);
  });
});

describe("BatchSettlementEvmScheme — self-managed voucherManager tolerance", () => {
  const supported = (voucherManager?: string[]) => ({
    x402Version: 2 as const,
    scheme: "batch-settlement",
    network: NETWORK,
    extra: {
      receiverAuthorizer: RECEIVER_AUTHORIZER,
      ...(voucherManager ? { voucherManager } : {}),
    },
  });

  it("accepts an advertised voucherManager that includes server and adds no wire fields", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements(),
      supported(["server", "facilitator"]),
      [],
    );
    expect(enhanced.extra).not.toHaveProperty("voucherManager");
    expect(enhanced.extra).not.toHaveProperty("refundAuthorizer");
    expect(
      server.validateFacilitatorSupport(NETWORK, supported(["server", "facilitator"]) as never, []),
    ).toBeUndefined();
  });

  it("rejects an advertised voucherManager without server", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    await expect(
      server.enhancePaymentRequirements(makeRequirements(), supported(["facilitator"]), []),
    ).rejects.toThrow(/voucherManager/);
    expect(
      server.validateFacilitatorSupport(NETWORK, supported(["facilitator"]) as never, []),
    ).toMatch(/voucherManager/);
  });
});

describe("BatchSettlementEvmScheme — self-managed delegation and delegatedRefund", () => {
  const supported = (delegatedRefund?: boolean) => ({
    x402Version: 2 as const,
    scheme: "batch-settlement",
    network: NETWORK,
    extra: {
      receiverAuthorizer: RECEIVER_AUTHORIZER,
      ...(delegatedRefund === undefined ? {} : { delegatedRefund }),
    },
  });

  it("starts when the facilitator advertises delegatedRefund: true", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    expect(
      server.validateFacilitatorSupport(NETWORK, supported(true) as never, []),
    ).toBeUndefined();
  });

  it("starts when delegatedRefund is absent (legacy facilitator)", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    expect(
      server.validateFacilitatorSupport(NETWORK, supported(undefined) as never, []),
    ).toBeUndefined();
  });

  it("fails startup when delegatedRefund is explicitly false", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER);
    expect(server.validateFacilitatorSupport(NETWORK, supported(false) as never, [])).toMatch(
      /delegatedRefund: false/,
    );
  });

  it("skips the check when the server owns the receiverAuthorizerSigner", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      receiverAuthorizerSigner: buildAuthorizerSigner(),
    });
    expect(
      server.validateFacilitatorSupport(NETWORK, supported(false) as never, []),
    ).toBeUndefined();
  });
});

describe("BatchSettlementEvmScheme — facilitator-managed voucher store", () => {
  const refundSigner = buildAuthorizerSigner();

  function managedSupportedKind(extra: Record<string, unknown> = {}) {
    return {
      x402Version: 2 as const,
      scheme: "batch-settlement",
      network: NETWORK,
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        withdrawDelay: 900,
        voucherManager: ["server", "facilitator"],
        ...extra,
      },
    };
  }

  it("throws at enhance time when the facilitator did not advertise voucherManager facilitator", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    await expect(
      server.enhancePaymentRequirements(
        makeRequirements(),
        managedSupportedKind({ voucherManager: ["server"] }),
        [],
      ),
    ).rejects.toThrow(/advertised extra\.voucherManager/);
  });

  it("copies facilitator withdrawDelay and sets voucherManager on the 402", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements(),
      managedSupportedKind({ withdrawDelay: 1200 }),
      [],
    );
    expect(enhanced.extra?.voucherManager).toBe("facilitator");
    expect(enhanced.extra?.withdrawDelay).toBe(1200);
    expect(enhanced.extra?.refundAuthorizer).toBe(refundSigner.address);
  });

  it("omits extra.refundAuthorizer when relying on the facilitator's delegatedRefund", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, { voucherStoreMode: "facilitator" });
    const enhanced = await server.enhancePaymentRequirements(
      makeRequirements(),
      managedSupportedKind({ delegatedRefund: true }),
      [],
    );
    expect(enhanced.extra?.voucherManager).toBe("facilitator");
    expect(enhanced.extra).not.toHaveProperty("refundAuthorizer");
    expect(server.getRefundAuthorizerSigner()).toBeUndefined();
    expect(
      server.validateFacilitatorSupport(
        NETWORK,
        managedSupportedKind({ delegatedRefund: true }) as never,
        [],
      ),
    ).toBeUndefined();
  });

  it("announces its own refund key without needing delegatedRefund", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    for (const extra of [{ delegatedRefund: false }, {}]) {
      const enhanced = await server.enhancePaymentRequirements(
        makeRequirements(),
        managedSupportedKind(extra),
        [],
      );
      expect(enhanced.extra?.refundAuthorizer).toBe(refundSigner.address);
      expect(
        server.validateFacilitatorSupport(NETWORK, managedSupportedKind(extra) as never, []),
      ).toBeUndefined();
    }
  });

  it("throws at enhance time when neither a signer nor delegatedRefund: true is available", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, { voucherStoreMode: "facilitator" });
    // An absent field counts as unsupported: managed mode has no legacy deployments.
    for (const extra of [{ delegatedRefund: false }, {}]) {
      await expect(
        server.enhancePaymentRequirements(makeRequirements(), managedSupportedKind(extra), []),
      ).rejects.toThrow(/delegatedRefund/);
    }
  });

  it("reports startup problems when refund consent is not configured", () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, { voucherStoreMode: "facilitator" });
    for (const extra of [{ delegatedRefund: false }, {}]) {
      const problem = server.validateFacilitatorSupport(
        NETWORK,
        managedSupportedKind(extra) as never,
        [],
      );
      expect(problem).toMatch(/refundAuthorizerSigner/);
      expect(problem).toMatch(/delegatedRefund/);
    }
  });

  it("does not abort voucher settle locally when the replica store is empty", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      storage,
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const requirements = makeRequirements({
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        voucherManager: "facilitator",
        withdrawDelay: 900,
      },
    });
    const paymentPayload = buildVoucherPayload(channelId, "1000", config);

    const result = await server.schemeHooks.onBeforeSettle!({
      paymentPayload,
      requirements,
    } as never);
    expect(result).toBeUndefined();
  });

  it("skips the resource handler for refund verify and stashes a snapshot", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildRefundPayload(channelId, "5000", config);
    const requirements = makeRequirements({
      amount: "0",
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        voucherManager: "facilitator",
        withdrawDelay: 900,
      },
    });
    await runBeforeVerify(server, paymentPayload, requirements);

    const directive = await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: {
        isValid: true,
        payer: PAYER,
        extra: {
          pendingId: "0xrefund-pending",
          balance: "10000",
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "0",
          chargedCumulativeAmount: "5000",
        },
      } as VerifyResponse,
    } as never);

    expect(directive?.skipHandler).toBe(true);
    expect(
      server.readRequestContext(paymentPayload)?.channelSnapshot?.chargedCumulativeAmount,
    ).toBe("5000");
  });

  it("writes corrective accepts from stashed managed verify context", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const managedReq = makeRequirements({
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        voucherManager: "facilitator",
        withdrawDelay: 900,
      },
    });
    const paymentPayload = {
      ...buildVoucherPayload(channelId, "7000", config),
      accepted: managedReq,
    };
    server.mergeRequestContext(paymentPayload, {
      correctiveChannelState: {
        channelId,
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "0",
        chargedCumulativeAmount: "5000",
      },
      correctiveVoucherState: {
        signedMaxClaimable: "5000",
        signature: "0xdeadbeef",
      },
    });
    const requirements = [managedReq];

    await server.enrichPaymentRequiredResponse({
      requirements,
      paymentPayload,
      resourceInfo: { url: "https://example.com" },
      error: Errors.ErrCumulativeAmountMismatch,
      paymentRequiredResponse: {
        x402Version: 2,
        resource: { url: "https://example.com" },
        accepts: requirements,
      },
    });

    expect(requirements[0].extra?.voucherState).toEqual({
      signedMaxClaimable: "5000",
      signature: "0xdeadbeef",
    });
  });

  it("replica storage upserts facilitator channel state after a managed voucher settle", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      storage,
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildVoucherPayload(channelId, "1000", config);

    await server.schemeHooks.onAfterSettle!({
      paymentPayload,
      requirements: makeRequirements({
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
      result: {
        success: true,
        transaction: "0xabc",
        network: NETWORK,
        extra: {
          channelState: {
            channelId,
            balance: "10000",
            totalClaimed: "0",
            withdrawRequestedAt: 0,
            refundNonce: "0",
            chargedCumulativeAmount: "1000",
          },
        },
      } as SettleResponse,
    } as never);

    expect(await storage.get(channelId)).toMatchObject({
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
    });
  });

  it("stashes corrective channel and voucher state after a managed verify mismatch", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildVoucherPayload(channelId, "7000", config);

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements: makeRequirements({
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
      result: {
        isValid: false,
        invalidReason: Errors.ErrCumulativeAmountMismatch,
        extra: {
          channelState: { channelId, balance: "10000", totalClaimed: "0" },
          voucherState: { signedMaxClaimable: "5000", signature: "0xdeadbeef" },
        },
      } as VerifyResponse,
    } as never);

    expect(server.readRequestContext(paymentPayload)?.correctiveChannelState).toMatchObject({
      channelId,
      balance: "10000",
    });
    expect(server.readRequestContext(paymentPayload)?.correctiveVoucherState).toEqual({
      signedMaxClaimable: "5000",
      signature: "0xdeadbeef",
    });
  });

  it("replica storage drops a channel after a managed refund fully closes escrow", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      storage,
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "5000",
      signedMaxClaimable: "5000",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });
    const paymentPayload = buildRefundPayload(channelId, "5000", config);
    server.mergeRequestContext(paymentPayload, {
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "5000",
        signedMaxClaimable: "5000",
        signature: "0xdeadbeef",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: Date.now(),
      },
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload,
      requirements: makeRequirements({
        amount: "0",
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
      result: {
        success: true,
        transaction: "0xabc",
        network: NETWORK,
        extra: {
          channelState: {
            channelId,
            balance: "5000",
            totalClaimed: "5000",
            chargedCumulativeAmount: "5000",
            withdrawRequestedAt: 0,
            refundNonce: "1",
          },
        },
      } as SettleResponse,
    } as never);

    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("enriches managed refund settle payloads with consent but not claim authorizer signatures", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildRefundPayload(channelId, "5000", config);
    const requirements = makeRequirements({
      amount: "0",
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        voucherManager: "facilitator",
        withdrawDelay: 900,
      },
    });
    server.mergeRequestContext(paymentPayload, {
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "5000",
        signedMaxClaimable: "5000",
        signature: "0xdeadbeef",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: Date.now(),
      },
    });

    const fields = await server.enrichSettlementPayload({
      paymentPayload,
      requirements,
    } as never);

    expect(fields?.refundAuthorizerSignature).toMatch(/^0x/);
    expect(fields?.claimAuthorizerSignature).toBeUndefined();
    expect(fields?.amount).toBe("5000");
  });

  it("does not abort beforeVerify for managed claim payloads (facilitator-only)", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = {
      x402Version: 2,
      accepted: makeRequirements(),
      payload: { type: "claim", claims: [] },
    } as PaymentPayload;

    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload,
      requirements: makeRequirements({
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
    } as never);

    expect(result).toBeUndefined();
    expect(server.readRequestContext(paymentPayload)).toBeUndefined();
    void channelId;
  });

  it("stashes a channel snapshot after successful managed voucher verify", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildVoucherPayload(channelId, "1000", config);
    const requirements = makeRequirements({
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        voucherManager: "facilitator",
        withdrawDelay: 900,
      },
    });
    await runBeforeVerify(server, paymentPayload, requirements);

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements,
      result: {
        isValid: true,
        payer: PAYER,
        extra: {
          pendingId: "0xmanaged-pending",
          balance: "10000",
          totalClaimed: "0",
          withdrawRequestedAt: 0,
          refundNonce: "0",
          chargedCumulativeAmount: "0",
        },
      } as VerifyResponse,
    } as never);

    expect(server.readRequestContext(paymentPayload)?.channelSnapshot).toMatchObject({
      channelId,
      chargedCumulativeAmount: "0",
      signedMaxClaimable: "1000",
    });
  });

  it("stashes only the corrective channel snapshot when voucher proof is absent", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const paymentPayload = buildVoucherPayload(channelId, "7000", config);

    await server.schemeHooks.onAfterVerify!({
      paymentPayload,
      requirements: makeRequirements({
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
      result: {
        isValid: false,
        invalidReason: Errors.ErrCumulativeAmountMismatch,
        extra: { channelState: { channelId, balance: "10000" } },
      } as VerifyResponse,
    } as never);

    expect(server.readRequestContext(paymentPayload)?.correctiveChannelState).toMatchObject({
      channelId,
      balance: "10000",
    });
    expect(server.readRequestContext(paymentPayload)?.correctiveVoucherState).toBeUndefined();
  });

  it("does not write corrective accepts when enrichPaymentRequired sees a different error", async () => {
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    const requirements = makeRequirements({
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        voucherManager: "facilitator",
        withdrawDelay: 900,
      },
    });
    const paymentPayload = buildVoucherPayload(channelId, "1000", config);
    server.mergeRequestContext(paymentPayload, {
      correctiveChannelState: {
        channelId,
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: "0",
        chargedCumulativeAmount: "0",
      },
      correctiveVoucherState: { signedMaxClaimable: "1000", signature: "0xdeadbeef" },
    });

    await server.enrichPaymentRequiredResponse({
      requirements: [requirements],
      paymentPayload,
      resourceInfo: { url: "https://example.com" },
      error: Errors.ErrChannelBusy,
      paymentRequiredResponse: {
        x402Version: 2,
        resource: { url: "https://example.com" },
        accepts: [requirements],
      },
    });

    expect(requirements.extra?.voucherState).toBeUndefined();
  });

  it("does not touch replica storage when managed afterSettle sees a failed facilitator response", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      storage,
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "1000",
      signedMaxClaimable: "1000",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });
    const paymentPayload = buildVoucherPayload(channelId, "1000", config);

    await server.schemeHooks.onAfterSettle!({
      paymentPayload,
      requirements: makeRequirements({
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
      result: {
        success: false,
        errorReason: Errors.ErrInvalidVoucherSignature,
        transaction: "",
        network: NETWORK,
      } as SettleResponse,
    } as never);

    expect(await storage.get(channelId)).toMatchObject({ chargedCumulativeAmount: "1000" });
  });

  it("updates replica storage after a partial managed refund leaves escrow open", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, {
      voucherStoreMode: "facilitator",
      storage,
      refundAuthorizerSigner: refundSigner,
    });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "5000",
      signedMaxClaimable: "5000",
      signature: "0xdeadbeef",
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: Date.now(),
    });
    const paymentPayload = buildRefundPayload(channelId, "5000", config, "4000");
    server.mergeRequestContext(paymentPayload, {
      channelSnapshot: {
        channelId,
        channelConfig: config,
        chargedCumulativeAmount: "5000",
        signedMaxClaimable: "5000",
        signature: "0xdeadbeef",
        balance: "10000",
        totalClaimed: "0",
        withdrawRequestedAt: 0,
        refundNonce: 0,
        lastRequestTimestamp: Date.now(),
      },
    });

    await server.schemeHooks.onAfterSettle!({
      paymentPayload,
      requirements: makeRequirements({
        amount: "0",
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          voucherManager: "facilitator",
          withdrawDelay: 900,
        },
      }),
      result: {
        success: true,
        transaction: "0xabc",
        network: NETWORK,
        extra: {
          channelState: {
            channelId,
            balance: "6000",
            totalClaimed: "5000",
            chargedCumulativeAmount: "5000",
            withdrawRequestedAt: 0,
            refundNonce: "1",
          },
        },
      } as SettleResponse,
    } as never);

    expect(await storage.get(channelId)).toMatchObject({
      balance: "6000",
      totalClaimed: "5000",
      refundNonce: 1,
    });
  });
});

describe("BatchSettlementEvmScheme — refund lands while a paid request is running", () => {
  it("rejects the commit instead of charging past the refunded balance", async () => {
    const storage = new InMemoryChannelStorage();
    const server = new BatchSettlementEvmScheme(RECEIVER, { storage });
    const config = buildChannelConfig();
    const channelId = computeChannelId(config);
    await storeChannel(storage, channelId, {
      channelId,
      channelConfig: config,
      chargedCumulativeAmount: "30000",
      signedMaxClaimable: "30000",
      signature: "0xdeadbeef",
      balance: "100000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      lastRequestTimestamp: 0,
    });
    const verifyExtra = { balance: "100000", totalClaimed: "0", refundNonce: "0" };

    // R1 is verified and holds the admission lock while its handler runs.
    const paid = await buildSignedVoucherPayload(channelId, "40000", config);
    const paidRequirements = makeRequirements({ amount: "10000" });
    expect(await runBeforeVerify(server, paid, paidRequirements)).toBeUndefined();
    await server.schemeHooks.onAfterVerify!({
      paymentPayload: paid,
      requirements: paidRequirements,
      result: { isValid: true, payer: PAYER, extra: verifyExtra } as VerifyResponse,
    } as never);
    const pendingId = server.readRequestContext(paid)?.pendingId;
    expect(pendingId).toBeDefined();

    // The handler outlives the admission lock, so the payer's refund is admitted.
    await storage.release(channelId, pendingId!);
    const refund = buildRefundPayload(channelId, "30000", config, "69999");
    const refundRequirements = makeRequirements({ amount: "0" });
    expect(await runBeforeVerify(server, refund, refundRequirements)).toBeUndefined();
    await server.schemeHooks.onAfterVerify!({
      paymentPayload: refund,
      requirements: refundRequirements,
      result: { isValid: true, payer: PAYER, extra: verifyExtra } as VerifyResponse,
    } as never);
    await server.schemeHooks.onAfterSettle!({
      paymentPayload: refund,
      requirements: refundRequirements,
      result: {
        success: true,
        transaction: "0xrefund",
        network: NETWORK,
        payer: PAYER,
        extra: {
          channelState: {
            channelId,
            balance: "30001",
            totalClaimed: "30000",
            withdrawRequestedAt: 0,
            refundNonce: "1",
          },
        },
      } as SettleResponse,
    } as never);
    expect(await storage.get(channelId)).toMatchObject({ balance: "30001", refundNonce: 1 });

    // R1's handler finishes and tries to bill 10000 against the 1 unit left.
    const abort = await server.schemeHooks.onBeforeSettle!({
      paymentPayload: paid,
      requirements: paidRequirements,
    } as never);
    expect(abort).toMatchObject({ abort: true, reason: Errors.ErrCumulativeExceedsBalance });

    const row = await storage.get(channelId);
    expect(row).toMatchObject({
      chargedCumulativeAmount: "30000",
      balance: "30001",
      totalClaimed: "30000",
    });
    expect(await buildManager(server).getClaimableVouchers()).toEqual([]);
  });
});
