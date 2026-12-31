import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AttoNodeHttpError,
  ExactAttoFacilitatorScheme,
  InMemoryAttoSettlementStore,
  type AttoAccount,
  type AttoSettlementClaim,
  type AttoSettlementStore,
  type AttoTransaction,
} from "../../src";
import { ACCOUNT, HASH, NOW, REQUIREMENTS, TRANSACTION, envelope, variedBlock } from "../fixture";

const key = { network: "atto:local", hash: HASH } as const;
const secondKey = { ...key, hash: "01".repeat(32) };
const thirdKey = { ...key, hash: "02".repeat(32) };
const createNode = () => ({
  getAccount: vi.fn<() => Promise<AttoAccount | null>>().mockResolvedValue(ACCOUNT),
  getTransaction: vi.fn<() => Promise<AttoTransaction | null>>().mockResolvedValue(null),
  submitTransaction: vi.fn<() => Promise<AttoTransaction | null>>().mockResolvedValue(TRANSACTION),
});

const makeClaim = (
  id: string,
  state: AttoSettlementClaim["state"] = "in-flight",
): AttoSettlementClaim => ({ id, state, terms: "terms" });

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => vi.restoreAllMocks());

describe("Atto facilitator verification", () => {
  it.each<{
    name: string;
    reason: string;
    payment?: PaymentPayload;
    requirements?: PaymentRequirements;
  }>([
    { name: "v1", payment: { ...envelope(), x402Version: 1 }, reason: "invalid_x402_version" },
    { name: "scheme", requirements: { ...REQUIREMENTS, scheme: "upto" }, reason: "invalid_scheme" },
    {
      name: "CAIP-2 network",
      requirements: { ...REQUIREMENTS, network: "atto:unknown" },
      reason: "invalid_network",
    },
    {
      name: "native network",
      payment: envelope(variedBlock({ network: "BETA" })),
      reason: "invalid_network",
    },
    {
      name: "asset",
      requirements: { ...REQUIREMENTS, asset: "USD" },
      reason: "invalid_payment_requirements",
    },
    {
      name: "noncanonical amount",
      requirements: { ...REQUIREMENTS, amount: "0200" },
      reason: "invalid_payment_requirements",
    },
    {
      name: "payTo checksum",
      requirements: { ...REQUIREMENTS, payTo: "atto://abc" },
      reason: "invalid_payment_requirements",
    },
    {
      name: "timeout",
      requirements: { ...REQUIREMENTS, maxTimeoutSeconds: Infinity },
      reason: "invalid_payment_requirements",
    },
    {
      name: "zero timeout",
      requirements: { ...REQUIREMENTS, maxTimeoutSeconds: 0 },
      reason: "invalid_payment_requirements",
    },
    {
      name: "fractional timeout",
      requirements: { ...REQUIREMENTS, maxTimeoutSeconds: 0.1 },
      reason: "invalid_payment_requirements",
    },
    {
      name: "transfer method",
      requirements: { ...REQUIREMENTS, extra: { assetTransferMethod: "other" } },
      reason: "invalid_payment_requirements",
    },
    {
      name: "flow",
      requirements: { ...REQUIREMENTS, extra: { paymentFlow: "upfront" } },
      reason: "invalid_payment_requirements",
    },
    {
      name: "non-empty splits",
      requirements: {
        ...REQUIREMENTS,
        extra: { splits: [{ payTo: TRANSACTION.block.address, amount: "1" }] },
      },
      reason: "invalid_payment_requirements",
    },
    {
      name: "malformed splits in accepted terms",
      payment: envelope(TRANSACTION, { ...REQUIREMENTS, extra: { splits: {} } }),
      reason: "invalid_payment_requirements",
    },
    {
      name: "accepted terms",
      payment: envelope(TRANSACTION, { ...REQUIREMENTS, maxTimeoutSeconds: 61 }),
      reason: "invalid_payment_requirements",
    },
    { name: "transaction", payment: envelope(null), reason: "invalid_payload" },
    { name: "block", payment: envelope({ block: [] }), reason: "invalid_payload" },
    {
      name: "native height",
      payment: envelope(variedBlock({ height: "1" })),
      reason: "invalid_payload",
    },
    {
      name: "signature shape",
      payment: envelope({ ...TRANSACTION, signature: "00" }),
      reason: "invalid_payload",
    },
    {
      name: "recipient",
      payment: envelope(
        variedBlock({
          receiverAddress: TRANSACTION.block.address,
          address: TRANSACTION.block.receiverAddress,
        }),
      ),
      reason: "invalid_exact_atto_recipient_mismatch",
    },
    {
      name: "amount",
      payment: envelope(variedBlock({ amount: "499999999" })),
      reason: "invalid_exact_atto_amount_mismatch",
    },
    {
      name: "overpayment",
      payment: envelope(variedBlock({ amount: "500000001" })),
      reason: "invalid_exact_atto_amount_mismatch",
    },
    {
      name: "signature",
      payment: envelope({ ...TRANSACTION, signature: "00".repeat(64) }),
      reason: "invalid_exact_atto_signature",
    },
    {
      name: "proof-of-work",
      payment: envelope({ ...TRANSACTION, work: "00".repeat(8) }),
      reason: "invalid_exact_atto_pow",
    },
  ])(
    "rejects $name offline in verify and settle",
    async ({ payment = envelope(), requirements = REQUIREMENTS, reason }) => {
      const nodeClient = createNode();
      const facilitator = new ExactAttoFacilitatorScheme({
        nodeClient,
        store: new InMemoryAttoSettlementStore(),
      });
      await expect(facilitator.verify(payment, requirements)).resolves.toMatchObject({
        isValid: false,
        invalidReason: reason,
      });
      await expect(facilitator.settle(payment, requirements)).resolves.toMatchObject({
        success: false,
        errorReason: reason,
      });
      expect(nodeClient.getAccount).not.toHaveBeenCalled();
      expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
    },
  );

  it.each<{
    name: string;
    account: AttoAccount | null;
    now?: number;
    reason: string;
  }>([
    { name: "unopened payer", account: null, reason: "invalid_exact_atto_chain_state" },
    {
      name: "height mismatch",
      account: { ...ACCOUNT, height: 2n },
      reason: "invalid_exact_atto_chain_state",
    },
    {
      name: "previous mismatch",
      account: { ...ACCOUNT, lastTransactionHash: "00".repeat(32) },
      reason: "invalid_exact_atto_chain_state",
    },
    {
      name: "newer account version",
      account: { ...ACCOUNT, version: 1 },
      reason: "invalid_exact_atto_chain_state",
    },
    {
      name: "underfunded payer",
      account: { ...ACCOUNT, balance: 499999999n },
      reason: "insufficient_funds",
    },
    {
      name: "balance conservation",
      account: { ...ACCOUNT, balance: ACCOUNT.balance + 1n },
      reason: "invalid_exact_atto_chain_state",
    },
    {
      name: "nonmonotonic timestamp",
      account: { ...ACCOUNT, lastTransactionTimestamp: BigInt(NOW) },
      reason: "invalid_exact_atto_timestamp",
    },
    {
      name: "future skew",
      account: ACCOUNT,
      now: NOW - 60001,
      reason: "invalid_exact_atto_timestamp",
    },
    {
      name: "expired acceptance",
      account: ACCOUNT,
      now: NOW + 60001,
      reason: "invalid_exact_atto_timestamp",
    },
  ])("rejects $name against current state", async ({ account, now, reason }) => {
    if (now !== undefined) vi.mocked(Date.now).mockReturnValue(now);
    const nodeClient = createNode();
    nodeClient.getAccount.mockResolvedValue(account);
    const facilitator = new ExactAttoFacilitatorScheme({
      nodeClient,
      store: new InMemoryAttoSettlementStore(),
    });
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      isValid: false,
      invalidReason: reason,
    });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: false,
      errorReason: reason,
    });
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
  });

  it("exposes keyless metadata and does not claim keys on verification", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    expect(facilitator.getExtra("atto:local")).toBeUndefined();
    expect(facilitator.getSigners("atto:local")).toEqual([]);
    const explicit = {
      ...REQUIREMENTS,
      extra: { assetTransferMethod: "native", paymentFlow: "authorization", splits: [] },
    };
    await expect(facilitator.verify(envelope(), explicit)).resolves.toMatchObject({
      isValid: true,
    });
    await expect(store.get(key)).resolves.toBeUndefined();
    await expect(facilitator.settle(envelope(), explicit)).resolves.toMatchObject({
      success: true,
      transaction: HASH,
    });
  });

  it("fails closed on unavailable state and releases a pre-broadcast claim", async () => {
    const nodeClient = createNode();
    nodeClient.getAccount.mockRejectedValue(new Error("offline"));
    const store = new InMemoryAttoSettlementStore();
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      invalidReason: "unexpected_verify_error",
    });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "unexpected_settle_error",
    });
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
    await expect(store.get(key)).resolves.toBeUndefined();
    nodeClient.getAccount.mockResolvedValue(ACCOUNT);
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: true,
    });
  });

  it("short-circuits in-flight claims in verify without querying confirmation history", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    await store.claim(key, makeClaim("owner", "in-flight"));
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "unexpected_verify_error",
    });
    expect(nodeClient.getTransaction).not.toHaveBeenCalled();
  });

  it("reports chain state when verify observes confirmation of a submitted claim", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    await store.claim(key, makeClaim("owner", "submitted"));
    nodeClient.getTransaction.mockResolvedValueOnce(TRANSACTION);
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_atto_chain_state",
    });
  });

  it("delegates rejected claims in verify to preflight and falls back to chain state", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    await store.claim(key, makeClaim("owner", "rejected"));
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_atto_chain_state",
    });
    vi.mocked(Date.now).mockReturnValue(NOW + 60_001);
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_atto_timestamp",
    });
  });
});

describe("Atto settlement claims", () => {
  it("rejects a competing settlement during preflight", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    let startPreflight!: () => void;
    const entered = new Promise<void>(resolve => {
      startPreflight = resolve;
    });
    let finishPreflight!: (account: AttoAccount) => void;
    const preflight = new Promise<AttoAccount>(resolve => {
      finishPreflight = resolve;
    });
    nodeClient.getAccount.mockImplementationOnce(async () => {
      startPreflight();
      return preflight;
    });

    const first = facilitator.settle(envelope(), REQUIREMENTS);
    await entered;
    await expect(store.get(key)).resolves.toMatchObject({ state: "in-flight" });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
    finishPreflight(ACCOUNT);
    await expect(first).resolves.toMatchObject({ success: true });
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns duplicate_settlement when atomic claim loses to another owner", async () => {
    const nodeClient = createNode();
    const base = new InMemoryAttoSettlementStore();
    const store: AttoSettlementStore = {
      get: k => base.get(k),
      claim: async () => makeClaim("winner", "submitted"),
      markSubmitted: (k, id) => base.markSubmitted(k, id),
      markFinal: (k, id, state) => base.markFinal(k, id, state),
      release: (k, id) => base.release(k, id),
    };
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    expect(nodeClient.getTransaction).not.toHaveBeenCalled();
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
  });

  it("releases a fresh claim if store.claim or store.markSubmitted throws", async () => {
    const nodeClient = createNode();
    const base = new InMemoryAttoSettlementStore();
    const release = vi.spyOn(base, "release");
    const store: AttoSettlementStore = {
      get: k => base.get(k),
      claim: async (k, claim) => {
        await base.claim(k, claim);
        throw new Error("lost claim ack");
      },
      markSubmitted: (k, id) => base.markSubmitted(k, id),
      markFinal: (k, id, state) => base.markFinal(k, id, state),
      release: (k, id) => base.release(k, id),
    };
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "unexpected_settle_error",
    });
    expect(release).toHaveBeenCalledTimes(1);
    await expect(base.get(key)).resolves.toBeUndefined();

    store.claim = (k, claim) => base.claim(k, claim);
    store.markSubmitted = async () => {
      throw new Error("markSubmitted failed");
    };
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "unexpected_settle_error",
    });
    expect(release).toHaveBeenCalledTimes(2);
    await expect(base.get(key)).resolves.toBeUndefined();
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
  });

  it("submits once if the store committed markSubmitted but lost the acknowledgement", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    const markSubmitted = store.markSubmitted.bind(store);
    vi.spyOn(store, "markSubmitted").mockImplementationOnce(async (k, id) => {
      await markSubmitted(k, id);
      throw new Error("lost acknowledgement");
    });
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: true,
      transaction: HASH,
    });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("never submits if markSubmitted loses the claim", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    vi.spyOn(store, "markSubmitted").mockResolvedValueOnce(false);
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
  });

  it("rejects without broadcasting when the deadline expires before submitTransaction", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    const baseMarkSubmitted = store.markSubmitted.bind(store);
    vi.spyOn(store, "markSubmitted").mockImplementationOnce(async (k, id) => {
      const ok = await baseMarkSubmitted(k, id);
      vi.mocked(Date.now).mockReturnValue(NOW + 60_001);
      return ok;
    });
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "invalid_exact_atto_timestamp",
    });
    await expect(store.get(key)).resolves.toMatchObject({ state: "rejected" });
    expect(nodeClient.submitTransaction).not.toHaveBeenCalled();
  });

  it("gives a retry and the original broadcaster only one confirmation winner", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    const one = new ExactAttoFacilitatorScheme({ nodeClient, store });
    const two = new ExactAttoFacilitatorScheme({ nodeClient, store });
    let startBroadcast!: () => void;
    const entered = new Promise<void>(resolve => {
      startBroadcast = resolve;
    });
    let finishBroadcast!: (transaction: AttoTransaction) => void;
    const broadcast = new Promise<AttoTransaction>(resolve => {
      finishBroadcast = resolve;
    });
    nodeClient.submitTransaction.mockImplementation(async () => {
      startBroadcast();
      return broadcast;
    });

    const first = one.settle(envelope(), REQUIREMENTS);
    await entered;
    await expect(store.get(key)).resolves.toMatchObject({ state: "submitted" });
    await expect(two.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
    });

    // A retry with mismatched payment terms is rejected as duplicate_settlement.
    const altered = { ...REQUIREMENTS, maxTimeoutSeconds: 61 };
    await expect(two.settle(envelope(TRANSACTION, altered), altered)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });

    nodeClient.getTransaction.mockResolvedValue(TRANSACTION);
    await expect(two.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: true,
      transaction: HASH,
      network: key.network,
      payer: TRANSACTION.block.address,
    });
    finishBroadcast(TRANSACTION);
    await expect(first).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    await expect(two.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      invalidReason: "invalid_exact_atto_chain_state",
    });
    await expect(two.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("recovers once after confirmation succeeds and recording the outcome fails", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore();
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    const markFinal = vi.spyOn(store, "markFinal");
    nodeClient.submitTransaction.mockImplementationOnce(async () => {
      nodeClient.getTransaction.mockResolvedValue(TRANSACTION);
      markFinal.mockRejectedValueOnce(new Error("store unavailable after broadcast"));
      return TRANSACTION;
    });

    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
      transaction: HASH,
    });
    await expect(store.get(key)).resolves.toMatchObject({ state: "submitted" });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: true,
      transaction: HASH,
    });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "duplicate_settlement",
    });
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("observes submitted retries before deadline and frontier checks and allows only one success", async () => {
    const nodeClient = createNode();
    const facilitator = new ExactAttoFacilitatorScheme({
      nodeClient,
      store: new InMemoryAttoSettlementStore(),
    });
    nodeClient.submitTransaction.mockRejectedValue(new Error("response was lost"));
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
      transaction: HASH,
      network: key.network,
    });
    nodeClient.getTransaction.mockResolvedValue(variedBlock({ balance: "9500000001" }));
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      invalidReason: "unexpected_verify_error",
    });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
    });
    nodeClient.getTransaction.mockResolvedValue(TRANSACTION);
    nodeClient.getAccount.mockRejectedValue(new Error("frontier should not be read"));
    vi.mocked(Date.now).mockReturnValue(NOW + 1_000_000);
    const results = await Promise.all([
      facilitator.settle(envelope(), REQUIREMENTS),
      facilitator.settle(envelope(), REQUIREMENTS),
    ]);
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(results.filter(result => result.errorReason === "duplicate_settlement")).toHaveLength(1);
    expect(nodeClient.getAccount).toHaveBeenCalledTimes(2);
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("reconciles a 400 and a stream confirmation with the wrong block hash", async () => {
    const nodeClient = createNode();
    nodeClient.submitTransaction
      .mockRejectedValueOnce(new AttoNodeHttpError(400))
      .mockResolvedValueOnce(variedBlock({ height: "3" }));
    nodeClient.getTransaction.mockResolvedValue(TRANSACTION);
    for (let attempt = 0; attempt < 2; attempt++) {
      const facilitator = new ExactAttoFacilitatorScheme({
        nodeClient,
        store: new InMemoryAttoSettlementStore(),
      });
      await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
        success: true,
        transaction: HASH,
      });
    }
    expect(nodeClient.getTransaction).toHaveBeenCalledTimes(2);
  });

  it("keeps a 400 pending until evidence excludes confirmation", async () => {
    const nodeClient = createNode();
    nodeClient.submitTransaction.mockRejectedValue(new AttoNodeHttpError(400));
    await expect(
      new ExactAttoFacilitatorScheme({
        nodeClient,
        store: new InMemoryAttoSettlementStore(),
      }).settle(envelope(), REQUIREMENTS),
    ).resolves.toMatchObject({ errorReason: "settlement_pending" });
    nodeClient.getAccount.mockResolvedValueOnce(ACCOUNT).mockResolvedValueOnce({
      ...ACCOUNT,
      height: 2n,
      lastTransactionHash: "01".repeat(32),
    });
    const facilitator = new ExactAttoFacilitatorScheme({
      nodeClient,
      store: new InMemoryAttoSettlementStore(),
    });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "invalid_exact_atto_chain_state",
    });
    await expect(facilitator.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      invalidReason: "invalid_exact_atto_chain_state",
    });
  });

  it.each(
    [
      { error: "timeout", submissionError: new Error("timeout") },
      { error: "429", submissionError: new AttoNodeHttpError(429) },
      { error: "503", submissionError: new AttoNodeHttpError(503) },
    ].flatMap(retry => [2n, 3n].map(height => ({ ...retry, height }))),
  )(
    "rejects a retry after $error if the signed SEND lost its slot (height $height)",
    async ({ height, submissionError }) => {
      const nodeClient = createNode();
      nodeClient.submitTransaction.mockRejectedValue(submissionError);
      const store = new InMemoryAttoSettlementStore();
      const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
      await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
        errorReason: "settlement_pending",
      });
      nodeClient.getAccount.mockResolvedValue({
        ...ACCOUNT,
        height,
        lastTransactionHash: "01".repeat(32),
      });

      await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
        errorReason: "invalid_exact_atto_chain_state",
      });
      await expect(store.get(key)).resolves.toMatchObject({ state: "rejected" });
      expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
    },
  );

  it("rechecks the original SEND when the frontier matches or advances past its height", async () => {
    const nodeClient = createNode();
    nodeClient.submitTransaction.mockResolvedValue(null);
    const store = new InMemoryAttoSettlementStore();
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
    });
    nodeClient.getAccount.mockResolvedValueOnce({
      ...ACCOUNT,
      height: 2n,
      lastTransactionHash: HASH,
    });
    nodeClient.getTransaction.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
    });

    nodeClient.getAccount.mockResolvedValueOnce({ ...ACCOUNT, height: 3n });
    nodeClient.getTransaction.mockResolvedValueOnce(null).mockResolvedValueOnce(TRANSACTION);
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: true,
      transaction: HASH,
    });
    await expect(store.get(key)).resolves.toMatchObject({ state: "confirmed" });
  });

  it("keeps a retry pending when the frontier is behind, missing, or unavailable", async () => {
    const nodeClient = createNode();
    nodeClient.submitTransaction.mockRejectedValue(new AttoNodeHttpError(503));
    const store = new InMemoryAttoSettlementStore();
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
    });
    nodeClient.getAccount
      .mockResolvedValueOnce(ACCOUNT)
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("account lookup unavailable"));
    for (let retry = 0; retry < 3; retry++) {
      await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
        errorReason: "settlement_pending",
        transaction: HASH,
      });
      await expect(store.get(key)).resolves.toMatchObject({ state: "submitted" });
    }
    nodeClient.getTransaction.mockRejectedValueOnce(new Error("history lookup unavailable"));
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "settlement_pending",
    });
    expect(nodeClient.getAccount).toHaveBeenCalledTimes(5);
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("cannot rebroadcast an evicted confirmed SEND or evict unresolved claims", async () => {
    const nodeClient = createNode();
    const store = new InMemoryAttoSettlementStore(1);
    const facilitator = new ExactAttoFacilitatorScheme({ nodeClient, store });
    expect(() => new InMemoryAttoSettlementStore(0)).toThrow("capacity");
    await store.claim(secondKey, makeClaim("owner", "submitted"));
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "unexpected_settle_error",
    });
    await expect(store.claim(thirdKey, makeClaim("also-submitted"))).resolves.toBe(
      "capacity-exceeded",
    );
    await expect(store.markSubmitted(secondKey, "owner")).resolves.toBe(false);
    await expect(store.markFinal(secondKey, "different", "confirmed")).resolves.toBe(false);
    await store.release(secondKey, "owner");
    await expect(store.get(secondKey)).resolves.toMatchObject({ state: "submitted" });
    await expect(store.markFinal(secondKey, "owner", "confirmed")).resolves.toBe(true);
    await expect(store.markFinal(secondKey, "owner", "confirmed")).resolves.toBe(false);

    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      success: true,
    });
    await store.claim(secondKey, makeClaim("in-flight"));
    await expect(store.get(key)).resolves.toBeUndefined();
    await store.release(secondKey, "in-flight");
    nodeClient.getAccount.mockResolvedValue({ ...ACCOUNT, height: 2n, lastTransactionHash: HASH });
    await expect(facilitator.settle(envelope(), REQUIREMENTS)).resolves.toMatchObject({
      errorReason: "invalid_exact_atto_chain_state",
    });
    expect(nodeClient.submitTransaction).toHaveBeenCalledTimes(1);
  });

  it("returns invalid_network for unconfigured nodeUrls and ignores undefined nodeClient", async () => {
    const store = new InMemoryAttoSettlementStore();
    const getSpy = vi.spyOn(store, "get");
    const claimSpy = vi.spyOn(store, "claim");
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    try {
      const nodeUrls: Partial<Record<"atto:beta" | "atto:local", string>> = {
        "atto:beta": "https://beta.example",
      };
      const partial = new ExactAttoFacilitatorScheme({ nodeUrls, store });
      nodeUrls["atto:local"] = "https://late.example";
      await expect(partial.verify(envelope(), REQUIREMENTS)).resolves.toEqual({
        isValid: false,
        invalidReason: "invalid_network",
        payer: TRANSACTION.block.address,
      });
      await expect(partial.settle(envelope(), REQUIREMENTS)).resolves.toEqual({
        success: false,
        errorReason: "invalid_network",
        transaction: "",
        network: REQUIREMENTS.network,
        payer: TRANSACTION.block.address,
      });
      expect(getSpy).not.toHaveBeenCalled();
      expect(claimSpy).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      const withUndefinedClient = new ExactAttoFacilitatorScheme({
        nodeUrl: "https://node.example",
        nodeClient: undefined,
        store,
      } as unknown as ConstructorParameters<typeof ExactAttoFacilitatorScheme>[0]);
      await expect(withUndefinedClient.verify(envelope(), REQUIREMENTS)).resolves.toMatchObject({
        isValid: false,
        invalidReason: "invalid_exact_atto_chain_state",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
