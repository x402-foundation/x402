import { describe, expect, it, vi } from "vitest";
import { ExactTronScheme } from "../src/exact/facilitator";
import { MemorySettlementStore } from "../src/settlement";
import { normalizeAddress } from "../src/utils";
import { requirements, payer, payTo, signature, tipPayload } from "./fixtures";
import { NETWORKS, TRON_NILE, TRANSFER_TOPIC } from "../src/constants";

const txID = "ab".repeat(32);
function payment() {
  const payload = {
    signature,
    permit2Authorization: {
      from: normalizeAddress(payer),
      permitted: { token: normalizeAddress(requirements.asset), amount: "1000" },
      spender: normalizeAddress(NETWORKS[TRON_NILE].proxy),
      nonce: "1",
      deadline: String(Math.floor(Date.now() / 1000) + 60),
      witness: { to: normalizeAddress(payTo), validAfter: "0" },
    },
  };
  return { x402Version: 2, accepted: requirements, payload };
}
function log(amount = 1000n) {
  return {
    address: normalizeAddress(requirements.asset).slice(2),
    topics: [
      TRANSFER_TOPIC,
      "0".repeat(24) + normalizeAddress(payer).slice(2),
      "0".repeat(24) + normalizeAddress(payTo).slice(2),
    ],
    data: amount.toString(16).padStart(64, "0"),
  };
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
    verifyTypedData: async () => true,
    readContract: async ({ functionName }: any) =>
      functionName === "nonceBitmap"
        ? 0n
        : functionName === "authorizationState"
          ? false
          : 1000000n,
    prepareContract: vi.fn(async () => ({
      txID,
      signedTransaction: { txID, raw_data_hex: "abcd", signature: ["11"] },
    })),
    broadcast: vi.fn(async () => {}),
    getReceipt: async () => ({
      id: txID,
      blockNumber: 123,
      receipt: { result: "SUCCESS" },
      log: [log()],
    }),
  };
}
const options = () => ({
  store: new MemorySettlementStore(),
  receiptTimeoutMs: 0,
  confirmationPolicy: "included" as const,
});

describe("TRON exact facilitator", () => {
  it.each(["permit2", "tip3009"])(
    "rejects submitting-account payer before preparing %s",
    async method => {
      const s = signer();
      s.getAddresses = () => [payer];
      const input = method === "tip3009" ? tipPayload() : payment();
      const f = new ExactTronScheme(s, {
        ...options(),
        assets: [{ address: requirements.asset, methods: ["permit2", "tip3009"] }],
      });
      expect(await f.verify(input, input.accepted)).toMatchObject({
        isValid: false,
        invalidReason: "facilitator_unavailable",
      });
      expect(await f.settle(input, input.accepted)).toMatchObject({
        success: false,
        transaction: "",
        errorReason: "facilitator_unavailable",
      });
      expect(s.prepareContract).not.toHaveBeenCalled();
      expect(s.broadcast).not.toHaveBeenCalled();
    },
  );
  it("uses a stable reason for an unexpected signer identity failure", async () => {
    const s = signer();
    s.getAddresses = () => {
      throw new Error("private operator detail");
    };
    const f = new ExactTronScheme(s, options());
    expect(await f.verify(payment(), requirements)).toMatchObject({
      isValid: false,
      invalidReason: "unexpected_verify_error",
    });
    expect(await f.settle(payment(), requirements)).toMatchObject({
      success: false,
      transaction: "",
      errorReason: "unexpected_verify_error",
    });
    expect(s.broadcast).not.toHaveBeenCalled();
  });
  it("does not return private adapter exception text in preparation failures", async () => {
    const s = signer();
    s.prepareContract.mockRejectedValue(new Error("private operator detail"));
    const result = await new ExactTronScheme(s, options()).settle(payment(), requirements);
    expect(result).toMatchObject({
      success: false,
      errorReason: "facilitator_unavailable",
      transaction: "",
    });
    expect(JSON.stringify(result)).not.toContain("private operator detail");
  });
  it("verifies both methods with trusted terms", async () => {
    const f = new ExactTronScheme(signer(), {
      ...options(),
      assets: [{ address: requirements.asset, methods: ["permit2", "tip3009"] }],
    });
    expect((await f.verify(payment(), requirements)).isValid).toBe(true);
    const tip = tipPayload();
    expect((await f.verify(tip, tip.accepted)).isValid).toBe(true);
  });
  it.each(["balanceOf", "allowance", "nonceBitmap"])(
    "fails closed on %s read failure",
    async name => {
      const s = signer();
      const read = s.readContract;
      s.readContract = async args => {
        if (args.functionName === name) throw new Error("offline");
        return read(args);
      };
      expect(
        (await new ExactTronScheme(s, options()).verify(payment(), requirements)).invalidReason,
      ).toBe("chain_read_failed");
    },
  );
  it("distinguishes nonce consumption from an unavailable nonce read", async () => {
    const s = signer();
    s.readContract = async args => (args.functionName === "nonceBitmap" ? 2n : 1000000n);
    expect(
      (await new ExactTronScheme(s, options()).verify(payment(), requirements)).invalidReason,
    ).toBe("invalid_transaction_state");
  });
  it("accepts a fresh observation obtained after an asynchronous RPC", async () => {
    const s = signer();
    s.getChainTime = async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return { timestamp: Math.floor(Date.now() / 1000), observedAt: Date.now() };
    };
    expect((await new ExactTronScheme(s, options()).verify(payment(), requirements)).isValid).toBe(
      true,
    );
  });
  it("rejects stale chain time and insufficient validity margin", async () => {
    const s = signer();
    s.getChainTime = async () => ({
      timestamp: Math.floor(Date.now() / 1000),
      observedAt: Date.now() - 100000,
    });
    expect(
      (await new ExactTronScheme(s, options()).verify(payment(), requirements)).invalidReason,
    ).toBe("chain_time_unavailable");
    const p = payment();
    p.payload.permit2Authorization.deadline = String(Math.floor(Date.now() / 1000) + 7);
    expect(
      (await new ExactTronScheme(signer(), options()).verify(p, requirements)).invalidReason,
    ).toBe("authorization_window_insufficient");
  });
  it("rejects simulation reverts but permits unavailable simulation with successful state reads", async () => {
    const s = { ...signer(), simulateContract: async () => "reverted" as const };
    expect(
      (await new ExactTronScheme(s, options()).verify(payment(), requirements)).invalidReason,
    ).toBe("simulation_reverted");
    s.simulateContract = async () => {
      throw new Error("unavailable");
    };
    expect((await new ExactTronScheme(s, options()).verify(payment(), requirements)).isValid).toBe(
      true,
    );
  });
  it("requires exactly one correctly decoded transfer after successful execution", async () => {
    for (const logs of [
      [],
      [log(999n)],
      [log(), log()],
      [{ ...log(), topics: [...log().topics, "00"] }],
      [
        {
          ...log(),
          topics: [
            TRANSFER_TOPIC,
            "1".repeat(24) + normalizeAddress(payer).slice(2),
            log().topics[2],
          ],
        },
      ],
    ]) {
      const s = signer();
      s.getReceipt = async () => ({
        id: txID,
        blockNumber: 123,
        receipt: { result: "SUCCESS" },
        log: logs,
      });
      expect(await new ExactTronScheme(s, options()).settle(payment(), requirements)).toMatchObject(
        { success: false, errorReason: "transaction_failed", transaction: txID },
      );
    }
  });
  it("preserves pending identity on broadcast timeout and reconciles without preparing or broadcasting again", async () => {
    const s = signer();
    s.broadcast = vi.fn(async () => {
      throw new Error("timeout");
    });
    let visible = false;
    s.getReceipt = async () =>
      visible
        ? { id: txID, blockNumber: 123, receipt: { result: "SUCCESS" }, log: [log()] }
        : ({} as any);
    const store = new MemorySettlementStore();
    const f = new ExactTronScheme(s, { ...options(), store });
    const p = payment();
    expect(await f.settle(p, requirements)).toMatchObject({
      success: false,
      errorReason: "settlement_pending",
      transaction: txID,
    });
    visible = true;
    expect(
      await new ExactTronScheme(s, { ...options(), store }).settle(p, requirements),
    ).toMatchObject({ success: true, transaction: txID, payer });
    expect(s.prepareContract).toHaveBeenCalledTimes(1);
    expect(s.broadcast).toHaveBeenCalledTimes(1);
  });
  it("serializes concurrent settlement and retains signed transaction before broadcast", async () => {
    const store = new MemorySettlementStore();
    const s = signer();
    let persisted = false;
    const save = store.update.bind(store);
    store.update = async (k, v) => {
      await save(k, v);
      if (v.prepared) persisted = true;
    };
    s.broadcast = vi.fn(async () => {
      expect(persisted).toBe(true);
    });
    const f = new ExactTronScheme(s, { ...options(), store });
    const p = payment();
    const results = await Promise.all([f.settle(p, requirements), f.settle(p, requirements)]);
    expect(results.every(r => r.success)).toBe(true);
    expect(s.broadcast).toHaveBeenCalledTimes(1);
  });
  it("bounds a hanging broadcast and returns the retained original identity", async () => {
    vi.useFakeTimers();
    try {
      const s = signer();
      s.broadcast = vi.fn(() => new Promise(() => {}));
      s.getReceipt = async () => ({}) as any;
      let outcome: any;
      void new ExactTronScheme(s, { ...options(), broadcastTimeoutMs: 20 })
        .settle(payment(), requirements)
        .then(r => {
          outcome = r;
        });
      await vi.advanceTimersByTimeAsync(40);
      expect(outcome).toMatchObject({ errorReason: "settlement_pending", transaction: txID });
    } finally {
      vi.useRealTimers();
    }
  });
  it("bounds a hanging receipt RPC by the configured receipt budget", async () => {
    vi.useFakeTimers();
    try {
      const s = signer();
      s.getReceipt = () => new Promise(() => {});
      let outcome: any;
      void new ExactTronScheme(s, { ...options(), receiptTimeoutMs: 20 })
        .settle(payment(), requirements)
        .then(result => {
          outcome = result;
        });
      await vi.advanceTimersByTimeAsync(40);
      expect(outcome).toMatchObject({
        success: false,
        errorReason: "settlement_pending",
        transaction: txID,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not broadcast if durable storage fails", async () => {
    const s = signer();
    const store = new MemorySettlementStore();
    store.update = async () => {
      throw new Error("store unavailable");
    };
    await expect(
      new ExactTronScheme(s, { ...options(), store }).settle(payment(), requirements),
    ).rejects.toThrow();
    expect(s.broadcast).not.toHaveBeenCalled();
  });
  it("treats incomplete receipt evidence as pending and requires the configured view", async () => {
    const s = signer();
    s.getReceipt = async () =>
      ({ id: txID, blockNumber: 123, receipt: { result: "SUCCESS" } }) as any;
    expect(await new ExactTronScheme(s, options()).settle(payment(), requirements)).toMatchObject({
      errorReason: "settlement_pending",
      transaction: txID,
    });
    const s2 = signer();
    let requested: any;
    s2.getReceipt = async (...args: any[]) => {
      requested = args[1];
      return { id: txID, blockNumber: 123, receipt: { result: "SUCCESS" }, log: [log()] };
    };
    await new ExactTronScheme(s2, { ...options(), confirmationPolicy: "solidified" }).settle(
      payment(),
      requirements,
    );
    expect(requested).toBe("solidified");
  });
});
