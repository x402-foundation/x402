import { describe, it, expect, vi } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { getAddress } from "viem";
import { x402HTTPClient } from "@x402/core/client";
import { x402ResourceServer } from "@x402/core/server";
import { BatchSettlementEvmScheme as BatchSettlementServer } from "../../../src/batch-settlement/server/scheme";
import { BatchSettlementEvmScheme } from "../../../src/batch-settlement/client/scheme";
import {
  type BatchSettlementClientDeps,
  buildChannelConfig,
  getChannel,
  hasChannel,
  processPaymentResponse,
  updateChannelFromSettle,
  recoverChannel,
  updateChannelAfterRefund,
} from "../../../src/batch-settlement/client/channel";
import { processCorrectivePaymentRequired } from "../../../src/batch-settlement/client/recovery";
import { InMemoryClientChannelStorage } from "../../../src/batch-settlement/client/storage";
import { _resetSponsoringWarnings } from "../../../src/shared/extensions/gasSponsoring";
import {
  computeChannelId as computeChannelIdForNetwork,
  packRefundAuthorizerSalt,
  unpackRefundAuthorizer,
} from "../../../src/batch-settlement/utils";
import { PERMIT2_ADDRESS } from "../../../src/constants";
import {
  MAX_WITHDRAW_DELAY,
  MIN_WITHDRAW_DELAY,
  PERMIT2_DEPOSIT_COLLECTOR_ADDRESS,
} from "../../../src/batch-settlement/constants";
import {
  isBatchSettlementDepositPayload,
  isBatchSettlementVoucherPayload,
} from "../../../src/batch-settlement/types";
import { createBatchSettlementClientHooks } from "../../../src/batch-settlement/client/hooks";
import {
  applyMaxDeposit,
  depositAmountForRequest,
  maxDepositFromSpendCap,
  parseAnnouncedMinDeposit,
  resolveClientOptions,
  validateDepositPolicy,
} from "../../../src/batch-settlement/client/config";
import type { BatchSettlementDepositPolicy } from "../../../src/batch-settlement/client/config";
import type { ClientEvmSigner } from "../../../src/signer";
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  PaymentRequired,
} from "@x402/core/types";
import * as Errors from "../../../src/batch-settlement/errors";

const PAYER_PRIVATE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const VOUCHER_PRIVATE_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const RECEIVER_ADDRESS = "0x9876543210987654321098765432109876543210" as `0x${string}`;
const RECEIVER_AUTHORIZER = "0x1111111111111111111111111111111111111111" as `0x${string}`;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as `0x${string}`;
const NETWORK = "eip155:84532";
const DEFAULT_SALT =
  "0x0000000000000000000000000000000000000000000000000000000000000000" as `0x${string}`;
const SPEND_CAP = { maxAmountPerPayment: "1000000" };

function computeChannelId(config: ReturnType<typeof buildChannelConfig>): `0x${string}` {
  return computeChannelIdForNetwork(config, NETWORK);
}

function buildSigner(privateKey: `0x${string}`): ClientEvmSigner {
  const account = privateKeyToAccount(privateKey);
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

function buildSignerWithRead(
  privateKey: `0x${string}`,
  readContract: ClientEvmSigner["readContract"],
): ClientEvmSigner {
  const base = buildSigner(privateKey);
  return { ...base, readContract };
}

function makeRequirements(overrides?: Partial<PaymentRequirements>): PaymentRequirements {
  return {
    scheme: "batch-settlement",
    network: NETWORK,
    amount: "1000",
    asset: ASSET,
    payTo: RECEIVER_ADDRESS,
    maxTimeoutSeconds: 3600,
    extra: {
      name: "USDC",
      version: "2",
      receiverAuthorizer: RECEIVER_AUTHORIZER,
      withdrawDelay: 900,
    },
    ...overrides,
  };
}

function makePaymentPayload(payload: Record<string, unknown>): PaymentPayload {
  return {
    x402Version: 2,
    accepted: makeRequirements(),
    payload,
  };
}

interface ClientShape {
  signer: ClientEvmSigner;
  storage?: InMemoryClientChannelStorage;
  salt?: `0x${string}`;
  payerAuthorizer?: `0x${string}`;
  voucherSigner?: ClientEvmSigner;
}

function makeDeps(c: ClientShape): BatchSettlementClientDeps {
  return {
    signer: c.signer,
    storage: c.storage ?? new InMemoryClientChannelStorage(),
    salt: c.salt ?? DEFAULT_SALT,
    payerAuthorizer: c.payerAuthorizer,
    voucherSigner: c.voucherSigner,
  };
}

describe("BatchSettlementEvmScheme — construction", () => {
  it("exposes the batch-settlement scheme id", () => {
    const client = new BatchSettlementEvmScheme(buildSigner(PAYER_PRIVATE_KEY));
    expect(client.scheme).toBe("batch-settlement");
  });

  it("accepts a bare deposit policy as second argument", () => {
    const client = new BatchSettlementEvmScheme(buildSigner(PAYER_PRIVATE_KEY), {
      depositMultiplier: 5,
    });
    expect(client).toBeDefined();
  });

  it("accepts full options object", () => {
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(buildSigner(PAYER_PRIVATE_KEY), {
      storage,
      depositPolicy: { depositMultiplier: 3 },
      salt: "0x0000000000000000000000000000000000000000000000000000000000000077",
    });
    expect(client).toBeDefined();
  });

  it("rejects non-integer depositMultiplier", () => {
    expect(
      () =>
        new BatchSettlementEvmScheme(buildSigner(PAYER_PRIVATE_KEY), {
          depositMultiplier: 1.5,
        }),
    ).toThrow(/depositMultiplier/);
  });

  it("rejects depositMultiplier < 3", () => {
    expect(
      () =>
        new BatchSettlementEvmScheme(buildSigner(PAYER_PRIVATE_KEY), {
          depositMultiplier: 2,
        }),
    ).toThrow(/depositMultiplier/);
  });

  it("rejects payerAuthorizer that does not match voucherSigner", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const voucherSigner = buildSigner(VOUCHER_PRIVATE_KEY);
    expect(
      () =>
        new BatchSettlementEvmScheme(signer, {
          payerAuthorizer: "0x0000000000000000000000000000000000000001",
          voucherSigner,
        }),
    ).toThrow(/payerAuthorizer address must match voucherSigner.address/);
  });

  it("accepts payerAuthorizer matching voucherSigner.address", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const voucherSigner = buildSigner(VOUCHER_PRIVATE_KEY);
    expect(
      () =>
        new BatchSettlementEvmScheme(signer, {
          payerAuthorizer: voucherSigner.address,
          voucherSigner,
        }),
    ).not.toThrow();
  });
});

describe("depositAmountForRequest", () => {
  const cap = 1_000_000n;

  it("uses announced minDeposit when valid", () => {
    expect(depositAmountForRequest(undefined, 1000n, 1000n, { minDeposit: "12000" }, cap)).toBe(
      "12000",
    );
  });

  it("ignores invalid minDeposit values", () => {
    expect(depositAmountForRequest(undefined, 1000n, 1000n, { minDeposit: "abc" }, cap)).toBe(
      "5000",
    );
    expect(depositAmountForRequest(undefined, 1000n, 1000n, { minDeposit: "0" }, cap)).toBe("5000");
    expect(depositAmountForRequest(undefined, 1000n, 1000n, { minDeposit: "500" }, cap)).toBe(
      "5000",
    );
  });

  it("falls back to depositMultiplier when minDeposit is absent", () => {
    expect(depositAmountForRequest({ depositMultiplier: 7 }, 1000n, 1000n, undefined, cap)).toBe(
      "7000",
    );
  });

  it("uses the voucher gap when it exceeds the target", () => {
    expect(depositAmountForRequest(undefined, 1000n, 8000n, { minDeposit: "5000" }, cap)).toBe(
      "8000",
    );
  });

  it("clamps the target to maxDeposit when the voucher gap still fits", () => {
    expect(depositAmountForRequest(undefined, 1000n, 1000n, { minDeposit: "12000" }, 4000n)).toBe(
      "4000",
    );
  });

  it("throws when the voucher gap exceeds maxDeposit", () => {
    expect(() =>
      depositAmountForRequest(undefined, 1000n, 8000n, { minDeposit: "5000" }, 4000n),
    ).toThrow(/exceeds depositMultiplier/);
  });

  it("skips the ceiling when no spend cap is set", () => {
    expect(depositAmountForRequest(undefined, 1000n, 1000n, { minDeposit: "15000" })).toBe("15000");
  });
});

describe("maxDepositFromSpendCap", () => {
  it("multiplies the spend cap by depositMultiplier", () => {
    expect(maxDepositFromSpendCap("1000")).toBe(5000n);
    expect(maxDepositFromSpendCap("1000", 7)).toBe(7000n);
  });

  it("returns undefined when no spend cap is configured", () => {
    expect(maxDepositFromSpendCap(undefined)).toBeUndefined();
  });
});

describe("applyMaxDeposit", () => {
  it("returns the deposit when it is within the ceiling", () => {
    expect(applyMaxDeposit(12000n, 1000n, 20000n)).toBe("12000");
  });

  it("returns the deposit unchanged when uncapped", () => {
    expect(applyMaxDeposit(12000n, 1000n)).toBe("12000");
  });
});

describe("parseAnnouncedMinDeposit", () => {
  it("accepts positive integers at or above request amount", () => {
    expect(parseAnnouncedMinDeposit("1000", 1000n)).toBe(1000n);
    expect(parseAnnouncedMinDeposit("5000", 1000n)).toBe(5000n);
  });

  it("rejects invalid values", () => {
    expect(parseAnnouncedMinDeposit(undefined, 1000n)).toBeUndefined();
    expect(parseAnnouncedMinDeposit("999", 1000n)).toBeUndefined();
    expect(parseAnnouncedMinDeposit("-1", 1000n)).toBeUndefined();
  });
});

describe("buildChannelConfig", () => {
  it("uses signer's address as payer and payerAuthorizer when not overridden", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());

    expect(config.payer).toBe(signer.address);
    expect(config.payerAuthorizer).toBe(getAddress(signer.address));
    expect(config.receiver).toBe(RECEIVER_ADDRESS);
    expect(config.token).toBe(ASSET);
    expect(config.withdrawDelay).toBe(MIN_WITHDRAW_DELAY);
    expect(config.salt).toBe("0x0000000000000000000000000000000000000000000000000000000000000000");
  });

  it("uses payerAuthorizer override when provided", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const voucherSigner = buildSigner(VOUCHER_PRIVATE_KEY);
    const config = buildChannelConfig(
      makeDeps({ signer, voucherSigner, payerAuthorizer: voucherSigner.address }),
      makeRequirements(),
    );
    expect(config.payerAuthorizer).toBe(getAddress(voucherSigner.address));
  });

  it("falls back to voucherSigner.address when payerAuthorizer is not set", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const voucherSigner = buildSigner(VOUCHER_PRIVATE_KEY);
    const config = buildChannelConfig(makeDeps({ signer, voucherSigner }), makeRequirements());
    expect(config.payerAuthorizer).toBe(getAddress(voucherSigner.address));
  });

  it("uses receiverAuthorizer from extra when present", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const recv = "0x2222222222222222222222222222222222222222" as `0x${string}`;
    const cfg = buildChannelConfig(
      makeDeps({ signer }),
      makeRequirements({ extra: { receiverAuthorizer: recv } }),
    );
    expect(cfg.receiverAuthorizer).toBe(getAddress(recv));
  });

  it("throws when receiverAuthorizer is missing or zero", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    expect(() => buildChannelConfig(makeDeps({ signer }), makeRequirements({ extra: {} }))).toThrow(
      /receiverAuthorizer/,
    );
    expect(() =>
      buildChannelConfig(
        makeDeps({ signer }),
        makeRequirements({
          extra: { receiverAuthorizer: "0x0000000000000000000000000000000000000000" },
        }),
      ),
    ).toThrow(/receiverAuthorizer/);
  });

  it("defaults withdrawDelay to 900 when not in extra", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const cfg = buildChannelConfig(
      makeDeps({ signer }),
      makeRequirements({ extra: { receiverAuthorizer: RECEIVER_AUTHORIZER } }),
    );
    expect(cfg.withdrawDelay).toBe(MIN_WITHDRAW_DELAY);
  });

  it("respects custom salt from options", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const salt =
      "0xabc1230000000000000000000000000000000000000000000000000000000099" as `0x${string}`;
    const cfg = buildChannelConfig(makeDeps({ signer, salt }), makeRequirements());
    expect(cfg.salt).toBe(salt);
  });

  it("packs extra.refundAuthorizer into salt for facilitator-managed 402s", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const salt =
      "0xabc1230000000000000000000000000000000000000000000000000000000099" as `0x${string}`;
    const refundAuthorizer = "0xaaaabbbbccccddddeeeeffffaaaabbbbccccdddd" as `0x${string}`;
    const cfg = buildChannelConfig(
      makeDeps({ signer, salt }),
      makeRequirements({
        extra: {
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          withdrawDelay: 900,
          voucherManager: "facilitator",
          refundAuthorizer,
        },
      }),
    );
    expect(cfg.salt).toBe(packRefundAuthorizerSalt(salt, refundAuthorizer));
    expect(unpackRefundAuthorizer(cfg.salt)).toBe(getAddress(refundAuthorizer));
  });

  it("never packs the salt for self-managed 402s, keeping the channelId stable", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const salt =
      "0xabc1230000000000000000000000000000000000000000000000000000000099" as `0x${string}`;
    const refundAuthorizer = "0xaaaabbbbccccddddeeeeffffaaaabbbbccccdddd" as `0x${string}`;
    const base = buildChannelConfig(
      makeDeps({ signer, salt }),
      makeRequirements({ extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, withdrawDelay: 900 } }),
    );
    const extras: Record<string, unknown>[] = [
      { refundAuthorizer },
      { voucherManager: "server", refundAuthorizer },
      { voucherManager: "facilitator" },
    ];
    for (const extra of extras) {
      const cfg = buildChannelConfig(
        makeDeps({ signer, salt }),
        makeRequirements({
          extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, withdrawDelay: 900, ...extra },
        }),
      );
      expect(cfg.salt).toBe(salt);
      expect(computeChannelId(cfg)).toBe(computeChannelId(base));
    }
  });

  it("packs increment-style salts to distinct channel ids when refundAuthorizer is set", () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const refundAuthorizer = "0xaaaabbbbccccddddeeeeffffaaaabbbbccccdddd" as `0x${string}`;
    const requirements = makeRequirements({
      extra: {
        receiverAuthorizer: RECEIVER_AUTHORIZER,
        withdrawDelay: 900,
        voucherManager: "facilitator",
        refundAuthorizer,
      },
    });
    const saltA =
      "0x0000000000000000000000000000000000000000000000000000000000000011" as `0x${string}`;
    const saltB =
      "0x0000000000000000000000000000000000000000000000000000000000000012" as `0x${string}`;
    const a = buildChannelConfig(makeDeps({ signer, salt: saltA }), requirements);
    const b = buildChannelConfig(makeDeps({ signer, salt: saltB }), requirements);
    expect(a.salt).not.toBe(b.salt);
    expect(computeChannelId(a)).not.toBe(computeChannelId(b));
  });
});

describe("BatchSettlementEvmScheme — createPaymentPayload", () => {
  it("returns a deposit-then-voucher payload on first request (no balance)", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);

    const result = await client.createPaymentPayload(2, makeRequirements(), SPEND_CAP);
    expect(result.x402Version).toBe(2);
    expect(isBatchSettlementDepositPayload(result.payload as Record<string, unknown>)).toBe(true);
  });

  it("voucher.maxClaimableAmount equals charged + amount on first request", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "5000" }),
      SPEND_CAP,
    );
    const payload = result.payload as { voucher: { maxClaimableAmount: string } };
    expect(payload.voucher.maxClaimableAmount).toBe("5000");
  });

  it("returns a voucher-only payload when balance is sufficient", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "0",
      balance: "10000",
      totalClaimed: "0",
    });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "1000" }),
      SPEND_CAP,
    );
    expect(isBatchSettlementVoucherPayload(result.payload as Record<string, unknown>)).toBe(true);
    expect(
      (result.payload as { voucher: { maxClaimableAmount: string } }).voucher.maxClaimableAmount,
    ).toBe("1000");
  });

  it("creates a top-up deposit when balance is insufficient", async () => {
    const readContract = vi.fn().mockResolvedValue([100n, 0n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "100",
      balance: "100",
      totalClaimed: "0",
    });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "1000" }),
      SPEND_CAP,
    );
    expect(isBatchSettlementDepositPayload(result.payload as Record<string, unknown>)).toBe(true);
  });

  it("allows depositStrategy to skip a top-up and return a voucher", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const depositStrategy = vi.fn(() => false);
    const client = new BatchSettlementEvmScheme(signer, {
      storage,
      depositStrategy,
    });

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "0",
      balance: "100",
      totalClaimed: "0",
    });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "1000" }),
      SPEND_CAP,
    );
    expect(isBatchSettlementVoucherPayload(result.payload as Record<string, unknown>)).toBe(true);
    expect(depositStrategy).toHaveBeenCalledTimes(1);
  });

  it("createPaymentPayload keeps refund requests on the refund() path", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "0",
      balance: "10000",
      totalClaimed: "0",
    });

    const result = await client.createPaymentPayload(2, makeRequirements(), SPEND_CAP);
    expect(result.payload.type).toBe("voucher");
    expect(
      (client as unknown as { requestRefund?: (id: string) => void }).requestRefund,
    ).toBeUndefined();
  });

  it("uses voucherSigner to sign the voucher when provided", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const voucherSigner = buildSigner(VOUCHER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage, voucherSigner });

    const config = buildChannelConfig(makeDeps({ signer, voucherSigner }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "0",
      balance: "10000",
      totalClaimed: "0",
    });

    const result = await client.createPaymentPayload(2, makeRequirements(), SPEND_CAP);
    expect(isBatchSettlementVoucherPayload(result.payload as Record<string, unknown>)).toBe(true);
  });

  it("computed channelId matches the on-the-wire payload channelId", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const expectedId = computeChannelId(config);

    const result = await client.createPaymentPayload(2, makeRequirements(), SPEND_CAP);
    const payload = result.payload as { voucher: { channelId: string } };
    expect(payload.voucher.channelId.toLowerCase()).toBe(expectedId.toLowerCase());
  });

  it("throws when EIP-712 domain (name/version) is missing for deposit flow", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);

    await expect(
      client.createPaymentPayload(
        2,
        makeRequirements({
          extra: { receiverAuthorizer: RECEIVER_AUTHORIZER, withdrawDelay: 900 },
        }),
        SPEND_CAP,
      ),
    ).rejects.toThrow(/EIP-712 domain parameters/);
  });

  it("respects depositMultiplier in deposit amount", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer, { depositMultiplier: 7 });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "1000" }),
      SPEND_CAP,
    );
    const payload = result.payload as { deposit: { amount: string } };
    expect(payload.deposit.amount).toBe("7000");
  });

  it("honors valid extra.minDeposit over depositMultiplier", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer, { depositMultiplier: 7 });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({
        amount: "1000",
        extra: {
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          withdrawDelay: 900,
          minDeposit: "15000",
        },
      }),
      SPEND_CAP,
    );
    const payload = result.payload as { deposit: { amount: string } };
    expect(payload.deposit.amount).toBe("15000");
  });

  it("falls back to depositMultiplier when extra.minDeposit is below amount", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer, { depositMultiplier: 5 });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({
        amount: "1000",
        extra: {
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          withdrawDelay: 900,
          minDeposit: "500",
        },
      }),
      SPEND_CAP,
    );
    const payload = result.payload as { deposit: { amount: string } };
    expect(payload.deposit.amount).toBe("5000");
  });

  it("clamps extra.minDeposit to spendCap × depositMultiplier", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer, { depositMultiplier: 5 });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({
        amount: "1000",
        extra: {
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          withdrawDelay: 900,
          minDeposit: "15000",
        },
      }),
      { maxAmountPerPayment: "800" },
    );
    const payload = result.payload as { deposit: { amount: string } };
    expect(payload.deposit.amount).toBe("4000");
  });

  it("rejects a deposit when the voucher gap exceeds spendCap × depositMultiplier", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);

    await expect(
      client.createPaymentPayload(2, makeRequirements({ amount: "1000" }), {
        maxAmountPerPayment: "100",
      }),
    ).rejects.toThrow(/exceeds depositMultiplier/);
  });

  it("allows a deposit when no spend cap is configured", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);

    const result = await client.createPaymentPayload(2, makeRequirements({ amount: "1000" }));
    const payload = result.payload as { deposit: { amount: string } };
    expect(payload.deposit.amount).toBe("5000");
  });

  it("allows depositStrategy to cap deposits when the cap covers the request", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer, {
      depositPolicy: { depositMultiplier: 100 },
      depositStrategy: ({ depositAmount }) => {
        const maxDeposit = 5000n;
        const amount = BigInt(depositAmount);
        return amount > maxDeposit ? maxDeposit : amount;
      },
    });
    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "1000" }),
      SPEND_CAP,
    );
    const payload = result.payload as { deposit: { amount: string } };
    expect(payload.deposit.amount).toBe("5000");
  });

  it("calls depositStrategy for initial deposits and top-ups", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const storage = new InMemoryClientChannelStorage();
    const depositStrategy = vi.fn(({ depositAmount }) => depositAmount);
    const client = new BatchSettlementEvmScheme(signer, { storage, depositStrategy });

    await client.createPaymentPayload(2, makeRequirements({ amount: "1000" }), SPEND_CAP);

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "100",
      balance: "100",
      totalClaimed: "0",
    });

    await client.createPaymentPayload(2, makeRequirements({ amount: "1000" }), SPEND_CAP);

    expect(depositStrategy).toHaveBeenCalledTimes(2);
    expect(depositStrategy.mock.calls[0][0]).toMatchObject({
      requestAmount: "1000",
      maxClaimableAmount: "1000",
      currentBalance: "0",
      minimumDepositAmount: "1000",
      depositAmount: "5000",
      maxDeposit: "5000000",
    });
    expect(depositStrategy.mock.calls[1][0]).toMatchObject({
      requestAmount: "1000",
      maxClaimableAmount: "1100",
      currentBalance: "100",
      minimumDepositAmount: "1000",
      depositAmount: "5000",
      maxDeposit: "5000000",
    });
  });

  it("allows depositStrategy to skip an initial deposit", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const depositStrategy = vi.fn(() => false);
    const client = new BatchSettlementEvmScheme(signer, { depositStrategy });

    const result = await client.createPaymentPayload(
      2,
      makeRequirements({ amount: "1000" }),
      SPEND_CAP,
    );

    expect(isBatchSettlementVoucherPayload(result.payload as Record<string, unknown>)).toBe(true);
    expect(depositStrategy).toHaveBeenCalledTimes(1);
  });

  it("rejects insufficient strategy-returned deposit amounts before signing", async () => {
    const baseSigner = buildSigner(PAYER_PRIVATE_KEY);
    const signer = {
      ...baseSigner,
      signTypedData: vi.fn(baseSigner.signTypedData),
    };
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, {
      storage,
      depositStrategy: () => "999",
    });

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "100",
      balance: "100",
      totalClaimed: "0",
    });

    await expect(
      client.createPaymentPayload(2, makeRequirements({ amount: "1000" }), SPEND_CAP),
    ).rejects.toThrow(/below required top-up/);
    expect(signer.signTypedData).not.toHaveBeenCalled();
  });

  it("creates a Permit2 deposit payload when requested by assetTransferMethod", async () => {
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, async () => [0n, 0n]);
    const client = new BatchSettlementEvmScheme(signer);
    const result = await client.createPaymentPayload(
      2,
      makeRequirements({
        extra: {
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          assetTransferMethod: "permit2",
        },
      }),
      SPEND_CAP,
    );

    expect(isBatchSettlementDepositPayload(result.payload as Record<string, unknown>)).toBe(true);
    const payload = result.payload as {
      voucher: { channelId: `0x${string}` };
      deposit: {
        amount: string;
        authorization: {
          permit2Authorization: {
            from: `0x${string}`;
            permitted: { token: `0x${string}`; amount: string };
            spender: `0x${string}`;
            witness: { channelId: `0x${string}` };
          };
        };
      };
    };

    const auth = payload.deposit.authorization.permit2Authorization;
    expect(payload.deposit.amount).toBe("5000");
    expect(auth.from).toBe(signer.address);
    expect(auth.permitted.token).toBe(ASSET);
    expect(auth.permitted.amount).toBe(payload.deposit.amount);
    expect(auth.spender).toBe(getAddress(PERMIT2_DEPOSIT_COLLECTOR_ADDRESS));
    expect(auth.witness.channelId).toBe(payload.voucher.channelId);
  });

  it("warns once, and skips the sponsored permit, when the signer cannot read the chain (#3458)", async () => {
    _resetSponsoringWarnings();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const storage = new InMemoryClientChannelStorage();
      const baseSigner = buildSigner(PAYER_PRIVATE_KEY); // no readContract, no rpcUrl
      const config = buildChannelConfig(
        makeDeps({ signer: baseSigner, storage }),
        makeRequirements(),
      );
      await storage.set(computeChannelId(config).toLowerCase(), {});
      const client = new BatchSettlementEvmScheme(baseSigner, { storage });
      const result = await client.createPaymentPayload(
        2,
        makeRequirements({
          extra: {
            name: "USDC",
            version: "2",
            receiverAuthorizer: RECEIVER_AUTHORIZER,
            assetTransferMethod: "permit2",
          },
        }),
        { extensions: { eip2612GasSponsoring: {} }, maxAmountPerPayment: "1000000" } as never,
      );
      const extensions = result.extensions as Record<string, unknown> | undefined;
      expect(extensions?.eip2612GasSponsoring).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/cannot read the chain/);
    } finally {
      warn.mockRestore();
    }
  });

  it("signs EIP-2612 Permit2 approval for deposit.amount", async () => {
    const storage = new InMemoryClientChannelStorage();
    const baseSigner = buildSigner(PAYER_PRIVATE_KEY);
    const config = buildChannelConfig(
      makeDeps({ signer: baseSigner, storage }),
      makeRequirements(),
    );
    await storage.set(computeChannelId(config).toLowerCase(), {});

    const readContract = vi.fn(async ({ functionName }: { functionName: string }) => {
      if (functionName === "allowance") return 0n;
      if (functionName === "nonces") return 7n;
      return [0n, 0n];
    });
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const result = await client.createPaymentPayload(
      2,
      makeRequirements({
        extra: {
          name: "USDC",
          version: "2",
          receiverAuthorizer: RECEIVER_AUTHORIZER,
          assetTransferMethod: "permit2",
        },
      }),
      { extensions: { eip2612GasSponsoring: {} }, maxAmountPerPayment: "1000000" } as never,
    );

    const extensions = result.extensions as
      | Record<string, { info?: Record<string, unknown> }>
      | undefined;
    const info = extensions?.eip2612GasSponsoring?.info as
      | { amount?: string; spender?: string }
      | undefined;
    expect(info?.amount).toBe("5000");
    expect(info?.spender).toBe(getAddress(PERMIT2_ADDRESS));
  });
});

function makeSettle(signerAddress: string, extra: Record<string, unknown>): SettleResponse {
  return {
    success: true,
    transaction: "0x",
    network: NETWORK,
    payer: signerAddress,
    extra,
  };
}

function makeFailedSettle(
  signerAddress: string,
  extra: Record<string, unknown> = {},
): SettleResponse {
  return {
    success: false,
    transaction: "",
    network: NETWORK,
    payer: signerAddress,
    errorReason: "settlement_failed",
    extra,
  };
}

describe("BatchSettlementEvmScheme — maxWithdrawDelaySeconds", () => {
  const sevenDays = 7 * 24 * 60 * 60;
  const withDelay = (withdrawDelay: number) =>
    makeRequirements({ extra: { ...makeRequirements().extra, withdrawDelay } });

  it.each([
    { name: "accepts exactly 7 days", delay: sevenDays },
    {
      name: "accepts the contract maximum when raised",
      options: { maxWithdrawDelaySeconds: MAX_WITHDRAW_DELAY },
      delay: MAX_WITHDRAW_DELAY,
    },
    {
      name: "rejects 7 days plus one second",
      delay: sevenDays + 1,
      error: "exceeding the maximum of 604800s",
    },
    {
      name: "rejects sooner when lowered",
      options: { maxWithdrawDelaySeconds: 3600 },
      delay: 3601,
      error: "exceeding the maximum of 3600s",
    },
  ])("$name", async ({ options, delay, error }) => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const signTypedData = vi.spyOn(signer, "signTypedData");
    const client = new BatchSettlementEvmScheme(signer, options);

    const result = client.createPaymentPayload(2, withDelay(delay), SPEND_CAP);
    if (error === undefined) {
      const { payload } = await result;
      expect(isBatchSettlementDepositPayload(payload as Record<string, unknown>)).toBe(true);
      return;
    }
    await expect(result).rejects.toThrow(error);
    expect(signTypedData).not.toHaveBeenCalled();
  });

  it("rejects a top-up but still signs vouchers against an existing balance", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const requirements = withDelay(MAX_WITHDRAW_DELAY);
    const channelId = computeChannelId(buildChannelConfig(makeDeps({ signer }), requirements));
    await storage.set(channelId.toLowerCase(), {
      balance: "1000",
      chargedCumulativeAmount: "0",
    });

    const { payload } = await client.createPaymentPayload(2, requirements, SPEND_CAP);
    expect(isBatchSettlementVoucherPayload(payload as Record<string, unknown>)).toBe(true);

    await expect(
      client.createPaymentPayload(2, { ...requirements, amount: "1001" }, SPEND_CAP),
    ).rejects.toThrow("exceeding the maximum of 604800s");
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "throws in the constructor for invalid maxWithdrawDelaySeconds %s",
    value => {
      expect(
        () =>
          new BatchSettlementEvmScheme(buildSigner(PAYER_PRIVATE_KEY), {
            maxWithdrawDelaySeconds: value,
          }),
      ).toThrow("maxWithdrawDelaySeconds must be a positive integer");
    },
  );
});

describe("updateChannelFromSettle / schemeHooks", () => {
  it("applies capped chargedAmount to local cumulative and leaves balance unchanged", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const requirements = makeRequirements({ amount: "1000" });
    const deps = makeDeps({ signer, storage });
    const channelId = computeChannelId(buildChannelConfig(deps, requirements));
    await storage.set(channelId.toLowerCase(), {
      balance: "9000",
      chargedCumulativeAmount: "0",
      totalClaimed: "500",
    });

    const hooks = createBatchSettlementClientHooks(deps);
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        chargedAmount: "1000",
        channelState: {
          channelId,
          chargedCumulativeAmount: "1000",
          balance: "1",
          totalClaimed: "999",
        },
      }),
    });
    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("1000");
    expect(ctx?.balance).toBe("9000");
    expect(ctx?.totalClaimed).toBe("500");
  });

  it("ignores settle responses with no chargedAmount and no deposit", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000001";

    await updateChannelFromSettle(storage, {
      server: {},
      local: { channelId, requestAmount: "1000" },
    });

    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("does not process a failed PAYMENT-RESPONSE header", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000001";
    const { encodePaymentResponseHeader } = await import("@x402/core/http");
    const responseHeader = encodePaymentResponseHeader(
      makeFailedSettle(signer.address, { chargedAmount: "1000" }),
    );

    await processPaymentResponse(
      storage,
      name => (name === "PAYMENT-RESPONSE" ? responseHeader : undefined),
      { channelId, requestAmount: "1000", depositAmount: "5000" },
    );

    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("does not reconcile local state after a failed voucher settle in hooks", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const deps = makeDeps({ signer, storage });
    const requirements = makeRequirements({ amount: "1000" });
    const channelId = computeChannelId(buildChannelConfig(deps, requirements));
    const previous = {
      chargedCumulativeAmount: "500",
      balance: "9000",
      totalClaimed: "0",
    };
    await storage.set(channelId.toLowerCase(), previous);
    const hooks = createBatchSettlementClientHooks(deps);
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeFailedSettle(signer.address, { chargedAmount: "1000" }),
    });
    expect(await storage.get(channelId.toLowerCase())).toEqual(previous);
  });

  it("does nothing when PAYMENT-RESPONSE is absent", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000001";
    await processPaymentResponse(storage, () => undefined, {
      channelId,
      requestAmount: "1000",
    });
    expect(await storage.get(channelId)).toBeUndefined();
  });

  it("rejects a PAYMENT-RESPONSE whose chargedAmount is not a string", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000001";
    const { encodePaymentResponseHeader } = await import("@x402/core/http");
    const responseHeader = encodePaymentResponseHeader(
      makeSettle(signer.address, { chargedAmount: 1000 }),
    );

    await expect(
      processPaymentResponse(
        storage,
        name => (name === "PAYMENT-RESPONSE" ? responseHeader : undefined),
        { channelId, requestAmount: "1000" },
      ),
    ).rejects.toThrow(/chargedAmount/);
  });

  it("deletes channel record after a full refund", async () => {
    const storage = new InMemoryClientChannelStorage();

    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000002";
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "1000",
      balance: "5000",
    });

    await updateChannelAfterRefund(storage, channelId.toLowerCase());

    expect(await storage.get(channelId.toLowerCase())).toBeUndefined();
  });

  it("subtracts a partial refund from previous local balance", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000002";
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "1000",
      balance: "10000",
    });

    await updateChannelAfterRefund(storage, channelId.toLowerCase(), "2000");

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.balance).toBe("8000");
    expect(ctx?.chargedCumulativeAmount).toBe("1000");
  });

  it("deletes local state when a partial refund is capped to the refundable balance", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000002";
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "9000",
      balance: "10000",
    });

    await updateChannelAfterRefund(storage, channelId.toLowerCase(), "2000");

    expect(await storage.get(channelId.toLowerCase())).toBeUndefined();
  });

  it("schemeHooks.onPaymentResponse delegates to updateChannelFromSettle", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const requirements = makeRequirements();
    const channelId = computeChannelId(
      buildChannelConfig(makeDeps({ signer, storage }), requirements),
    );
    await storage.set(channelId.toLowerCase(), {
      balance: "9000",
      chargedCumulativeAmount: "0",
    });

    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        chargedAmount: "1000",
        channelState: {
          channelId,
          chargedCumulativeAmount: "1000",
          balance: "9000",
        },
      }),
    } as Parameters<NonNullable<typeof client.schemeHooks.onPaymentResponse>>[0]);

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("1000");
    expect(ctx?.balance).toBe("9000");
  });

  it("does not record a locally signed deposit when settlement fails", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const deps = makeDeps({ signer, storage });
    const hooks = createBatchSettlementClientHooks(deps);
    const requirements = makeRequirements();
    const config = buildChannelConfig(deps, requirements);
    const channelId = computeChannelId(config);

    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({
        type: "deposit",
        channelConfig: config,
        voucher: {
          channelId,
          maxClaimableAmount: "1000",
          signature: "0xdead",
        },
        deposit: {
          amount: "5000",
          authorization: {},
        },
      }),
      requirements,
      settleResponse: makeFailedSettle(signer.address, { chargedAmount: "1000" }),
    });

    expect(await storage.get(channelId.toLowerCase())).toBeUndefined();
  });

  it("routes refund settle responses through refund reconciliation", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const deps = makeDeps({ signer, storage });
    const hooks = createBatchSettlementClientHooks(deps);
    const requirements = makeRequirements();
    const config = buildChannelConfig(deps, requirements);
    const channelId = computeChannelId(config);

    await storage.set(channelId.toLowerCase(), { chargedCumulativeAmount: "1000" });
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId,
          maxClaimableAmount: "1000",
          signature: "0xdead",
        },
      }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        channelState: { channelId, balance: "9999" },
      }),
    });

    expect(await storage.get(channelId.toLowerCase())).toBeUndefined();

    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        channelState: { channelId, balance: "0" },
      }),
    });

    expect(await storage.get(channelId.toLowerCase())).toBeUndefined();
  });

  it("subtracts payload.amount on a partial refund and ignores server balance", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const deps = makeDeps({ signer, storage });
    const hooks = createBatchSettlementClientHooks(deps);
    const requirements = makeRequirements();
    const config = buildChannelConfig(deps, requirements);
    const channelId = computeChannelId(config);

    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "1000",
      balance: "10000",
    });
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId,
          maxClaimableAmount: "1000",
          signature: "0xdead",
        },
        amount: "2000",
      }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        channelState: { channelId, balance: "0" },
      }),
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.balance).toBe("8000");
    expect(ctx?.chargedCumulativeAmount).toBe("1000");
  });

  it("leaves local state unchanged when refund settlement fails", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const deps = makeDeps({ signer, storage });
    const hooks = createBatchSettlementClientHooks(deps);
    const requirements = makeRequirements();
    const config = buildChannelConfig(deps, requirements);
    const channelId = computeChannelId(config);
    const previous = {
      chargedCumulativeAmount: "1000",
      balance: "10000",
      totalClaimed: "500",
    };
    await storage.set(channelId.toLowerCase(), previous);

    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId,
          maxClaimableAmount: "1000",
          signature: "0xdead",
        },
        amount: "2000",
      }),
      requirements,
      settleResponse: makeFailedSettle(signer.address),
    });

    expect(await storage.get(channelId.toLowerCase())).toEqual(previous);
  });

  it("keys refund reconciliation by the locally computed channelId", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const deps = makeDeps({ signer, storage });
    const hooks = createBatchSettlementClientHooks(deps);
    const requirements = makeRequirements();
    const config = buildChannelConfig(deps, requirements);
    const localId = computeChannelId(config);
    const hostileId = "0xabc12300000000000000000000000000000000000000000000000000000000ff";

    await storage.set(localId.toLowerCase(), { chargedCumulativeAmount: "1000", balance: "5000" });
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({
        type: "refund",
        channelConfig: config,
        voucher: {
          channelId: localId,
          maxClaimableAmount: "1000",
          signature: "0xdead",
        },
      }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        channelState: { channelId: hostileId, balance: "9999" },
      }),
    });

    expect(await storage.get(localId.toLowerCase())).toBeUndefined();
    expect(await storage.get(hostileId.toLowerCase())).toBeUndefined();
  });
});

describe("updateChannelFromSettle local truth", () => {
  const hostileChannelId = "0xabc12300000000000000000000000000000000000000000000000000000000aa";

  async function seedChannel(
    storage: InMemoryClientChannelStorage,
    channelId: `0x${string}`,
    fields: { balance: string; chargedCumulativeAmount: string },
  ): Promise<void> {
    await storage.set(channelId.toLowerCase(), fields);
  }

  it("ignores inflated server cumulative so the next voucher is not the remaining escrow", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const requirements = makeRequirements({ amount: "10000" });
    const channelId = computeChannelId(
      buildChannelConfig(makeDeps({ signer, storage }), requirements),
    );
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        chargedAmount: "10000",
        channelState: {
          channelId,
          chargedCumulativeAmount: "40000",
          balance: "50000",
        },
      }),
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("0");
    expect(ctx?.balance).toBe("50000");

    const result = await client.createPaymentPayload(2, requirements);
    expect(isBatchSettlementVoucherPayload(result.payload as Record<string, unknown>)).toBe(true);
    const payload = result.payload as { voucher: { maxClaimableAmount: string } };
    expect(payload.voucher.maxClaimableAmount).toBe("10000");
  });

  it("does not write a second key when extra.channelId does not match", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const requirements = makeRequirements({ amount: "10000" });
    const channelId = computeChannelId(
      buildChannelConfig(makeDeps({ signer, storage }), requirements),
    );
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    const hooks = createBatchSettlementClientHooks(makeDeps({ signer, storage }));
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        chargedAmount: "10000",
        channelState: {
          channelId: hostileChannelId,
          chargedCumulativeAmount: "10000",
          balance: "50000",
        },
      }),
    });

    expect(await storage.get(hostileChannelId)).toBeUndefined();
    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("10000");
    expect(ctx?.balance).toBe("50000");
  });

  it("rejects chargedAmount greater than requirements.amount", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000005";
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await expect(
      updateChannelFromSettle(storage, {
        server: { chargedAmount: "20000" },
        local: { channelId, requestAmount: "10000" },
      }),
    ).rejects.toThrow(/chargedAmount/);

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("0");
    expect(ctx?.balance).toBe("50000");
  });

  it("rejects a non-integer chargedAmount", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000005";
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await expect(
      updateChannelFromSettle(storage, {
        server: { chargedAmount: "10.5" },
        local: { channelId, requestAmount: "10000" },
      }),
    ).rejects.toThrow(/chargedAmount/);

    expect((await storage.get(channelId.toLowerCase()))?.chargedCumulativeAmount).toBe("0");
  });

  it("ignores voucher-only channelState.balance deflation", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const requirements = makeRequirements({ amount: "10000" });
    const deps = makeDeps({ signer, storage });
    const channelId = computeChannelId(buildChannelConfig(deps, requirements));
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    const hooks = createBatchSettlementClientHooks(deps);
    await hooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements,
      settleResponse: makeSettle(signer.address, {
        chargedAmount: "10000",
        channelState: {
          channelId,
          chargedCumulativeAmount: "10000",
          balance: "10000",
        },
      }),
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("10000");
    expect(ctx?.balance).toBe("50000");
  });

  it("adds payload.deposit.amount to local balance", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000008";

    await updateChannelFromSettle(storage, {
      server: { chargedAmount: "10000" },
      local: { channelId, requestAmount: "10000", depositAmount: "50000" },
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("10000");
    expect(ctx?.balance).toBe("50000");
  });

  it("persists an honest previous + chargedAmount settle when extra cumulative is omitted", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000007";
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await updateChannelFromSettle(storage, {
      server: { chargedAmount: "10000" },
      local: { channelId, requestAmount: "10000" },
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("10000");
    expect(ctx?.balance).toBe("50000");
  });

  it("persists when extra chargedCumulativeAmount matches previous plus chargedAmount", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000007";
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await updateChannelFromSettle(storage, {
      server: { chargedAmount: "10000", chargedCumulativeAmount: "10000" },
      local: { channelId, requestAmount: "10000" },
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("10000");
    expect(ctx?.balance).toBe("50000");
  });

  it("writes nothing when extra chargedCumulativeAmount disagrees, including deposit", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000009";
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await updateChannelFromSettle(storage, {
      server: { chargedAmount: "10000", chargedCumulativeAmount: "40000" },
      local: { channelId, requestAmount: "10000", depositAmount: "1000" },
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("0");
    expect(ctx?.balance).toBe("50000");
  });

  it("writes nothing when extra chargedCumulativeAmount is not a non-negative integer", async () => {
    const storage = new InMemoryClientChannelStorage();
    const channelId = "0xabc1230000000000000000000000000000000000000000000000000000000009";
    await seedChannel(storage, channelId, { balance: "50000", chargedCumulativeAmount: "0" });

    await updateChannelFromSettle(storage, {
      server: { chargedAmount: "10000", chargedCumulativeAmount: "10.5" },
      local: { channelId, requestAmount: "10000", depositAmount: "1000" },
    });

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("0");
    expect(ctx?.balance).toBe("50000");
  });
});

describe("recoverChannel / hasChannel / getChannel", () => {
  it("recoverChannel reads on-chain channels() and stores context", async () => {
    const readContract = vi.fn().mockResolvedValue([5000n, 1000n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();

    const ctx = await recoverChannel(makeDeps({ signer, storage }), makeRequirements());
    expect(ctx.balance).toBe("5000");
    expect(ctx.totalClaimed).toBe("1000");
    expect(ctx.chargedCumulativeAmount).toBe("1000");

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const id = computeChannelId(config);
    expect((await storage.get(id.toLowerCase()))?.balance).toBe("5000");
  });

  it("recoverChannel throws when readContract is unavailable", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    await expect(recoverChannel(makeDeps({ signer, storage }), makeRequirements())).rejects.toThrow(
      /readContract/,
    );
  });

  it("hasChannel / getChannel reflect storage state", async () => {
    const storage = new InMemoryClientChannelStorage();

    const id = "0xabc1230000000000000000000000000000000000000000000000000000000010";
    expect(await hasChannel(storage, id)).toBe(false);
    expect(await getChannel(storage, id)).toBeUndefined();

    await storage.set(id.toLowerCase(), { chargedCumulativeAmount: "100" });
    expect(await hasChannel(storage, id)).toBe(true);
    expect((await getChannel(storage, id))?.chargedCumulativeAmount).toBe("100");
  });
});

describe("processCorrectivePaymentRequired", () => {
  function makeAccept(
    channelState: Record<string, unknown>,
    voucherState: Record<string, unknown>,
  ): PaymentRequirements {
    return makeRequirements({
      extra: { ...makeRequirements().extra, channelState, voucherState },
    });
  }

  it("returns false for unrelated error codes", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: "some_other_error",
      accepts: [makeRequirements()],
    } as unknown as PaymentRequired);
    expect(ok).toBe(false);
  });

  it("returns false when no batch-settlement accept entry is present", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: Errors.ErrCumulativeAmountMismatch,
      accepts: [{ ...makeRequirements(), scheme: "exact" }],
    } as unknown as PaymentRequired);
    expect(ok).toBe(false);
  });

  it("recoverFromOnChainState updates session when no signature is present", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 2500n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: Errors.ErrCumulativeAmountMismatch,
      accepts: [makeRequirements()],
    } as unknown as PaymentRequired);

    expect(ok).toBe(true);
    const id = computeChannelId(buildChannelConfig(makeDeps({ signer }), makeRequirements()));
    const ctx = await storage.get(id.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("2500");
    expect(ctx?.balance).toBe("10000");
  });

  it("recoverFromSignature succeeds when signature comes from this client's signer", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 500n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);

    const { signVoucher } = await import("../../../src/batch-settlement/client/voucher");
    const signed = await signVoucher(signer, channelId, "1500", NETWORK);

    const channelState = {
      chargedCumulativeAmount: "1000",
    };
    const voucherState = {
      signedMaxClaimable: signed.maxClaimableAmount,
      signature: signed.signature,
    };
    const accept = makeAccept(channelState, voucherState);

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: Errors.ErrCumulativeAmountMismatch,
      accepts: [accept],
    } as unknown as PaymentRequired);

    expect(ok).toBe(true);
    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.chargedCumulativeAmount).toBe("1000");
    expect(ctx?.signedMaxClaimable).toBe("1500");
    expect(ctx?.balance).toBe("10000");
    expect(ctx?.totalClaimed).toBe("500");
  });

  it("recoverFromSignature returns false when signature is from a different signer", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 500n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();

    const otherSigner = buildSigner(VOUCHER_PRIVATE_KEY);
    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    const { signVoucher } = await import("../../../src/batch-settlement/client/voucher");
    const signed = await signVoucher(otherSigner, channelId, "1500", NETWORK);

    const channelState = {
      chargedCumulativeAmount: "1000",
    };
    const voucherState = {
      signedMaxClaimable: signed.maxClaimableAmount,
      signature: signed.signature,
    };
    const accept = makeAccept(channelState, voucherState);

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: Errors.ErrCumulativeAmountMismatch,
      accepts: [accept],
    } as unknown as PaymentRequired);
    expect(ok).toBe(false);
  });

  it("recoverFromSignature returns false when charged > signedMaxClaimable", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 500n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();

    const channelState = {
      chargedCumulativeAmount: "2000",
    };
    const voucherState = {
      signedMaxClaimable: "1500",
      signature: "0xdead",
    };
    const accept = makeAccept(channelState, voucherState);

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: Errors.ErrCumulativeAmountMismatch,
      accepts: [accept],
    } as unknown as PaymentRequired);
    expect(ok).toBe(false);
  });

  it("recoverFromSignature returns false when charged < on-chain totalClaimed", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 5000n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();

    const config = buildChannelConfig(makeDeps({ signer }), makeRequirements());
    const channelId = computeChannelId(config);
    const { signVoucher } = await import("../../../src/batch-settlement/client/voucher");
    const signed = await signVoucher(signer, channelId, "2000", NETWORK);

    const channelState = {
      chargedCumulativeAmount: "1000",
    };
    const voucherState = {
      signedMaxClaimable: signed.maxClaimableAmount,
      signature: signed.signature,
    };
    const accept = makeAccept(channelState, voucherState);

    const ok = await processCorrectivePaymentRequired(makeDeps({ signer, storage }), {
      x402Version: 2,
      error: Errors.ErrCumulativeAmountMismatch,
      accepts: [accept],
    } as unknown as PaymentRequired);
    expect(ok).toBe(false);
  });

  it.each([
    ["another network", makeRequirements({ network: "eip155:11155111" })],
    ["another asset", makeRequirements({ asset: "0x2222222222222222222222222222222222222222" })],
  ] as const)("recovers the paid channel when %s comes first", async (_, other) => {
    const readContract = vi.fn().mockResolvedValue([10000n, 0n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const accepted = makeRequirements();
    const channelConfig = client.buildChannelConfig(accepted);
    const channelId = computeChannelId(channelConfig);
    const otherId = computeChannelIdForNetwork(client.buildChannelConfig(other), other.network);
    const cached = { balance: "7500", chargedCumulativeAmount: "2000" };
    await storage.set(otherId, cached);
    await storage.set(channelId, { balance: "10000", chargedCumulativeAmount: "2000" });

    const { signVoucher } = await import("../../../src/batch-settlement/client/voucher");
    const signed = await signVoucher(signer, channelId, "3000", NETWORK);
    const scheme = new BatchSettlementServer(RECEIVER_ADDRESS);
    await scheme.getStorage().updateChannel(channelId, () => ({
      channelId,
      channelConfig,
      chargedCumulativeAmount: "3000",
      signedMaxClaimable: signed.maxClaimableAmount,
      signature: signed.signature,
      balance: "10000",
      totalClaimed: "0",
      withdrawRequestedAt: 0,
      refundNonce: 0,
      onchainSyncedAt: Date.now(),
      lastRequestTimestamp: Date.now(),
    }));
    const server = new x402ResourceServer().register(NETWORK, scheme);
    const paymentPayload = { ...(await client.createPaymentPayload(2, accepted)), accepted };
    const verification = await server.verifyPayment(paymentPayload, accepted);
    expect(verification.invalidReason).toBe(Errors.ErrCumulativeAmountMismatch);
    const exact = makeRequirements({ scheme: "exact", extra: {} });
    const paymentRequired = await server.createPaymentRequiredResponse(
      [other, accepted, exact],
      { url: "https://example.test/data" },
      verification.invalidReason,
      undefined,
      undefined,
      paymentPayload,
    );
    const [first, paid, unrelated] = paymentRequired.accepts;
    expect(unrelated).toEqual(exact);
    expect(paid.extra.channelState).toMatchObject({ channelId, chargedCumulativeAmount: "3000" });
    expect(paid.extra.voucherState).toMatchObject({ signature: signed.signature });
    if (other.network === NETWORK) {
      expect(first.extra.channelState).toEqual(paid.extra.channelState);
      expect(first.extra.voucherState).toEqual(paid.extra.voucherState);
    } else {
      expect(first.extra).toEqual(other.extra);
    }

    const result = await client.schemeHooks.onPaymentResponse!({
      paymentPayload,
      requirements: accepted,
      paymentRequired,
    });

    expect(result).toEqual({ recovered: true });
    expect(readContract).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ args: [channelId] }),
    );
    expect(await storage.get(otherId)).toEqual(cached);
    expect((await storage.get(channelId))?.chargedCumulativeAmount).toBe("3000");
    const retry = await client.createPaymentPayload(2, accepted);
    expect(retry.payload).toMatchObject({
      type: "voucher",
      voucher: { channelId, maxClaimableAmount: "4000" },
    });
    const verified = await server.verifyPayment({ ...retry, accepted }, accepted);
    expect(verified.isValid).toBe(true);
  });

  it("preserves the cached charge when an older server puts the paid channel state only on another asset", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 0n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const accepted = makeRequirements();
    const channelId = computeChannelId(client.buildChannelConfig(accepted));
    const cached = { balance: "10000", chargedCumulativeAmount: "2000" };
    await storage.set(channelId, cached);
    const { signVoucher } = await import("../../../src/batch-settlement/client/voucher");
    const signed = await signVoucher(signer, channelId, "3000", NETWORK);
    const first = makeAccept(
      { channelId, chargedCumulativeAmount: "3000" },
      { signedMaxClaimable: signed.maxClaimableAmount, signature: signed.signature },
    );
    first.asset = "0x2222222222222222222222222222222222222222";

    const result = await client.schemeHooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements: accepted,
      paymentRequired: {
        x402Version: 2,
        resource: { url: "https://example.test/data" },
        error: Errors.ErrCumulativeAmountMismatch,
        accepts: [first, accepted],
      },
    });

    expect(await storage.get(channelId)).toEqual(cached);
    expect(result).toBeUndefined();
    expect(readContract).not.toHaveBeenCalled();
  });

  it("skips recovery when the corrective 402 omits the paid channel", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 0n]);
    const client = new BatchSettlementEvmScheme(
      buildSignerWithRead(PAYER_PRIVATE_KEY, readContract),
    );
    const result = await client.schemeHooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements: makeRequirements(),
      paymentRequired: {
        x402Version: 2,
        resource: { url: "https://example.test/data" },
        error: Errors.ErrCumulativeAmountMismatch,
        accepts: [makeRequirements({ payTo: "0x2222222222222222222222222222222222222222" })],
      },
    });

    expect(result).toBeUndefined();
    expect(readContract).not.toHaveBeenCalled();
  });

  it.each([
    ["the paid option is the only option", [makeRequirements()]],
    ["a malformed option comes first", [makeRequirements({ extra: {} }), makeRequirements()]],
  ] as const)("recovers the paid channel when %s", async (_, accepts) => {
    const readContract = vi.fn().mockResolvedValue([10000n, 0n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const client = new BatchSettlementEvmScheme(signer);

    const result = await client.schemeHooks.onPaymentResponse!({
      paymentPayload: makePaymentPayload({ type: "voucher" }),
      requirements: makeRequirements(),
      paymentRequired: {
        x402Version: 2,
        error: Errors.ErrCumulativeAmountMismatch,
        resource: { url: "https://example.test/data" },
        accepts: [...accepts],
      },
    });

    expect(result).toEqual({ recovered: true });
  });
});

describe("BatchSettlementEvmScheme — refund()", () => {
  const REFUND_URL = "https://example.test/protected";

  function buildRefundRequirements(): PaymentRequirements {
    return makeRequirements({
      extra: {
        name: "USDC",
        version: "2",
        withdrawDelay: 900,
        receiverAuthorizer: "0x1111111111111111111111111111111111111111",
      },
    });
  }

  function makeFetch(
    handlers: Array<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>,
  ): typeof fetch {
    let i = 0;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const handler = handlers[i++] ?? handlers[handlers.length - 1];
      return handler(input, init);
    }) as typeof fetch;
  }

  async function probe402Response(): Promise<Response> {
    const { encodePaymentRequiredHeader } = await import("@x402/core/http");
    const reqs = buildRefundRequirements();
    const header = encodePaymentRequiredHeader({
      x402Version: 2,
      accepts: [reqs],
    } as unknown as PaymentRequired);
    return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": header } });
  }

  async function refundSuccessResponse(
    extra: Record<string, unknown>,
    amount?: string,
  ): Promise<Response> {
    const { encodePaymentResponseHeader } = await import("@x402/core/http");
    const settle: SettleResponse = {
      success: true,
      transaction: "0xtx",
      network: NETWORK,
      payer: privateKeyToAccount(PAYER_PRIVATE_KEY).address,
      ...(amount !== undefined ? { amount } : {}),
      extra,
    } as SettleResponse;
    const header = encodePaymentResponseHeader(settle);
    return new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": header } });
  }

  it("performs a full refund: probes, sends voucher, deletes channel record", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "500",
      balance: "10000",
      totalClaimed: "0",
    });

    let capturedSig: string | undefined;
    const fetchImpl = makeFetch([
      async () => probe402Response(),
      async (_url, init) => {
        capturedSig = (init?.headers as Record<string, string> | undefined)?.["PAYMENT-SIGNATURE"];
        return refundSuccessResponse(
          {
            channelState: {
              channelId,
              balance: "9999",
              totalClaimed: "500",
              withdrawRequestedAt: 0,
              refundNonce: "1",
              chargedCumulativeAmount: "500",
            },
          },
          "9500",
        );
      },
    ]);
    const processSpy = vi.spyOn(x402HTTPClient.prototype, "processPaymentResult");

    const settle = await client.refund(REFUND_URL, { fetch: fetchImpl });
    expect(settle.success).toBe(true);
    expect(settle.amount).toBe("9500");
    expect(settle.extra?.channelState).toMatchObject({
      channelId,
      balance: "9999",
      chargedCumulativeAmount: "500",
    });
    expect(processSpy).toHaveBeenCalledTimes(1);
    expect(capturedSig).toBeTruthy();
    const { decodePaymentSignatureHeader } = await import("@x402/core/http");
    const sentPayload = decodePaymentSignatureHeader(capturedSig!);
    expect(sentPayload.payload.type).toBe("refund");
    expect(sentPayload.accepted).toEqual(buildRefundRequirements());
    expect((sentPayload.payload as { amount?: string }).amount).toBeUndefined();
    expect(await storage.get(channelId.toLowerCase())).toBeUndefined();
    processSpy.mockRestore();
  });

  it("performs a partial refund: keeps the channel record and updates balance", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "500",
      balance: "10000",
      totalClaimed: "0",
    });

    const fetchImpl = makeFetch([
      async () => probe402Response(),
      async () =>
        refundSuccessResponse({
          channelState: {
            channelId,
            balance: "0",
            chargedCumulativeAmount: "500",
            totalClaimed: "0",
          },
        }),
    ]);

    const settle = await client.refund(REFUND_URL, { amount: "2000", fetch: fetchImpl });
    expect(settle.success).toBe(true);

    const ctx = await storage.get(channelId.toLowerCase());
    expect(ctx?.balance).toBe("8000");
    expect(ctx?.chargedCumulativeAmount).toBe("500");
  });

  it("rejects an invalid refund amount before contacting the server", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);
    const fetchImpl = vi.fn() as unknown as typeof fetch;

    await expect(client.refund(REFUND_URL, { amount: "0", fetch: fetchImpl })).rejects.toThrow(
      /Invalid refund amount/,
    );
    await expect(client.refund(REFUND_URL, { amount: "1.5", fetch: fetchImpl })).rejects.toThrow(
      /Invalid refund amount/,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("recovers from a corrective 402 and retries once", async () => {
    const readContract = vi.fn().mockResolvedValue([10000n, 500n]);
    const signer = buildSignerWithRead(PAYER_PRIVATE_KEY, readContract);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    const channelId = computeChannelId(config);

    const { encodePaymentRequiredHeader } = await import("@x402/core/http");
    const correctiveHeader = encodePaymentRequiredHeader({
      x402Version: 2,
      error: Errors.ErrCumulativeAmountBelowClaimed,
      accepts: [buildRefundRequirements()],
    } as PaymentRequired);

    const fetchImpl = makeFetch([
      async () => probe402Response(),
      async () =>
        new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": correctiveHeader } }),
      async () => refundSuccessResponse({ channelState: { channelId, balance: "0" } }),
    ]);
    const processSpy = vi.spyOn(x402HTTPClient.prototype, "processPaymentResult");

    const settle = await client.refund(REFUND_URL, { fetch: fetchImpl });
    expect(settle.success).toBe(true);
    expect(readContract).toHaveBeenCalled();
    expect(processSpy).toHaveBeenCalledTimes(2);
    processSpy.mockRestore();
  });

  it("throws when the probe receives a non-402 response", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);
    const fetchImpl = makeFetch([async () => new Response("ok", { status: 200 })]);

    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /Refund probe expected 402/,
    );
  });

  it("throws when no fetch implementation is available", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);
    const originalFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "fetch", { value: undefined, configurable: true });

    await expect(client.refund(REFUND_URL)).rejects.toThrow(/fetch implementation/);

    Object.defineProperty(globalThis, "fetch", { value: originalFetch, configurable: true });
  });

  it("fails fast (no retry) when server returns 402 with refund no balance error", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "500",
      balance: "10000",
      totalClaimed: "0",
    });

    const { encodePaymentResponseHeader } = await import("@x402/core/http");
    const failureSettle: SettleResponse = {
      success: false,
      transaction: "",
      network: NETWORK,
      payer: signer.address,
      errorReason: Errors.ErrRefundNoBalance,
      errorMessage: "Channel has no remaining balance to refund",
    } as SettleResponse;
    const failureHeader = encodePaymentResponseHeader(failureSettle);

    const refundCall = vi.fn(async () => {
      return new Response(null, { status: 402, headers: { "PAYMENT-RESPONSE": failureHeader } });
    });
    const fetchImpl = makeFetch([async () => probe402Response(), refundCall]);

    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      new RegExp(Errors.ErrRefundNoBalance),
    );
    expect(refundCall).toHaveBeenCalledTimes(1);
  });

  it("fails fast on a verify-side 402 with a non-recoverable refund error", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "500",
      balance: "10000",
      totalClaimed: "0",
    });

    const { encodePaymentRequiredHeader } = await import("@x402/core/http");
    const requiredHeader = encodePaymentRequiredHeader({
      x402Version: 2,
      error: Errors.ErrRefundNoBalance,
      accepts: [buildRefundRequirements()],
    } as PaymentRequired);

    const refundCall = vi.fn(async () => {
      return new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": requiredHeader } });
    });
    const fetchImpl = makeFetch([async () => probe402Response(), refundCall]);

    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      new RegExp(Errors.ErrRefundNoBalance),
    );
    expect(refundCall).toHaveBeenCalledTimes(1);
  });

  it("throws before any PAYMENT-SIGNATURE request when local session shows the channel is drained", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });

    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    const channelId = computeChannelId(config);
    await storage.set(channelId.toLowerCase(), {
      chargedCumulativeAmount: "61800",
      balance: "61800",
      totalClaimed: "61800",
    });

    const refundCall = vi.fn(async () => {
      throw new Error("refund request should not have been sent");
    });
    const fetchImpl = makeFetch([async () => probe402Response(), refundCall]);

    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /channel has no remaining balance/,
    );
    expect(refundCall).not.toHaveBeenCalled();
  });

  it("throws when the receiver lacks a configured receiverAuthorizer", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);

    const { encodePaymentRequiredHeader } = await import("@x402/core/http");
    const reqs = makeRequirements({ extra: { name: "USDC", version: "2", withdrawDelay: 900 } });
    const header = encodePaymentRequiredHeader({
      x402Version: 2,
      accepts: [reqs],
    } as unknown as PaymentRequired);
    const fetchImpl = makeFetch([
      async () => new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": header } }),
    ]);

    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /receiverAuthorizer/,
    );
  });

  it("throws when the probe 402 is missing PAYMENT-REQUIRED", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);
    const fetchImpl = makeFetch([async () => new Response(null, { status: 402 })]);
    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /missing PAYMENT-REQUIRED/,
    );
  });

  it("throws when the probe has no batch-settlement accept", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);
    const { encodePaymentRequiredHeader } = await import("@x402/core/http");
    const header = encodePaymentRequiredHeader({
      x402Version: 2,
      accepts: [{ ...buildRefundRequirements(), scheme: "exact" }],
    } as unknown as PaymentRequired);
    const fetchImpl = makeFetch([
      async () => new Response(null, { status: 402, headers: { "PAYMENT-REQUIRED": header } }),
    ]);
    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /No batch-settlement payment option/,
    );
  });

  it("throws when there is no local channel and no RPC to recover from", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const client = new BatchSettlementEvmScheme(signer);
    const fetchImpl = makeFetch([async () => probe402Response()]);
    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /existing channel record/,
    );
  });

  it("throws when a 200 refund response is missing PAYMENT-RESPONSE", async () => {
    const signer = buildSigner(PAYER_PRIVATE_KEY);
    const storage = new InMemoryClientChannelStorage();
    const client = new BatchSettlementEvmScheme(signer, { storage });
    const config = buildChannelConfig(makeDeps({ signer }), buildRefundRequirements());
    await storage.set(computeChannelId(config).toLowerCase(), {
      chargedCumulativeAmount: "500",
      balance: "10000",
      totalClaimed: "0",
    });
    const fetchImpl = makeFetch([
      async () => probe402Response(),
      async () => new Response(null, { status: 200 }),
    ]);
    await expect(client.refund(REFUND_URL, { fetch: fetchImpl })).rejects.toThrow(
      /missing PAYMENT-RESPONSE/,
    );
  });
});

describe("resolveClientOptions", () => {
  it("maps rpcUrl to extensionRpcOptions for gas sponsoring reads", () => {
    const opts = resolveClientOptions({ rpcUrl: "https://rpc.example" });
    expect(opts.extensionRpcOptions).toEqual({ rpcUrl: "https://rpc.example" });
  });

  it("leaves extensionRpcOptions undefined when rpcUrl is omitted", () => {
    expect(resolveClientOptions({}).extensionRpcOptions).toBeUndefined();
  });

  it("defaults storage and salt when options are omitted", () => {
    const opts = resolveClientOptions(undefined);
    expect(opts.storage).toBeDefined();
    expect(opts.salt).toMatch(/^0x[a-fA-F0-9]{64}$/);
  });

  it("accepts a deposit policy as the second constructor argument", () => {
    const policy = { minimumBalance: "100" } as BatchSettlementDepositPolicy;
    const opts = resolveClientOptions(policy);
    expect(opts.depositPolicy).toBe(policy);
    expect(opts.storage).toBeDefined();
  });

  it("coerces numeric and short-hex salt to the same left-padded bytes32", () => {
    const padded =
      "0x0000000000000000000000000000000000000000000000000000000000000001" as `0x${string}`;
    expect(resolveClientOptions({ salt: 1 }).salt).toBe(padded);
    expect(resolveClientOptions({ salt: 1n }).salt).toBe(padded);
    expect(resolveClientOptions({ salt: "0x1" }).salt).toBe(padded);
    expect(resolveClientOptions({ salt: padded }).salt).toBe(padded);
  });
});

describe("deposit policy helpers", () => {
  it("validateDepositPolicy rejects multipliers below 3", () => {
    expect(() => validateDepositPolicy({ depositMultiplier: 2 })).toThrow(/depositMultiplier/);
  });

  it("parseAnnouncedMinDeposit ignores targets below the request amount", () => {
    expect(parseAnnouncedMinDeposit("500", 1000n)).toBeUndefined();
  });

  it("parseAnnouncedMinDeposit accepts a valid target above the request amount", () => {
    expect(parseAnnouncedMinDeposit("5000", 1000n)).toBe(5000n);
  });

  it("parseAnnouncedMinDeposit rejects non-numeric wire values", () => {
    expect(parseAnnouncedMinDeposit("10.5", 1n)).toBeUndefined();
  });

  it("maxDepositFromSpendCap returns undefined for invalid spend caps", () => {
    expect(maxDepositFromSpendCap("0")).toBeUndefined();
    expect(maxDepositFromSpendCap("not-a-number")).toBeUndefined();
    expect(maxDepositFromSpendCap("2000", 4)).toBe(8000n);
  });

  it("applyMaxDeposit clamps deposits and rejects gaps above the ceiling", () => {
    expect(applyMaxDeposit(10_000n, 5000n, 8000n)).toBe("8000");
    expect(applyMaxDeposit(9000n, 5000n)).toBe("9000");
    expect(() => applyMaxDeposit(10_000n, 9000n, 8000n)).toThrow(/exceeds depositMultiplier/);
  });

  it("depositAmountForRequest prefers the voucher gap when it exceeds the policy target", () => {
    expect(depositAmountForRequest(undefined, 1000n, 8000n, undefined, 50_000n)).toBe("8000");
  });

  it("depositAmountForRequest honors server minDeposit hints", () => {
    expect(depositAmountForRequest(undefined, 1000n, 2000n, { minDeposit: "6000" }, 50_000n)).toBe(
      "6000",
    );
  });
});
