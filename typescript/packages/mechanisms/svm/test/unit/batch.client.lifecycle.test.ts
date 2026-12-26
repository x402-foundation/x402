import {
  type Address,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getBase64Codec,
  getBase64Decoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
} from "@solana/kit";
import { fetchMint } from "@solana-program/token-2022";
import type { PaymentRequirements } from "@x402/core/types";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { BatchChannelTracker } from "../../src/batch-settlement/client/channel";
import { NoBatchChannelToRefundError } from "../../src/batch-settlement/client/refund";
import {
  BatchSvmScheme,
  type BatchClientChannelRecord,
  type BatchClientChannelStorage,
} from "../../src/batch-settlement/client/scheme";
import type { BatchChannelConfig } from "../../src/batch-settlement/types";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  SOLANA_DEVNET_CAIP2,
  TOKEN_PROGRAM_ADDRESS,
} from "../../src/constants";
import { USDC_DEVNET_ADDRESS, USDC_MAINNET_ADDRESS } from "../../src/defaultAssets";
import { getChannelDistributionHash } from "../../src/payment-channels/facilitator";
import { getChannelEncoder } from "../../src/payment-channels/generated/accounts/channel";
import { AccountDiscriminator } from "../../src/payment-channels/generated/types/accountDiscriminator";
import { ChannelStatus } from "../../src/payment-channels/generated/types/channelStatus";
import { PAYMENT_CHANNELS_PROGRAM_ID } from "../../src/payment-channels/onchain";
import { findPaymentChannelPda } from "../../src/payment-channels/open";
import { signVoucher } from "../../src/payment-channels/voucher";
import { readTransactionV1Config } from "../../src/transactionV1";
import { createRpcClient, resolveBlockhash, resolveOpenSlot } from "../../src/utils";

vi.mock("@solana-program/token-2022", async importOriginal => ({
  ...(await importOriginal<typeof import("@solana-program/token-2022")>()),
  fetchMint: vi.fn(),
}));

vi.mock("../../src/utils", async importOriginal => ({
  ...(await importOriginal<typeof import("../../src/utils")>()),
  createRpcClient: vi.fn(() => ({
    getProgramAccounts: vi.fn(() => ({ send: vi.fn().mockResolvedValue([]) })),
  })),
  resolveBlockhash: vi.fn(),
  resolveOpenSlot: vi.fn(),
}));

const NETWORK = SOLANA_DEVNET_CAIP2;
const MINT = USDC_DEVNET_ADDRESS;
const RECEIVER = USDC_MAINNET_ADDRESS;
const BLOCKHASH = USDC_MAINNET_ADDRESS;

let payer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let feePayer: Awaited<ReturnType<typeof generateKeyPairSigner>>;
let receiverAuthorizer: Awaited<ReturnType<typeof generateKeyPairSigner>>;

beforeAll(async () => {
  payer = await generateKeyPairSigner();
  feePayer = await generateKeyPairSigner();
  receiverAuthorizer = await generateKeyPairSigner();
});

beforeEach(() => {
  vi.mocked(fetchMint).mockResolvedValue({ programAddress: TOKEN_PROGRAM_ADDRESS } as never);
  vi.mocked(resolveBlockhash).mockResolvedValue({
    blockhash: BLOCKHASH,
    lastValidBlockHeight: 10n,
  });
  vi.mocked(resolveOpenSlot).mockResolvedValue(123n);
  vi.mocked(createRpcClient).mockReturnValue({
    getProgramAccounts: vi.fn(() => ({ send: vi.fn().mockResolvedValue([]) })),
  } as never);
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

function memoryStorage() {
  const records = new Map<string, BatchClientChannelRecord>();
  const storage: BatchClientChannelStorage = {
    delete: vi.fn(async key => void records.delete(key)),
    get: vi.fn(async key => records.get(key)),
    set: vi.fn(async (key, record) => void records.set(key, record)),
  };
  return { records, storage };
}

type ClientInternals = {
  channels: Map<string, { tracker: BatchChannelTracker; deposit: bigint }>;
  pending: Map<string, unknown>;
  channelKey(requirements: PaymentRequirements, feePayer: string, withdrawDelay: number): string;
  resolveTerms(requirements: PaymentRequirements): Promise<unknown>;
  discoverChannel(requirements: PaymentRequirements, terms: unknown): Promise<unknown>;
  loadChannel(key: string): Promise<unknown>;
};

function internals(client: BatchSvmScheme): ClientInternals {
  return client as unknown as ClientInternals;
}

function compiledMessage(txBase64: string) {
  const tx = getTransactionDecoder().decode(getBase64Codec().encode(txBase64));
  return getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
}

/** Microlamports of a version-0 SetComputeUnitPrice, when the transaction has one. */
function version0ComputeUnitPrice(txBase64: string): bigint | undefined {
  const price = (decompileTransactionMessage(compiledMessage(txBase64)).instructions ?? []).find(
    ix => ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS && ix.data?.[0] === 3,
  );
  if (!price?.data) return undefined;
  const data = new Uint8Array(price.data);
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true);
}

/** Total priority fee of a version-1 transaction, when its config sets one. */
function version1PriorityFee(txBase64: string): bigint | undefined {
  return readTransactionV1Config(compiledMessage(txBase64)).priorityFeeLamports;
}

describe("batch client compute-unit price", () => {
  const channelConfig = (): BatchChannelConfig => ({
    openSlot: 123,
    payer: payer.address,
    payerAuthorizer: payer.address,
    receiver: RECEIVER,
    receiverAuthorizer: receiverAuthorizer.address,
    salt: "0",
    token: MINT,
    withdrawDelay: 900,
  });

  function pricedRequirements(versions: readonly number[]): PaymentRequirements {
    return requirements({
      extra: { ...requirements().extra, transactionVersions: [...versions] },
    });
  }

  async function openAndTopUp(price: number, versions: readonly number[]) {
    const req = pricedRequirements(versions);
    const opener = new BatchSvmScheme(payer, {
      computeUnitPriceMicroLamports: price,
      depositAmount: 3_000n,
      discoverChannels: false,
    });
    const opened = await opener.createPaymentPayload(2, req);
    if (opened.payload.type !== "deposit") throw new Error("expected an open deposit");

    const scheme = new BatchSvmScheme(payer, {
      computeUnitPriceMicroLamports: price,
      depositAmount: 3_000n,
      discoverChannels: false,
    });
    const api = internals(scheme);
    api.channels.set(api.channelKey(req, feePayer.address, 900), {
      deposit: 1_000n,
      tracker: new BatchChannelTracker(RECEIVER, channelConfig(), payer, 1_000n),
    });
    const topped = await scheme.createPaymentPayload(2, req);
    if (topped.payload.type !== "deposit") throw new Error("expected a top-up deposit");
    return {
      open: opened.payload.deposit.transaction,
      topUp: topped.payload.deposit.transaction,
    };
  }

  it.each([
    { name: "v0 configured", versions: [0], price: 10_000 },
    { name: "v1 configured", versions: [0, 1], price: 10_000 },
    { name: "v0 zero omits the price", versions: [0], price: 0 },
    { name: "v1 zero omits the price", versions: [0, 1], price: 0 },
  ])("$name", async ({ versions, price }) => {
    const { open, topUp } = await openAndTopUp(price, versions);
    if (versions.length === 1) {
      const want = price === 0 ? undefined : BigInt(price);
      expect(version0ComputeUnitPrice(open)).toBe(want);
      expect(version0ComputeUnitPrice(topUp)).toBe(want);
      return;
    }
    // 10_000 microlamports/CU over the 200_000 CU open limit is 2_000 lamports. Zero omits the fee.
    const want = price === 0 ? undefined : 2_000n;
    expect(version1PriorityFee(open)).toBe(want);
    expect(version1PriorityFee(topUp)).toBe(want);
  });

  it("leaves request_close unpriced", async () => {
    const client = new BatchSvmScheme(payer, {
      computeUnitPriceMicroLamports: 10_000,
      discoverChannels: false,
    });
    const api = internals(client);
    const req = requirements();
    api.channels.set(api.channelKey(req, feePayer.address, 900), {
      deposit: 5_000n,
      tracker: new BatchChannelTracker(RECEIVER, channelConfig(), payer, 1_000n),
    });
    const v0 = await client.createRefundPayload(2, req, { withTransaction: true });
    if (v0.payload.type !== "refund" || v0.payload.transaction === undefined) {
      throw new Error("expected a request_close transaction");
    }
    expect(version0ComputeUnitPrice(v0.payload.transaction)).toBeUndefined();

    const v1 = await client.createRefundPayload(2, pricedRequirements([0, 1]), {
      withTransaction: true,
    });
    if (v1.payload.type !== "refund" || v1.payload.transaction === undefined) {
      throw new Error("expected a version-1 request_close transaction");
    }
    expect(version1PriorityFee(v1.payload.transaction)).toBeUndefined();
  });
});

describe("batch client lifecycle", () => {
  it.each([false, true])(
    "commits a signed server voucher without allocating again (restart=%s)",
    async restart => {
      const operator = await generateKeyPairSigner();
      const { records, storage } = memoryStorage();
      const trust = { allowedOperators: [operator.address] };
      let client = new BatchSvmScheme(payer, {
        channelStorage: storage,
        depositAmount: 3_000n,
        discoverChannels: false,
        serverSignedChannelsPolicy: trust,
      });
      const serverRequirements = requirements({
        extra: {
          ...requirements().extra,
          operator: operator.address,
          voucherSigner: "server",
        },
      });
      const opened = await client.createPaymentPayload(2, serverRequirements);
      expect(opened.payload).toMatchObject({ type: "deposit" });
      expect("maxClaimableAmount" in opened.payload).toBe(false);
      const channelId = opened.payload.authorization!.channelId;
      const signature = await signVoucher(operator, {
        channelId,
        cumulativeAmount: 400n,
        expiresAt: 0n,
      });
      const voucher = { channelId, expiresAt: 0, maxClaimableAmount: "400", signature };
      if (restart) {
        client = new BatchSvmScheme(payer, {
          channelStorage: storage,
          discoverChannels: false,
          serverSignedChannelsPolicy: trust,
        });
      }
      await client.schemeHooks.onPaymentResponse!({
        paymentPayload: { accepted: serverRequirements, ...opened },
        requirements: serverRequirements,
        settleResponse: {
          extra: {
            channelState: { chargedCumulativeAmount: "400" },
            commitmentId: `${channelId}:400`,
            voucher,
          },
          success: true,
        },
      } as never);

      expect([...records.values()][0]).toMatchObject({
        chargedCumulativeAmount: "400",
        deposit: "3000",
      });

      const first = await client.createPaymentPayload(2, serverRequirements);
      await expect(client.createPaymentPayload(2, serverRequirements)).rejects.toThrow(
        /pending request/,
      );
      expect(first.payload).toMatchObject({ type: "authorization" });
      if (first.payload.type !== "authorization") {
        throw new Error("expected server-mode authorization payload");
      }

      const response = async (prior: bigint, actual: bigint, cumulative: bigint) => {
        const voucherSignature = await signVoucher(operator, {
          channelId,
          cumulativeAmount: cumulative,
          expiresAt: 0n,
        });
        const completedVoucher = {
          channelId,
          expiresAt: 0,
          maxClaimableAmount: cumulative.toString(),
          signature: voucherSignature,
        };
        expect(cumulative).toBe(prior + actual);
        return {
          extra: {
            channelState: { chargedCumulativeAmount: cumulative.toString() },
            commitmentId: `${channelId}:${cumulative}`,
            voucher: completedVoucher,
          },
          success: true,
        };
      };

      await client.schemeHooks.onPaymentResponse!({
        paymentPayload: { accepted: serverRequirements, ...first },
        requirements: serverRequirements,
        settleResponse: await response(400n, 500n, 900n),
      } as never);
      const third = await client.createPaymentPayload(2, serverRequirements);
      expect(third.payload).toMatchObject({ type: "authorization" });
      if (third.payload.type !== "authorization") {
        throw new Error("expected server-mode authorization payload");
      }
      expect(third.payload.authorization.requestId).not.toBe(first.payload.authorization.requestId);
      await client.schemeHooks.onPaymentResponse!({
        paymentPayload: { accepted: serverRequirements, ...third },
        requirements: serverRequirements,
        settleResponse: await response(900n, 300n, 1_200n),
      } as never);
      expect([...records.values()][0]).toMatchObject({ chargedCumulativeAmount: "1200" });
    },
  );

  it("opens, replays, confirms, and advances a persisted channel", async () => {
    const { records, storage } = memoryStorage();
    const client = new BatchSvmScheme(payer, {
      channelStorage: storage,
      depositAmount: 3_000n,
      discoverChannels: false,
    });
    const opened = await client.createPaymentPayload(2, requirements());
    expect(opened.payload).toMatchObject({
      type: "deposit",
      deposit: { amount: "3000" },
      voucher: { maxClaimableAmount: "1000" },
    });

    await expect(client.createPaymentPayload(2, requirements())).resolves.toEqual(opened);
    await expect(client.createPaymentPayload(2, requirements({ amount: "2000" }))).rejects.toThrow(
      /pending allocation for a different amount/,
    );

    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: { accepted: requirements(), ...opened },
      requirements: requirements(),
      settleResponse: {
        extra: {
          chargedAmount: "1000",
          channelState: { chargedCumulativeAmount: "1000" },
          commitmentId: `${opened.payload.voucher.channelId}:1000`,
        },
        success: true,
      },
    } as never);
    expect([...records.values()][0]).toMatchObject({
      chargedCumulativeAmount: "1000",
      deposit: "3000",
    });

    const next = await client.createPaymentPayload(2, requirements());
    expect(next.payload).toMatchObject({
      type: "voucher",
      voucher: { maxClaimableAmount: "2000" },
    });
    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: { accepted: requirements(), ...next },
      requirements: requirements(),
      settleResponse: {
        extra: {
          chargedAmount: "1000",
          commitmentId: `${next.payload.voucher.channelId}:2000`,
        },
        success: true,
      },
    } as never);
    expect([...records.values()][0]).toMatchObject({
      chargedCumulativeAmount: "2000",
      deposit: "3000",
    });

    const invalidResponse = await client.createPaymentPayload(2, requirements());
    await expect(
      client.schemeHooks.onPaymentResponse!({
        paymentPayload: { accepted: requirements(), ...invalidResponse },
        requirements: requirements(),
        settleResponse: { extra: { chargedAmount: "bad" }, success: true },
      } as never),
    ).rejects.toThrow(/unexpected amount/);
  });

  it("treats the commitment identifier as opaque and requires only that it is non-empty", async () => {
    // Spec 4.4: `extra.commitmentId` MUST be non-empty; `channelId:cumulative`
    // is an example, not a format the client may insist on.
    const { records, storage } = memoryStorage();
    const client = new BatchSvmScheme(payer, {
      channelStorage: storage,
      depositAmount: 3_000n,
      discoverChannels: false,
    });
    const opened = await client.createPaymentPayload(2, requirements());
    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: { accepted: requirements(), ...opened },
      requirements: requirements(),
      settleResponse: {
        extra: { chargedAmount: "1000", commitmentId: "receipt-7f3a" },
        success: true,
      },
    } as never);
    expect([...records.values()][0]).toMatchObject({
      chargedCumulativeAmount: "1000",
      deposit: "3000",
    });

    const next = await client.createPaymentPayload(2, requirements());
    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: { accepted: requirements(), ...next },
      requirements: requirements(),
      settleResponse: { extra: { chargedAmount: "1000", commitmentId: "" }, success: true },
    } as never);
    // An empty identifier is not a confirmation: the watermark stays put.
    expect([...records.values()][0]).toMatchObject({ chargedCumulativeAmount: "1000" });
  });

  it("tops up an exhausted channel and commits only the signed deposit", async () => {
    const { records, storage } = memoryStorage();
    const client = new BatchSvmScheme(payer, {
      channelStorage: storage,
      depositAmount: 1_500n,
      discoverChannels: false,
    });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    const key = api.channelKey(requirements(), feePayer.address, 900);
    const tracker = new BatchChannelTracker(RECEIVER, config, payer, 1_000n);
    api.channels.set(key, { deposit: 1_000n, tracker });

    const topUp = await client.createPaymentPayload(2, requirements());
    expect(topUp.payload).toMatchObject({
      type: "deposit",
      deposit: { amount: "1500" },
      voucher: { maxClaimableAmount: "2000" },
    });
    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: { accepted: requirements(), ...topUp },
      requirements: requirements(),
      settleResponse: {
        extra: {
          chargedAmount: "1000",
          channelState: { balance: "999999", chargedCumulativeAmount: "2000" },
          commitmentId: `${RECEIVER}:2000`,
        },
        success: true,
      },
    } as never);
    expect(records.get(key)).toMatchObject({ chargedCumulativeAmount: "2000", deposit: "2500" });
  });

  it("tops up by the exact shortfall when the configured increment is smaller", async () => {
    const client = new BatchSvmScheme(payer, {
      depositAmount: 500n,
      discoverChannels: false,
    });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    const key = api.channelKey(requirements(), feePayer.address, 900);
    api.channels.set(key, {
      deposit: 1_000n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 1_000n),
    });
    await expect(client.createPaymentPayload(2, requirements())).resolves.toMatchObject({
      payload: { deposit: { amount: "1000" }, type: "deposit" },
    });
  });

  it("uses five request charges as the default top-up target", async () => {
    const client = new BatchSvmScheme(payer, { discoverChannels: false });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    api.channels.set(api.channelKey(requirements(), feePayer.address, 900), {
      deposit: 1_000n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 1_000n),
    });
    await expect(client.createPaymentPayload(2, requirements())).resolves.toMatchObject({
      payload: { deposit: { amount: "5000" }, type: "deposit" },
    });
  });

  it("honors a valid minDeposit hint within the local spend ceiling", async () => {
    const hinted = requirements({
      extra: { ...requirements().extra, minDeposit: "15000" },
    });
    const client = new BatchSvmScheme(payer, { discoverChannels: false });
    await expect(client.createPaymentPayload(2, hinted)).resolves.toMatchObject({
      payload: { deposit: { amount: "15000" }, type: "deposit" },
    });

    const capped = new BatchSvmScheme(payer, { discoverChannels: false });
    await expect(
      capped.createPaymentPayload(2, hinted, { maxAmountPerPayment: "2000" }),
    ).resolves.toMatchObject({
      payload: { deposit: { amount: "10000" }, type: "deposit" },
    });
  });

  it("falls back from malformed minDeposit and validates depositMultiplier", async () => {
    const malformed = requirements({
      extra: { ...requirements().extra, minDeposit: "500" },
    });
    const client = new BatchSvmScheme(payer, {
      depositPolicy: { depositMultiplier: 3 },
      discoverChannels: false,
    });
    await expect(client.createPaymentPayload(2, malformed)).resolves.toMatchObject({
      payload: { deposit: { amount: "3000" }, type: "deposit" },
    });
    expect(() => new BatchSvmScheme(payer, { depositPolicy: { depositMultiplier: 2 } })).toThrow(
      /integer >= 3/,
    );
  });

  it("rejects a required deposit above the spend-derived ceiling", async () => {
    const client = new BatchSvmScheme(payer, { discoverChannels: false });
    await expect(
      client.createPaymentPayload(2, requirements(), { maxAmountPerPayment: "100" }),
    ).rejects.toThrow(/Required deposit 1000 exceeds/);

    const malformedCap = new BatchSvmScheme(payer, { discoverChannels: false });
    await expect(
      malformedCap.createPaymentPayload(
        2,
        requirements({ extra: { ...requirements().extra, minDeposit: "not-an-amount" } }),
        { maxAmountPerPayment: "not-an-amount" },
      ),
    ).resolves.toMatchObject({
      payload: { deposit: { amount: "5000" }, type: "deposit" },
    });
  });

  it("treats empty and failed discovery scans as cache misses", async () => {
    const client = new BatchSvmScheme(payer);
    const api = internals(client);
    const terms = {
      feePayer: feePayer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    };
    await expect(api.discoverChannel(requirements(), terms)).resolves.toBeUndefined();
    vi.mocked(createRpcClient).mockReturnValue({
      getProgramAccounts: vi.fn(() => ({ send: vi.fn().mockRejectedValue(new Error("rpc")) })),
    } as never);
    await expect(api.discoverChannel(requirements(), terms)).resolves.toBeUndefined();
  });

  it("discovers only a channel that pays the route's payTo", async () => {
    const otherPayTo = (await generateKeyPairSigner()).address;
    const account = async (recipient: string, openSlot: bigint) => {
      const pubkey = await findPaymentChannelPda({
        authorizedSigner: payer.address,
        mint: MINT,
        openSlot,
        payee: feePayer.address,
        payer: payer.address,
        salt: 0n,
      });
      const data = getBase64Decoder().decode(
        getChannelEncoder().encode({
          authorizedSigner: payer.address as Address,
          bump: 0,
          closureStartedAt: 0n,
          deposit: 10_000n,
          discriminator: AccountDiscriminator.Channel,
          distributionHash: [...getChannelDistributionHash([{ bps: 10_000, recipient }])],
          gracePeriod: 900,
          mint: MINT as Address,
          openSlot,
          payee: feePayer.address as Address,
          payer: payer.address as Address,
          payerWithdrawnAt: 0n,
          rentPayer: feePayer.address as Address,
          salt: 0n,
          settlement: { payoutWatermark: 0n, settled: 0n },
          status: ChannelStatus.Open,
          version: 1,
        } as never),
      );
      return { account: { data: [data, "base64"], owner: PAYMENT_CHANNELS_PROGRAM_ID }, pubkey };
    };
    const ownChannel = await account(RECEIVER, 500n);
    // Newer, so it would win the openSlot ordering if payTo were not checked.
    const otherChannel = await account(otherPayTo, 600n);
    vi.mocked(createRpcClient).mockReturnValue({
      getProgramAccounts: vi.fn(() => ({
        send: vi.fn().mockResolvedValue([ownChannel, otherChannel]),
      })),
    } as never);
    const api = internals(new BatchSvmScheme(payer));
    const terms = {
      feePayer: feePayer.address,
      receiverAuthorizer: receiverAuthorizer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    };

    await expect(api.discoverChannel(requirements(), terms)).resolves.toMatchObject({
      tracker: { channelId: ownChannel.pubkey },
    });
    const elsewhere = (await generateKeyPairSigner()).address;
    await expect(
      api.discoverChannel(requirements({ payTo: elsewhere }), terms),
    ).resolves.toBeUndefined();
  });

  it("adopts a discovered channel before allocating a voucher", async () => {
    const { records, storage } = memoryStorage();
    const client = new BatchSvmScheme(payer, { channelStorage: storage });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    api.discoverChannel = vi.fn().mockResolvedValue({
      deposit: 5_000n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 1_000n),
    });
    await expect(client.createPaymentPayload(2, requirements())).resolves.toMatchObject({
      payload: { type: "voucher", voucher: { maxClaimableAmount: "2000" } },
    });
    expect([...records.values()][0]).toMatchObject({ chargedCumulativeAmount: "1000" });
  });

  it("preserves the spend-derived deposit ceiling after channel discovery", async () => {
    const client = new BatchSvmScheme(payer);
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    api.discoverChannel = vi.fn().mockResolvedValue({
      deposit: 0n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 0n),
    });
    await expect(
      client.createPaymentPayload(2, requirements(), { maxAmountPerPayment: "100" }),
    ).rejects.toThrow(/Required deposit 1000 exceeds/);
  });

  it("restores confirmed state after a failed request", async () => {
    const { records, storage } = memoryStorage();
    const client = new BatchSvmScheme(payer, { channelStorage: storage });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    const key = api.channelKey(requirements(), feePayer.address, 900);
    api.channels.set(key, {
      deposit: 5_000n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 1_000n),
    });
    const payment = await client.createPaymentPayload(2, requirements());
    await client.schemeHooks.onPaymentResponse!({
      paymentPayload: { accepted: requirements(), ...payment },
      requirements: requirements(),
      settleResponse: { success: false },
    } as never);
    expect(records.get(key)).toMatchObject({ chargedCumulativeAmount: "1000", deposit: "5000" });
  });

  it("rejects corrective responses without the required trustworthy state", async () => {
    const corrections = [
      { accepts: [requirements()], error: "other" },
      {
        accepts: [requirements()],
        error: "invalid_batch_settlement_svm_cumulative_amount_mismatch",
      },
      {
        accepts: [
          requirements({
            extra: {
              ...requirements().extra,
              channelState: {
                balance: "10000",
                channelId: RECEIVER,
                chargedCumulativeAmount: "1",
                totalClaimed: "2",
                withdrawRequestedAt: 0,
              },
            },
          }),
        ],
        error: "invalid_batch_settlement_svm_cumulative_amount_mismatch",
      },
    ];
    for (const paymentRequired of corrections) {
      const client = new BatchSvmScheme(payer, { discoverChannels: false });
      const payment = await client.createPaymentPayload(2, requirements());
      await expect(
        client.schemeHooks.onPaymentResponse!({
          paymentPayload: { accepted: requirements(), ...payment },
          paymentRequired: { ...paymentRequired, x402Version: 2 },
          requirements: requirements(),
          settleResponse: { success: false },
        } as never),
      ).resolves.toBeUndefined();
    }
  });

  it("hydrates confirmed and pending records and ignores unrelated responses", async () => {
    const { records, storage } = memoryStorage();
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    records.set("confirmed", {
      channelConfig: config,
      channelId: RECEIVER,
      chargedCumulativeAmount: "1000",
      deposit: "5000",
    });
    const client = new BatchSvmScheme(payer, { channelStorage: storage });
    await expect(internals(client).loadChannel("confirmed")).resolves.toMatchObject({
      deposit: 5_000n,
    });
    expect(await internals(client).loadChannel("confirmed")).toBeDefined();
    await expect(internals(client).loadChannel("missing")).resolves.toBeUndefined();
    await expect(
      client.schemeHooks.onPaymentResponse!({
        paymentPayload: {
          accepted: requirements(),
          payload: { type: "not-batch" },
          x402Version: 2,
        },
        requirements: requirements(),
      } as never),
    ).resolves.toBeUndefined();
    const voucher = await new BatchChannelTracker(RECEIVER, config, payer).previewVoucher(1_000n);
    await expect(
      client.schemeHooks.onPaymentResponse!({
        paymentPayload: {
          accepted: requirements(),
          payload: { channelConfig: config, type: "voucher", voucher },
          x402Version: 2,
        },
        requirements: requirements(),
        settleResponse: { success: false },
      } as never),
    ).resolves.toBeUndefined();
  });

  it("validates client terms and configuration boundaries", async () => {
    const client = new BatchSvmScheme(payer);
    const resolve = (value: PaymentRequirements) => internals(client).resolveTerms(value);
    await expect(resolve(requirements())).resolves.toMatchObject({
      feePayer: feePayer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
      withdrawDelay: 900,
    });
    await expect(
      resolve(
        requirements({
          extra: {
            ...requirements().extra,
            memo: "invoice",
            receiverAuthorizer: payer.address,
          },
        }),
      ),
    ).resolves.toMatchObject({ memo: "invoice", receiverAuthorizer: payer.address });
    const serverMode = requirements({
      extra: {
        ...requirements().extra,
        operator: feePayer.address,
        voucherSigner: "server",
      },
    });
    // Server mode is never implied by the 402: without a grant the terms are
    // refused even though every field is well-formed.
    await expect(resolve(serverMode)).rejects.toThrow(/Trust it explicitly/);
    await expect(
      internals(
        new BatchSvmScheme(payer, {
          // $0.005 in USDC (6 decimals) = 5000 atomic.
          serverSignedChannelsPolicy: {
            allowedOperators: [feePayer.address],
            maxDeposit: "$0.005",
          },
        }),
      ).resolveTerms(serverMode),
    ).resolves.toMatchObject({
      operator: feePayer.address,
      voucherSigner: "server",
      trust: { operator: feePayer.address, maxDeposit: 5_000n },
    });
    const invalid = [
      requirements({ extra: undefined }),
      requirements({ extra: { ...requirements().extra, paymentFlow: "upfront" } }),
      requirements({ extra: { ...requirements().extra, feePayer: "" } }),
      requirements({ extra: { ...requirements().extra, withdrawDelay: 899 } }),
      requirements({ extra: { ...requirements().extra, tokenProgram: payer.address } }),
      requirements({ extra: { ...requirements().extra, receiverAuthorizer: 1 } }),
      requirements({ extra: { ...requirements().extra, memo: 1 } }),
      requirements({ extra: { ...requirements().extra, voucherSigner: "other" } }),
      requirements({ extra: { ...requirements().extra, voucherSigner: "server" } }),
      requirements({ extra: { ...requirements().extra, operator: feePayer.address } }),
    ];
    for (const value of invalid) await expect(resolve(value)).rejects.toThrow();

    vi.mocked(fetchMint).mockResolvedValueOnce({ programAddress: payer.address } as never);
    await expect(resolve(requirements())).rejects.toThrow(/does not own/);
    await expect(
      new BatchSvmScheme(payer, { salt: "bad" }).createPaymentPayload(2, requirements()),
    ).rejects.toThrow();
    await expect(
      new BatchSvmScheme(payer, {
        depositAmount: 999n,
        discoverChannels: false,
      }).createPaymentPayload(2, requirements()),
    ).rejects.toThrow(/must cover/);
    await expect(
      new BatchSvmScheme(payer).createPaymentPayload(2, requirements({ amount: "0" })),
    ).rejects.toThrow(/must be positive/);
    await expect(
      new BatchSvmScheme(payer, { discoverChannels: false }).createPaymentPayload(
        2,
        requirements(),
      ),
    ).resolves.toMatchObject({ payload: { deposit: { amount: "5000" }, type: "deposit" } });
  });

  it("builds a refund from a cached channel and rejects a missing one", async () => {
    const client = new BatchSvmScheme(payer, { discoverChannels: false });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      withdrawDelay: 900,
    };
    const key = api.channelKey(requirements(), feePayer.address, 900);
    api.channels.set(key, {
      deposit: 5_000n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 1_000n),
    });
    const cooperative = await client.createRefundPayload(2, requirements());
    expect(cooperative).toMatchObject({
      x402Version: 2,
      payload: { type: "refund", voucher: { channelId: RECEIVER, maxClaimableAmount: "1000" } },
    });
    expect(cooperative.payload).not.toHaveProperty("transaction");
    const fallback = await client.createRefundPayload(2, requirements(), {
      withTransaction: true,
    });
    expect(fallback.payload).toMatchObject({
      transaction: expect.any(String),
      voucher: { maxClaimableAmount: "1000" },
    });

    api.channels.set(key, {
      deposit: 5_000n,
      tracker: new BatchChannelTracker(
        RECEIVER,
        { ...config, payerAuthorizer: payer.address, voucherSigner: "server" },
        payer,
        1_000n,
      ),
    });
    const serverRefund = await client.createRefundPayload(2, requirements());
    expect(serverRefund.payload).toMatchObject({
      authorization: { authorizedAmount: "0", channelId: RECEIVER },
      type: "refund",
    });
    expect(serverRefund.payload).not.toHaveProperty("voucher");
    await expect(
      new BatchSvmScheme(payer, { discoverChannels: false }).createRefundPayload(2, requirements()),
    ).rejects.toThrow(/no batch-settlement channel/);
  });

  it("refunds a client-signed channel when the probe lists server-signed first", async () => {
    const operator = await generateKeyPairSigner();
    const client = new BatchSvmScheme(payer, { discoverChannels: false });
    const api = internals(client);
    const config: BatchChannelConfig = {
      openSlot: 123,
      payer: payer.address,
      payerAuthorizer: payer.address,
      receiver: RECEIVER,
      receiverAuthorizer: receiverAuthorizer.address,
      salt: "0",
      token: MINT,
      voucherSigner: "client",
      withdrawDelay: 900,
    };
    const clientRequirements = requirements();
    const key = api.channelKey(clientRequirements, feePayer.address, 900);
    api.channels.set(key, {
      deposit: 5_000n,
      tracker: new BatchChannelTracker(RECEIVER, config, payer, 1_000n),
    });
    const serverFirstProbe = requirements({
      extra: {
        ...clientRequirements.extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    });
    const cooperative = await client.createRefundPayload(2, serverFirstProbe);
    expect(cooperative).toMatchObject({
      x402Version: 2,
      payload: { type: "refund", voucher: { channelId: RECEIVER, maxClaimableAmount: "1000" } },
    });
  });

  it("refunds a persisted server-signed channel after restart without discovery", async () => {
    const operator = await generateKeyPairSigner();
    const { records, storage } = memoryStorage();
    const serverRequirements = requirements({
      extra: {
        ...requirements().extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    });
    const client = new BatchSvmScheme(payer, {
      channelStorage: storage,
      discoverChannels: false,
      serverSignedChannelsPolicy: { allowedOperators: [operator.address] },
    });
    const api = internals(client);
    const key = api.channelKey(serverRequirements, feePayer.address, 900);
    records.set(key, {
      channelConfig: {
        openSlot: 123,
        payer: payer.address,
        payerAuthorizer: operator.address,
        receiver: RECEIVER,
        receiverAuthorizer: receiverAuthorizer.address,
        salt: "0",
        token: MINT,
        voucherSigner: "server",
        withdrawDelay: 900,
      },
      channelId: RECEIVER,
      chargedCumulativeAmount: "1000",
      deposit: "5000",
    });

    await expect(
      new BatchSvmScheme(payer, {
        channelStorage: storage,
        discoverChannels: false,
      }).createRefundPayload(2, serverRequirements),
    ).rejects.toBeInstanceOf(NoBatchChannelToRefundError);
    expect(storage.get).not.toHaveBeenCalledWith(key);
    vi.clearAllMocks();

    const restarted = new BatchSvmScheme(payer, {
      channelStorage: storage,
      discoverChannels: false,
      serverSignedChannelsPolicy: { allowedOperators: [operator.address] },
    });
    const cooperative = await restarted.createRefundPayload(2, serverRequirements);

    expect(cooperative).toMatchObject({
      x402Version: 2,
      payload: {
        authorization: { authorizedAmount: "0", channelId: RECEIVER },
        type: "refund",
      },
    });
    expect(storage.get).toHaveBeenCalledWith(key);
    expect(storage.set).not.toHaveBeenCalled();
    expect(records.size).toBe(1);
  });

  it("reports no channel when the probe is server-signed and nothing is open", async () => {
    const operator = await generateKeyPairSigner();
    const client = new BatchSvmScheme(payer, { discoverChannels: false });
    const serverFirstProbe = requirements({
      extra: {
        ...requirements().extra,
        operator: operator.address,
        voucherSigner: "server",
      },
    });
    await expect(client.createRefundPayload(2, serverFirstProbe)).rejects.toBeInstanceOf(
      NoBatchChannelToRefundError,
    );
  });
});
