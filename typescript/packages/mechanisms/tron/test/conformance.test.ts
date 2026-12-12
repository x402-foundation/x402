import { describe, expect, it, vi } from "vitest";
import { TronWeb } from "tronweb";
import { evaluateReceipt } from "../src/receipt";
import { ExactTronScheme } from "../src/exact/facilitator";
import { checkTime, resolveTimePolicy } from "../src/time";
import { validatePayment } from "../src/validation";
import { normalizeAddress, uint256 } from "../src/utils";
import { NETWORKS, TRON_NILE, TRANSFER_TOPIC, CURVE_ORDER } from "../src/constants";
import { requirements, payer, payTo, signature, tipPayload } from "./fixtures";
import { MemorySettlementStore } from "../src/settlement";

const txID = "aa".repeat(32);
function permit() {
  return {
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
}
function log() {
  return {
    address: normalizeAddress(requirements.asset).slice(2),
    topics: [
      TRANSFER_TOPIC,
      "0".repeat(24) + normalizeAddress(payer).slice(2),
      "0".repeat(24) + normalizeAddress(payTo).slice(2),
    ],
    data: 1000n.toString(16).padStart(64, "0"),
  };
}
const receipt = () => ({ id: txID, blockNumber: 1, receipt: { result: "SUCCESS" }, log: [log()] });

// Changing any signed field, accepted term or raw receipt must not silently pass.
describe("conformance boundaries", () => {
  it.each([
    [
      "permit2_token_mismatch",
      (a: any) => {
        a.permitted.token = "0x" + "22".repeat(20);
      },
    ],
    [
      "permit2_amount_mismatch",
      (a: any) => {
        a.permitted.amount = "999";
      },
    ],
    [
      "invalid_permit2_spender",
      (a: any) => {
        a.spender = "0x" + "22".repeat(20);
      },
    ],
    [
      "invalid_exact_tron_payload_recipient_mismatch",
      (a: any) => {
        a.witness.to = "0x" + "22".repeat(20);
      },
    ],
    [
      "invalid_payload",
      (a: any) => {
        a.nonce = "-1";
      },
    ],
    [
      "invalid_payload",
      (a: any) => {
        a.nonce = (1n << 256n).toString();
      },
    ],
    [
      "invalid_payload",
      (a: any) => {
        a.deadline = "1.1";
      },
    ],
    [
      "invalid_payload",
      (a: any) => {
        a.from = payer;
      },
    ],
  ] as const)("rejects malformed/mismatched Permit2 authorization: %s", (reason, change) => {
    const payload = permit();
    change(payload.permit2Authorization);
    expect(() =>
      validatePayment({ x402Version: 2, accepted: requirements, payload }, requirements),
    ).toThrow(reason);
  });
  it.each([null, [], {}, "0x1234", { signature, authorization: null }])(
    "rejects malformed payload %#",
    payload => {
      expect(() =>
        validatePayment({ x402Version: 2, accepted: requirements, payload } as any, requirements),
      ).toThrow();
    },
  );
  it.each(["amount", "maxTimeoutSeconds", "extra", "network", "asset", "payTo"])(
    "binds accepted %s",
    key => {
      const accepted = structuredClone(requirements) as any;
      accepted[key] =
        key === "extra"
          ? {}
          : key === "maxTimeoutSeconds"
            ? 61
            : key === "asset" || key === "payTo"
              ? payer
              : "999";
      expect(() =>
        validatePayment({ x402Version: 2, accepted, payload: permit() }, requirements),
      ).toThrow();
    },
  );
  it("rejects received recovery bits 0/1 and high-s without calling signature recovery", () => {
    for (const sig of [
      signature.slice(0, -2) + "00",
      "0x" + "01".padStart(64, "0") + (CURVE_ORDER - 1n).toString(16) + "1b",
    ]) {
      expect(() =>
        validatePayment(
          { x402Version: 2, accepted: requirements, payload: { ...permit(), signature: sig } },
          requirements,
        ),
      ).toThrow("invalid_exact_tron_payload_signature");
    }
  });
  it("decodes raw 20-byte emitters beginning with 41 without stripping another prefix", () => {
    const asset = "0x41" + "33".repeat(19);
    const r = { ...requirements, asset: requireTron(asset) };
    expect(
      evaluateReceipt(
        { ...receipt(), log: [{ ...log(), address: asset.slice(2) }] },
        txID,
        r,
        payer,
        [payTo],
      ),
    ).toBe("success");
  });
  it.each([
    [
      "pending",
      (r: any) => {
        delete r.blockNumber;
      },
    ],
    [
      "pending",
      (r: any) => {
        delete r.receipt;
      },
    ],
    [
      "pending",
      (r: any) => {
        r.id = "ff".repeat(32);
      },
    ],
    [
      "failure",
      (r: any) => {
        r.receipt.result = "REVERT";
      },
    ],
    [
      "failure",
      (r: any) => {
        r.log = [];
      },
    ],
    [
      "failure",
      (r: any) => {
        r.log[0].address = "22".repeat(20);
      },
    ],
    [
      "failure",
      (r: any) => {
        r.log[0].data = "00";
      },
    ],
    [
      "failure",
      (r: any) => {
        r.log[0].topics[1] = "ff".repeat(32);
      },
    ],
    [
      "failure",
      (r: any) => {
        r.log.push({ ...r.log[0], data: 1n.toString(16).padStart(64, "0") });
      },
    ],
  ] as const)("classifies incomplete or contradictory evidence: %s %#", (expected, change) => {
    const r = receipt();
    change(r);
    expect(evaluateReceipt(r, txID, requirements, payer, [payTo])).toBe(expected);
  });
  it("accepts optional hex display prefixes and case without accepting malformed byte lengths", () => {
    const r = receipt();
    r.log = r.log.map(l => ({
      address: "0x" + l.address.toUpperCase(),
      topics: l.topics.map(t => "0x" + t.toUpperCase()),
      data: "0x" + l.data.toUpperCase(),
    }));
    expect(evaluateReceipt(r, txID, requirements, payer, [payTo])).toBe("success");
  });
  it("applies distinct strict TIP-3009 and inclusive Permit2 lower boundaries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000000000000);
    try {
      const time = {
        getChainTime: async () => ({ timestamp: 1000000000, observedAt: Date.now() }),
      };
      const policy = resolveTimePolicy({});
      const tip = tipPayload().payload as any;
      tip.authorization.validAfter = "999999995";
      const p = permit();
      p.permit2Authorization.witness.validAfter = "999999995";
      expect(await checkTime(time, tip, policy)).toBe(
        "invalid_exact_tron_payload_authorization_valid_after",
      );
      expect(await checkTime(time, p, policy)).toBeUndefined();
      p.permit2Authorization.deadline = "1000000011";
      expect(await checkTime(time, p, policy)).toBe("authorization_window_insufficient");
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not broadcast when nonce is consumed during transaction preparation", async () => {
    let prepared = false;
    const broadcast = vi.fn(async () => {});
    const signer = {
      network: TRON_NILE,
      getAddresses: () => [payTo],
      getChainTime: async () => ({
        timestamp: Math.floor(Date.now() / 1000),
        observedAt: Date.now(),
      }),
      isReady: async () => true,
      verifyTypedData: async () => true,
      readContract: async (c: any) =>
        c.functionName === "nonceBitmap" ? (prepared ? 2n : 0n) : 10000n,
      prepareContract: async () => {
        prepared = true;
        return { txID, signedTransaction: { txID } };
      },
      broadcast,
      getReceipt: async () => receipt(),
    };
    const result = await new ExactTronScheme(signer, { store: new MemorySettlementStore() }).settle(
      { x402Version: 2, accepted: requirements, payload: permit() },
      requirements,
    );
    expect(result).toMatchObject({
      success: false,
      errorReason: "invalid_transaction_state",
      transaction: "",
    });
    expect(broadcast).not.toHaveBeenCalled();
  });
  it("rejects arbitrarily long integer strings before allocating a large bigint", () => {
    expect(() => uint256("0".repeat(100000) + "1")).toThrow("invalid_payload");
  });
});
function requireTron(hex: string) {
  return TronWeb.address.fromHex("41" + hex.slice(2));
}
