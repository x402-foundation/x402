import { describe, expect, it, vi } from "vitest";
import { TronWeb } from "tronweb";
import { ExactTronScheme as Facilitator } from "../src/exact/facilitator";
import { ExactTronScheme as Server } from "../src/exact/server";
import { MemorySettlementStore } from "../src/settlement";
import { createClientTronSigner, createFacilitatorTronSigner } from "../src/adapters";
import { ExactTronScheme as Client } from "../src/exact/client";
import { buildSettlementCall } from "../src/typedData";
import { evaluateReceipt } from "../src/receipt";
import { normalizeAddress } from "../src/utils";
import { requirements, payer, payTo, signature } from "./fixtures";
import { NETWORKS, TRON_NILE, TRANSFER_TOPIC } from "../src/constants";

const id = "ab".repeat(32);
function payment() {
  return {
    x402Version: 2,
    accepted: structuredClone(requirements),
    payload: {
      signature,
      permit2Authorization: {
        from: normalizeAddress(payer),
        permitted: { token: normalizeAddress(requirements.asset), amount: "1000" },
        spender: normalizeAddress(NETWORKS[TRON_NILE].proxy),
        nonce: "1",
        deadline: String(Math.floor(Date.now() / 1000) + 60),
        witness: { to: normalizeAddress(payTo), validAfter: "0" },
      },
    },
  };
}
function transfer(from = payer, to = payTo) {
  return {
    address: normalizeAddress(requirements.asset).slice(2),
    topics: [
      TRANSFER_TOPIC,
      "0".repeat(24) + normalizeAddress(from).slice(2),
      "0".repeat(24) + normalizeAddress(to).slice(2),
    ],
    data: 1000n.toString(16).padStart(64, "0"),
  };
}
function receipt() {
  return { id, blockNumber: 1, receipt: { result: "SUCCESS" }, log: [transfer()] };
}
function signer() {
  return {
    network: TRON_NILE,
    getAddresses: () => [payTo],
    getChainTime: async () => ({
      timestamp: Math.floor(Date.now() / 1000),
      observedAt: Date.now(),
    }),
    isReady: async () => true,
    verifyTypedData: async (args: any) => args.signature === signature,
    readContract: async (c: any) => (c.functionName === "nonceBitmap" ? 0n : 1000000n),
    prepareContract: vi.fn(async () => ({ txID: id, signedTransaction: { txID: id } })),
    broadcast: vi.fn(async () => {}),
    getReceipt: async (_id: string, _policy: string) => receipt(),
  };
}
const options = () => ({ store: new MemorySettlementStore(), receiptTimeoutMs: 0 });

describe("independent review regressions", () => {
  it("does not accept a cached outcome with an unauthenticated replacement signature", async () => {
    const s = signer();
    const f = new Facilitator(s, options());
    const p = payment();
    expect((await f.settle(p, requirements)).success).toBe(true);
    p.payload.signature = ("0x" +
      "02".padStart(64, "0") +
      "01".padStart(64, "0") +
      "1b") as `0x${string}`;
    expect(await f.settle(p, requirements)).toMatchObject({
      success: false,
      errorReason: "invalid_exact_tron_payload_signature",
    });
  });
  it("rechecks time after slow successful preflight state reads", async () => {
    vi.useFakeTimers();
    try {
      const s = signer();
      const p = payment();
      p.payload.permit2Authorization.deadline = String(Math.floor(Date.now() / 1000) + 15);
      let delayed = false;
      const read = s.readContract;
      s.readContract = async c => {
        if (!delayed) {
          delayed = true;
          vi.setSystemTime(Date.now() + 20000);
        }
        return read(c);
      };
      expect(await new Facilitator(s, options()).verify(p, requirements)).toMatchObject({
        isValid: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([9007199254740993, [1000000n], {}, NaN, Infinity])(
    "rejects ambiguous numeric state %#",
    async value => {
      const s = signer();
      s.readContract = async (c: any) =>
        c.functionName === "nonceBitmap" ? value : (1000000n as any);
      expect(await new Facilitator(s, options()).verify(payment(), requirements)).toMatchObject({
        isValid: false,
        invalidReason: "chain_read_failed",
      });
    },
  );
  it("does not upgrade a cached FullNode result to SolidityNode evidence", async () => {
    const s = signer();
    const store = new MemorySettlementStore();
    const p = payment();
    const get = s.getReceipt;
    s.getReceipt = async (i, policy) => (policy === "included" ? get(i, policy) : ({} as any));
    expect(
      (
        await new Facilitator(s, {
          store,
          receiptTimeoutMs: 0,
          confirmationPolicy: "included",
        }).settle(p, requirements)
      ).success,
    ).toBe(true);
    expect(
      await new Facilitator(s, {
        store,
        receiptTimeoutMs: 0,
        confirmationPolicy: "solidified",
      }).settle(p, requirements),
    ).toMatchObject({ success: false, errorReason: "settlement_pending", transaction: id });
  });
  it("keeps the original submitting identity after wallet rotation", async () => {
    const s = signer();
    const original = TronWeb.address.fromHex("41" + "22".repeat(20));
    let visible = false;
    s.getAddresses = () => [original];
    s.getReceipt = async () => {
      if (!visible) return {} as any;
      const info = receipt();
      info.log.push({
        ...info.log[0],
        topics: [
          TRANSFER_TOPIC,
          "0".repeat(24) + normalizeAddress(original).slice(2),
          "0".repeat(24) + normalizeAddress(payTo).slice(2),
        ],
      });
      return info;
    };
    const store = new MemorySettlementStore();
    const p = payment();
    expect(
      (await new Facilitator(s, { store, receiptTimeoutMs: 0 }).settle(p, requirements))
        .errorReason,
    ).toBe("settlement_pending");
    visible = true;
    s.getAddresses = () => [payTo];
    expect(
      await new Facilitator(s, { store, receiptTimeoutMs: 0 }).settle(p, requirements),
    ).toMatchObject({ success: false, errorReason: "transaction_failed" });
  });
  it("retains the irrevocable txID if preflight fails after another worker observes it", async () => {
    const s = signer();
    const store = new MemorySettlementStore();
    let consumed = false;
    let peer: any;
    const read = s.readContract;
    s.readContract = async c => (c.functionName === "nonceBitmap" && consumed ? 2n : read(c));
    const second = new Facilitator(s, { store, receiptTimeoutMs: 0 });
    const p = payment();
    s.getReceipt = async () => ({}) as any;
    const update = store.update.bind(store);
    let exposed = false;
    store.update = async (k, r) => {
      await update(k, r);
      if (r.prepared && !exposed) {
        exposed = true;
        consumed = true;
        peer = await second.settle(p, requirements);
      }
    };
    const first = new Facilitator(s, { store, receiptTimeoutMs: 0 });
    await first.settle(p, requirements);
    expect(peer.transaction).toBe(id);
    consumed = false;
    await first.settle(p, requirements);
    expect(s.prepareContract).toHaveBeenCalledTimes(1);
  });
  it("does not treat an unknown execution status or a reversed recipient transfer as success/failure proof", () => {
    expect(
      evaluateReceipt(
        { ...receipt(), receipt: { result: "UNKNOWN_STATUS" } },
        id,
        requirements,
        payer,
        [payTo],
      ),
    ).toBe("pending");
    expect(
      evaluateReceipt(
        { ...receipt(), log: [transfer(), transfer(payTo, payer)] },
        id,
        requirements,
        payer,
        [],
      ),
    ).toBe("failure");
  });
  it("classifies a raw node simulation revert even when TronWeb would throw away its message", async () => {
    const tw = new TronWeb({ fullHost: "https://nile.trongrid.io", privateKey: "01".repeat(32) });
    const p = await new Client(createClientTronSigner(tw, TRON_NILE)).createPaymentPayload(
      2,
      requirements,
    );
    tw.fullNode.request = async () =>
      ({
        result: {
          result: false,
          code: "CONTRACT_EXE_ERROR",
          message: Buffer.from("REVERT opcode executed").toString("hex"),
        },
      }) as any;
    expect(
      await createFacilitatorTronSigner(tw, TRON_NILE).simulateContract!(
        buildSettlementCall(p.payload as any, requirements),
      ),
    ).toBe("reverted");
  });
  it("rechecks the seller's remaining processing budget after the remote verification", async () => {
    const server = new Server({
      resourceProcessingSeconds: 20,
      getChainTime: async () => ({
        timestamp: Math.floor(Date.now() / 1000),
        observedAt: Date.now(),
      }),
      deliveryStore: { claim: async () => true },
    } as any);
    const p = payment();
    p.payload.permit2Authorization.deadline = String(Math.floor(Date.now() / 1000) + 15);
    expect(server.schemeHooks.onAfterVerify).toBeTypeOf("function");
    expect(
      await server.schemeHooks.onAfterVerify!({
        paymentPayload: p,
        requirements,
        result: { isValid: true },
      } as any),
    ).toMatchObject({ abort: true, reason: "authorization_window_insufficient" });
  });
  it("atomically claims one resource delivery for concurrent successful verifications", async () => {
    let claimed = false;
    const store = {
      claim: async () => {
        if (claimed) return false;
        claimed = true;
        return true;
      },
    };
    const server = new Server({
      resourceProcessingSeconds: 20,
      getChainTime: async () => ({
        timestamp: Math.floor(Date.now() / 1000),
        observedAt: Date.now(),
      }),
      deliveryStore: store,
    } as any);
    const p = payment();
    const ctx = { paymentPayload: p, requirements, result: { isValid: true } } as any;
    expect(server.schemeHooks.onAfterVerify).toBeTypeOf("function");
    const results = await Promise.all([
      server.schemeHooks.onAfterVerify!(ctx),
      server.schemeHooks.onAfterVerify!(ctx),
    ]);
    expect(results.filter(r => r && "abort" in r && r.abort)).toHaveLength(1);
  });
});
