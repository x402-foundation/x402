import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyAlgorithm, PrivateKey, type Transaction } from "casper-js-sdk";
import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import type { PaymentPayload, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { UptoCasperScheme, type UptoCasperSchemeConfig } from "../../src/upto/facilitator/scheme";
import { UptoCasperScheme as UptoClientScheme } from "../../src/upto/client/scheme";
import { dedupeExpiry } from "../../src/upto/facilitator/settle";
import * as errors from "../../src/upto/facilitator/errors";
import type { ChainReader, ChainView } from "../../src/upto/facilitator/state";
import { buildUptoPermit2Digest } from "../../src/permit2";
import {
  CasperTransactionExecutionError,
  CasperTransactionRejectedError,
  toClientCasperSigner,
} from "../../src/signer";
import {
  DEFAULT_UPTO_PAYMENT_MOTES,
  SETTLEMENT_TTL_MS,
  UPTO_CONTRACTS_BY_NETWORK,
} from "../../src/constants";
import { SettlementCache } from "../../src/settlementCache";
import { ForeignExecutionError, ForeignRejectedError } from "./foreignSignerErrors";
import { bytesToHex } from "../../src/utils";
import type {
  FacilitatorCasperSigner,
  UptoCasperPayload,
  UptoPermit2Authorization,
} from "../../src/types";

const NETWORK = "casper:casper-test";
const ASSET = "0cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52";
const PAY_TO = "0076d080b4e769f0b29c77fc6472d6e425710840c2f46a4506e5544d2ce34f43a3";
const AMOUNT = "1000000";
const RPC_URL = "http://rpc.invalid/rpc";
const NOW_MS = 1_800_000_000_000;
const NOW = BigInt(NOW_MS / 1000);
const HOUR_MS = 3_600_000;
const CONTRACTS = UPTO_CONTRACTS_BY_NETWORK[NETWORK];

const payerKey = PrivateKey.fromHex("01".repeat(32), KeyAlgorithm.ED25519);
const facilitatorKey = PrivateKey.fromHex("02".repeat(32), KeyAlgorithm.ED25519);
const otherKey = PrivateKey.fromHex("03".repeat(32), KeyAlgorithm.ED25519);
const FACILITATOR = "00" + facilitatorKey.publicKey.accountHash().toHex();

type Fixture = {
  scheme: UptoCasperScheme;
  signer: { [K in keyof FacilitatorCasperSigner]: ReturnType<typeof vi.fn> };
  cache: SettlementCache;
  pending: PendingSettlementStore;
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  view: ChainView;
  reader: ReturnType<typeof vi.fn>;
  payer: string;
};

const p = (f: Fixture) => f.payload.payload as unknown as UptoCasperPayload;
const auth = (f: Fixture): UptoPermit2Authorization => p(f).permit2Authorization;
const dedupeKey = (f: Fixture) => `${NETWORK}:${auth(f).from}:${auth(f).nonce}`.toLowerCase();
const pendingKey = (f: Fixture) => p(f).signature.toLowerCase();
const signedTx = (f: Fixture, call = 0) =>
  f.signer.signTransaction.mock.calls[call][0] as Transaction;
const putTx = (f: Fixture, call = 0) => f.signer.putTransaction.mock.calls[call][1] as Transaction;
const settle = (f: Fixture) => f.scheme.settle(f.payload, f.requirements);
/** Whether the authorization is still tracked (marks it if it is not). */
const isTracked = (f: Fixture) => f.cache.isDuplicateUntil(dedupeKey(f), NOW_MS + HOUR_MS);

/**
 * Builds a fixture whose payload is signed by the real upto client, whose chain
 * view accepts it and whose signer signs, broadcasts and confirms.
 *
 * @param config - Facilitator scheme config; cache and pending store default to fresh ones.
 * @returns Fixture.
 */
async function newFixture(config: UptoCasperSchemeConfig = {}): Promise<Fixture> {
  const requirements: PaymentRequirements = {
    scheme: "upto",
    network: NETWORK,
    asset: ASSET,
    amount: AMOUNT,
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    extra: { facilitatorAddress: FACILITATOR },
  };
  const clientSigner = toClientCasperSigner(payerKey);
  const result = await new UptoClientScheme(clientSigner).createPaymentPayload(2, requirements);
  const signer = {
    getNetworkConfig: vi.fn(async () => ({ chainName: "casper-test", rpcUrl: RPC_URL })),
    getAddresses: vi.fn(() => [FACILITATOR]),
    getPublicKeyHex: vi.fn(() => facilitatorKey.publicKey.toHex()),
    getSpeculativeRpcUrl: vi.fn((): string | undefined => undefined),
    signTransaction: vi.fn(async (tx: Transaction) => tx.sign(facilitatorKey)),
    putTransaction: vi.fn(async (_network: string, tx: Transaction) => tx.hash.toHex()),
    waitForTransaction: vi.fn(async () => {}),
  };
  const cache = config.settlementCache ?? new SettlementCache();
  const pending = config.pendingSettlementStore ?? new InMemoryPendingSettlementStore();
  const f = {
    scheme: new UptoCasperScheme(signer as unknown as FacilitatorCasperSigner, {
      ...config,
      settlementCache: cache,
      pendingSettlementStore: pending,
    }),
    signer,
    cache,
    pending,
    payload: { x402Version: 2, accepted: { ...requirements }, payload: result.payload },
    requirements,
    view: {
      chainTime: NOW,
      nonceUsed: false,
      paused: false,
      allowance: 1_000_000n,
      balance: 1_000_000n,
    },
    payer: clientSigner.accountAddress(),
  } as Fixture;
  f.reader = vi.fn(async () => ({ ...f.view }));
  (f.scheme as unknown as { chainReader: ChainReader }).chainReader =
    f.reader as unknown as ChainReader;
  return f;
}

/**
 * Re-signs the fixture's (edited) authorization with the payer key.
 *
 * @param f - Fixture.
 */
function resign(f: Fixture) {
  const digest = buildUptoPermit2Digest(NETWORK, CONTRACTS.permit2Package, auth(f));
  p(f).signature = bytesToHex(payerKey.signAndAddAlgorithmBytes(digest));
}

function expectFailure(resp: SettleResponse, reason: string) {
  expect(resp.success).toBe(false);
  expect(resp.errorReason, resp.errorMessage).toBe(reason);
  expect(resp.network).toBe(NETWORK);
  return resp;
}

const timeout = () => new Error("Timed out waiting for transaction");

describe("upto facilitator settle", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW_MS);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("settles through the proxy package's settle entry point", async () => {
    const f = await newFixture();
    const resp = await settle(f);

    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(f.signer.waitForTransaction).toHaveBeenCalledTimes(1);
    const tx = putTx(f);
    expect(signedTx(f)).toBe(tx);
    const hash = tx.hash.toHex();
    expect(resp).toEqual({
      success: true,
      transaction: hash,
      network: NETWORK,
      payer: f.payer,
      amount: AMOUNT,
    });
    expect(f.signer.signTransaction.mock.calls[0][1]).toBe(NETWORK);
    expect(f.signer.putTransaction.mock.calls[0][0]).toBe(NETWORK);
    expect(f.signer.waitForTransaction).toHaveBeenCalledWith(NETWORK, hash);

    expect(tx.getDeploy()).toBeUndefined();
    expect(tx.chainName).toBe("casper-test");
    expect(tx.initiatorAddr.publicKey!.toHex()).toBe(facilitatorKey.publicKey.toHex());
    expect(tx.ttl.toMilliseconds()).toBe(15 * 60_000);
    const limited = tx.pricingMode.paymentLimited!;
    expect(limited.paymentAmount).toBe(DEFAULT_UPTO_PAYMENT_MOTES);
    expect(limited.standardPayment).toBe(true);
    expect(tx.target.stored!.id.byPackageHash!.addr.toHex()).toBe(CONTRACTS.proxyPackage);
    expect(tx.entryPoint.customEntryPoint).toBe("settle");
    expect(tx.approvals).toHaveLength(1);

    // The nonce is consumed on chain; the authorization stays tracked.
    expect(isTracked(f)).toBe(true);
    expect(await f.pending.get(pendingKey(f))).toBeUndefined();
  });

  it("honours limitedPaymentMotes", async () => {
    const f = await newFixture({ limitedPaymentMotes: 7_000_000_000 });
    expect((await settle(f)).success).toBe(true);
    expect(putTx(f).pricingMode.paymentLimited!.paymentAmount).toBe(7_000_000_000);
  });

  it("charges a partial amount as settlement_amount under the signed maximum", async () => {
    const f = await newFixture();
    auth(f).permitted.amount = "100000";
    resign(f);
    f.requirements.amount = "1858";

    const resp = await settle(f);
    expect(resp.success, resp.errorMessage).toBe(true);
    expect(resp.amount).toBe("1858");
    const args = putTx(f).args;
    expect(args.getByName("settlement_amount")!.ui256!.toString()).toBe("1858");
    expect(args.getByName("amount")!.ui256!.toString()).toBe("100000");
  });

  it("broadcasts nothing for a zero settlement and tracks it until past the deadline", async () => {
    let clock = NOW_MS;
    const f = await newFixture({ settlementCache: new SettlementCache(() => clock) });
    f.requirements.amount = "0";

    expect(await settle(f)).toEqual({
      success: true,
      transaction: "",
      network: NETWORK,
      payer: f.payer,
      amount: "0",
    });
    expect(f.signer.signTransaction).not.toHaveBeenCalled();
    expect(f.signer.putTransaction).not.toHaveBeenCalled();

    const deadlineMs = Number(auth(f).deadline) * 1000;
    clock += SETTLEMENT_TTL_MS + 1000;
    expect(clock).toBeLessThan(deadlineMs);
    expectFailure(await settle(f), errors.ErrDuplicateSettlement);

    // A zero settlement checks no time window, so the entry alone blocks the
    // authorization: it is kept until deadline + the settlement TTL, which also
    // covers chain time lagging the wall clock for a nonzero retry.
    clock = deadlineMs + 2000;
    expectFailure(await settle(f), errors.ErrDuplicateSettlement);
    expect(f.signer.putTransaction).not.toHaveBeenCalled();
    expect(f.reader).not.toHaveBeenCalled();
  });

  it("settles an already expired authorization for zero on a fresh cache", async () => {
    let clock = NOW_MS;
    const f = await newFixture({ settlementCache: new SettlementCache(() => clock) });
    f.requirements.amount = "0";
    clock = Number(auth(f).deadline) * 1000 + SETTLEMENT_TTL_MS + 1000;
    f.view.chainTime = BigInt(clock / 1000);

    expect(await settle(f)).toEqual({
      success: true,
      transaction: "",
      network: NETWORK,
      payer: f.payer,
      amount: "0",
    });
    expect(f.reader).not.toHaveBeenCalled();
    expect(f.signer.putTransaction).not.toHaveBeenCalled();
  });

  it("maps an executed revert, reports the hash and releases the authorization", async () => {
    const f = await newFixture();
    f.signer.waitForTransaction.mockRejectedValueOnce(
      new CasperTransactionExecutionError("User error: 60001"),
    );

    const resp = expectFailure(await settle(f), errors.ErrInsufficientFunds);
    expect(resp.transaction).toBe(putTx(f).hash.toHex());
    expect(resp.payer).toBe(f.payer);
    expect(resp.errorMessage).toBe("transaction execution failed: User error: 60001");

    // Released: a re-settle broadcasts again instead of being a duplicate.
    expect((await settle(f)).success).toBe(true);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(2);
  });

  it("maps a paused Permit2 and releases it for a retry once unpaused", async () => {
    const f = await newFixture();
    f.signer.waitForTransaction.mockRejectedValueOnce(
      new CasperTransactionExecutionError("User error: 21001"),
    );

    expectFailure(await settle(f), errors.ErrPermit2Paused);
    expect((await settle(f)).success).toBe(true);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(2);
  });

  it("rejects a paused Permit2 before broadcasting and releases it for a retry", async () => {
    const f = await newFixture();
    f.view.paused = true;

    expectFailure(await settle(f), errors.ErrPermit2Paused);
    expect(f.signer.putTransaction).not.toHaveBeenCalled();
    f.view.paused = false;
    expect((await settle(f)).success).toBe(true);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("maps an unlisted revert to invalid_transaction_state", async () => {
    const f = await newFixture();
    f.signer.waitForTransaction.mockRejectedValueOnce(
      new CasperTransactionExecutionError("Out of gas error"),
    );
    expectFailure(await settle(f), errors.ErrInvalidTransactionState);
  });

  it("rejects a settlement above the permitted amount and releases it", async () => {
    const f = await newFixture();
    f.requirements.amount = "1000001";
    const resp = expectFailure(await settle(f), errors.ErrSettlementExceedsAmount);
    expect(resp.transaction).toBe("");
    expect(f.signer.putTransaction).not.toHaveBeenCalled();
    expect(isTracked(f)).toBe(false);
  });

  it("returns settlement_pending on a wait timeout and reconciles without rebroadcasting", async () => {
    const f = await newFixture();
    f.signer.waitForTransaction.mockRejectedValueOnce(timeout());

    const first = expectFailure(await settle(f), errors.ErrSettlementPending);
    const hash = putTx(f).hash.toHex();
    expect(first.transaction).toBe(hash);
    expect(first.payer).toBe(f.payer);
    expect(first.errorMessage).toBe("Timed out waiting for transaction");
    expect(await f.pending.get(pendingKey(f))).toBe(hash);
    expect(isTracked(f)).toBe(true);

    const second = await settle(f);
    expect(second).toEqual({
      success: true,
      transaction: hash,
      network: NETWORK,
      payer: f.payer,
      amount: AMOUNT,
    });
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(f.signer.waitForTransaction).toHaveBeenCalledTimes(2);
    expect(f.reader).toHaveBeenCalledTimes(1);
    expect(await f.pending.get(pendingKey(f))).toBeUndefined();

    // Reconciled: a third settle is a duplicate, not another reconcile.
    expectFailure(await settle(f), errors.ErrDuplicateSettlement);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(f.signer.waitForTransaction).toHaveBeenCalledTimes(2);
  });

  it("treats a put transport failure as possibly broadcast and reconciles it", async () => {
    const f = await newFixture();
    let accepted: Transaction | undefined;
    f.signer.putTransaction.mockImplementationOnce(async (_n: string, tx: Transaction) => {
      accepted = tx;
      throw new Error("transaction submission failed: socket hang up");
    });

    const first = expectFailure(await settle(f), errors.ErrSettlementPending);
    const hash = accepted!.hash.toHex();
    expect(first.transaction).toBe(hash);
    expect(f.signer.waitForTransaction).not.toHaveBeenCalled();
    expect(await f.pending.get(pendingKey(f))).toBe(hash);
    expect(isTracked(f)).toBe(true);

    const second = await settle(f);
    expect(second.success).toBe(true);
    expect(second.transaction).toBe(hash);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(f.signer.waitForTransaction).toHaveBeenCalledWith(NETWORK, hash);
  });

  it("releases the authorization when the node rejects the transaction", async () => {
    const f = await newFixture();
    let rejected: Transaction | undefined;
    f.signer.putTransaction.mockImplementationOnce(async (_n: string, tx: Transaction) => {
      rejected = tx;
      throw new CasperTransactionRejectedError("transaction submission failed: invalid");
    });

    const resp = expectFailure(await settle(f), errors.ErrInvalidTransactionState);
    expect(resp.transaction).toBe(rejected!.hash.toHex());
    expect(f.signer.waitForTransaction).not.toHaveBeenCalled();
    expect(await f.pending.get(pendingKey(f))).toBeUndefined();

    expect((await settle(f)).success).toBe(true);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(2);
  });

  it("maps a revert found while reconciling and forgets the pending hash", async () => {
    const f = await newFixture();
    f.signer.waitForTransaction
      .mockRejectedValueOnce(timeout())
      .mockRejectedValueOnce(new CasperTransactionExecutionError("User error: 60001"));

    expectFailure(await settle(f), errors.ErrSettlementPending);
    const resp = expectFailure(await settle(f), errors.ErrInsufficientFunds);
    expect(resp.transaction).toBe(putTx(f).hash.toHex());
    expect(resp.payer).toBe(f.payer);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(await f.pending.get(pendingKey(f))).toBeUndefined();
    expect(isTracked(f)).toBe(false);
  });

  it("keeps a second wait failure while reconciling pending", async () => {
    const f = await newFixture();
    f.signer.waitForTransaction.mockRejectedValueOnce(timeout()).mockRejectedValueOnce(timeout());

    expectFailure(await settle(f), errors.ErrSettlementPending);
    expectFailure(await settle(f), errors.ErrSettlementPending);
    expect((await settle(f)).success).toBe(true);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(f.signer.waitForTransaction).toHaveBeenCalledTimes(3);
  });

  it("broadcasts once for two concurrent settles of one authorization", async () => {
    const f = await newFixture();
    const first = settle(f);
    const second = settle(f);
    const results = await Promise.all([first, second]);

    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
    expect(results.filter(r => r.success)).toHaveLength(1);
    const duplicate = results.find(r => !r.success)!;
    expectFailure(duplicate, errors.ErrDuplicateSettlement);
    expect(duplicate.payer).toBe(f.payer);
    expect(duplicate.transaction).toBe("");
  });

  it("rejects a tracked authorization without verifying or releasing it", async () => {
    const f = await newFixture();
    expect(isTracked(f)).toBe(false);
    expectFailure(await settle(f), errors.ErrDuplicateSettlement);
    expect(f.reader).not.toHaveBeenCalled();
    expect(f.signer.putTransaction).not.toHaveBeenCalled();
    expect(isTracked(f)).toBe(true);
  });

  describe("pre-broadcast failures release the authorization", () => {
    it("verify fails", async () => {
      const f = await newFixture();
      f.view.nonceUsed = true;
      const resp = expectFailure(await settle(f), errors.ErrPermit2InvalidNonce);
      expect(resp.payer).toBe(f.payer);
      expect(resp.transaction).toBe("");
      expect(isTracked(f)).toBe(false);
    });

    it("verify throws", async () => {
      const f = await newFixture();
      f.signer.getAddresses.mockImplementation(() => {
        throw new Error("keystore offline");
      });
      const resp = expectFailure(await settle(f), errors.ErrInvalidTransactionState);
      expect(resp.errorMessage).toContain("keystore offline");
      expect(resp.payer).toBe(f.payer);
      expect(isTracked(f)).toBe(false);
    });

    it("signing throws", async () => {
      const f = await newFixture();
      f.signer.signTransaction.mockRejectedValueOnce(new Error("no key"));
      const resp = expectFailure(await settle(f), errors.ErrInvalidTransactionState);
      expect(resp.errorMessage).toBe("no key");
      expect(resp.transaction).toBe("");
      expect(f.signer.putTransaction).not.toHaveBeenCalled();
      expect((await settle(f)).success).toBe(true);
    });

    it("the settling account is not witness.facilitator", async () => {
      const f = await newFixture();
      f.signer.getPublicKeyHex.mockReturnValue(otherKey.publicKey.toHex());
      const resp = expectFailure(await settle(f), errors.ErrFacilitatorMismatch);
      expect(resp.payer).toBe(f.payer);
      expect(f.signer.signTransaction).not.toHaveBeenCalled();
      expect(f.signer.putTransaction).not.toHaveBeenCalled();
      expect(isTracked(f)).toBe(false);
    });

    it("the facilitator public key is unusable", async () => {
      const f = await newFixture();
      f.signer.getPublicKeyHex.mockReturnValue("");
      expectFailure(await settle(f), errors.ErrInvalidTransactionState);
      expect(f.signer.putTransaction).not.toHaveBeenCalled();
      expect(isTracked(f)).toBe(false);
    });
  });

  describe("invalid payload", () => {
    it("rejects an unparseable payload before reading anything", async () => {
      const f = await newFixture();
      f.payload.payload = { permit2Authorization: "nope" };
      const resp = expectFailure(await settle(f), errors.ErrInvalidPayload);
      expect(resp.transaction).toBe("");
      expect(f.reader).not.toHaveBeenCalled();
    });

    it("rejects a deadline that overflows u64 without tracking it", async () => {
      const f = await newFixture();
      auth(f).deadline = "18446744073709551616";
      const resp = expectFailure(await settle(f), errors.ErrInvalidPayload);
      expect(resp.payer).toBe(f.payer);
      expect(f.reader).not.toHaveBeenCalled();
      expect(isTracked(f)).toBe(false);
    });
  });

  describe("signer errors from another copy of the package", () => {
    // Under CommonJS the root bundle and the upto/facilitator bundle each
    // define the error classes, so settle recognises them by brand.
    it("maps a foreign execution error's revert and releases the authorization", async () => {
      const f = await newFixture();
      f.signer.waitForTransaction.mockRejectedValueOnce(
        new ForeignExecutionError("User error: 60001"),
      );

      const resp = expectFailure(await settle(f), errors.ErrInsufficientFunds);
      expect(resp.transaction).toBe(putTx(f).hash.toHex());
      expect(resp.errorMessage).toBe("transaction execution failed: User error: 60001");
      expect(await f.pending.get(pendingKey(f))).toBeUndefined();
      expect(isTracked(f)).toBe(false);
    });

    it("releases the authorization on a foreign node rejection", async () => {
      const f = await newFixture();
      f.signer.putTransaction.mockRejectedValueOnce(
        new ForeignRejectedError("transaction submission failed: invalid"),
      );

      const resp = expectFailure(await settle(f), errors.ErrInvalidTransactionState);
      expect(resp.errorMessage).toBe("transaction submission failed: invalid");
      expect(f.signer.waitForTransaction).not.toHaveBeenCalled();
      expect(await f.pending.get(pendingKey(f))).toBeUndefined();
      expect(isTracked(f)).toBe(false);
    });

    it("keeps a same-named unbranded rejection as possibly broadcast", async () => {
      const f = await newFixture();
      const lookalike = new Error("transaction submission failed: invalid");
      lookalike.name = "CasperTransactionRejectedError";
      f.signer.putTransaction.mockRejectedValueOnce(lookalike);

      expectFailure(await settle(f), errors.ErrSettlementPending);
      expect(isTracked(f)).toBe(true);
    });
  });

  it("returns settlement_pending for a custom signer's plain execution error and reconciles", async () => {
    // Review Focus 2: only CasperTransactionExecutionError is terminal.
    const f = await newFixture();
    f.signer.waitForTransaction.mockRejectedValueOnce(
      new Error("transaction execution failed: User error: 40231"),
    );

    const first = expectFailure(await settle(f), errors.ErrSettlementPending);
    expect(first.transaction).toBe(putTx(f).hash.toHex());
    expect((await settle(f)).success).toBe(true);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("stays settlement_pending and tracked when the pending hash cannot be stored", async () => {
    // Review Focus 3.
    const store = new InMemoryPendingSettlementStore();
    vi.spyOn(store, "set").mockRejectedValue(new Error("redis down"));
    const f = await newFixture({ pendingSettlementStore: store });
    f.signer.waitForTransaction.mockRejectedValueOnce(timeout());

    const first = expectFailure(await settle(f), errors.ErrSettlementPending);
    expect(first.transaction).toBe(putTx(f).hash.toHex());
    expect(first.errorMessage).toContain("Timed out waiting for transaction");
    expect(first.errorMessage).toContain("redis down");

    expectFailure(await settle(f), errors.ErrDuplicateSettlement);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
  });

  it("falls through to the duplicate check when the pending lookup fails", async () => {
    const store = new InMemoryPendingSettlementStore();
    vi.spyOn(store, "get").mockRejectedValue(new Error("redis down"));
    const f = await newFixture({ pendingSettlementStore: store });

    expect((await settle(f)).success).toBe(true);
    expectFailure(await settle(f), errors.ErrDuplicateSettlement);
    expect(f.signer.putTransaction).toHaveBeenCalledTimes(1);
  });
});

describe("dedupeExpiry", () => {
  it("caps the deadline at 2^62 seconds", () => {
    expect(dedupeExpiry(2n ** 64n - 1n, false)).toBe(2 ** 62 * 1000 + SETTLEMENT_TTL_MS);
  });

  it("tracks until the deadline plus the settlement TTL", () => {
    expect(dedupeExpiry(NOW + 300n, true, NOW_MS)).toBe(NOW_MS + 300_000 + SETTLEMENT_TTL_MS);
    expect(dedupeExpiry(1n, false, NOW_MS)).toBe(1000 + SETTLEMENT_TTL_MS);
  });

  it("keeps a nonzero settlement at least the settlement TTL from now", () => {
    expect(dedupeExpiry(1n, true, NOW_MS)).toBe(NOW_MS + SETTLEMENT_TTL_MS);
    const before = Date.now();
    expect(dedupeExpiry(1n, true)).toBeGreaterThanOrEqual(before + SETTLEMENT_TTL_MS);
  });
});
