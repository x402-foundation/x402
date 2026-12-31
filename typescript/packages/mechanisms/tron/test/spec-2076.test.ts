import { describe, expect, it, vi } from "vitest";
import { TronWeb } from "tronweb";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { createClientTronSigner, createFacilitatorTronSigner } from "../src/adapters";
import { NETWORKS, TRON_MAINNET, TRON_NILE, TRON_SHASTA, CURVE_ORDER } from "../src/constants";
import { ExactTronScheme as Client } from "../src/exact/client";
import { ExactTronScheme as Facilitator } from "../src/exact/facilitator";
import { MemorySettlementStore } from "../src/settlement";
import { buildTypedData } from "../src/typedData";
import type { ExactTronPayload, FacilitatorTronSigner } from "../src/types";
import { normalizeAddress } from "../src/utils";
import { checkTime, resolveTimePolicy } from "../src/time";
import { requirements, payer, payTo, signature, tipPayload } from "./fixtures";

function signer(): FacilitatorTronSigner {
  return {
    network: TRON_NILE,
    getAddresses: () => [payTo],
    getChainTime: async () => ({ timestamp: Date.now() / 1000, observedAt: Date.now() }),
    isReady: async () => true,
    verifyTypedData: async () => true,
    readContract: async call =>
      call.functionName === "authorizationState"
        ? false
        : call.functionName === "nonceBitmap"
          ? 0n
          : 1000000n,
    prepareContract: async () => {
      throw new Error("No broadcast expected in rejected fixtures");
    },
    broadcast: async () => {
      throw new Error("No broadcast expected");
    },
    getReceipt: async () => ({}),
  };
}
const mutateCases: [string, (p: PaymentPayload, r: PaymentRequirements) => void][] = [
  [
    "invalid_exact_tron_asset_transfer_method",
    p => {
      p.accepted.extra!.assetTransferMethod = "eip3009";
    },
  ],
  [
    "invalid_exact_tron_asset_transfer_method",
    p => {
      p.accepted.extra!.assetTransferMethod = null;
    },
  ],
  [
    "invalid_x402_version",
    p => {
      p.x402Version = 1;
    },
  ],
  [
    "invalid_exact_tron_scheme",
    p => {
      p.accepted.scheme = "upto";
    },
  ],
  [
    "invalid_exact_tron_network_mismatch",
    p => {
      p.accepted.network = "tron:0xcd8690dc";
    },
  ],
  [
    "invalid_exact_tron_network_mismatch",
    (_, r) => {
      r.network = "tron:nile";
    },
  ],
  [
    "invalid_exact_tron_asset_transfer_method",
    (_, r) => {
      r.extra!.assetTransferMethod = "eip3009";
    },
  ],
  [
    "invalid_exact_tron_asset_transfer_method",
    (_, r) => {
      r.extra!.assetTransferMethod = null;
    },
  ],
  [
    "invalid_payment_requirements",
    (_, r) => {
      r.extra!.paymentFlow = "upfront";
    },
  ],
  [
    "invalid_payment_requirements",
    (_, r) => {
      r.amount = "1.1";
    },
  ],
  [
    "missing_tip712_domain",
    (_, r) => {
      delete r.extra!.name;
    },
  ],
  [
    "missing_tip712_domain",
    (_, r) => {
      delete r.extra!.version;
    },
  ],
  [
    "invalid_exact_tron_payload_asset_mismatch",
    p => {
      p.accepted.asset = payTo;
    },
  ],
  [
    "invalid_exact_tron_payload_recipient_mismatch",
    p => {
      p.accepted.payTo = requirements.asset;
    },
  ],
  [
    "invalid_exact_tron_payload_recipient_mismatch",
    p => {
      (p.payload.authorization as Record<string, unknown>).to = normalizeAddress(
        requirements.asset,
      );
    },
  ],
  [
    "invalid_exact_tron_payload_authorization_value_mismatch",
    p => {
      (p.payload.authorization as Record<string, unknown>).value = "999";
    },
  ],
  [
    "invalid_payload",
    p => {
      (p.payload.authorization as Record<string, unknown>).nonce = "0x01";
    },
  ],
  [
    "invalid_payload",
    p => {
      (p.payload.authorization as Record<string, unknown>).validAfter = "-1";
    },
  ],
  [
    "invalid_payload",
    p => {
      (p.payload.authorization as Record<string, unknown>).validBefore = (1n << 256n).toString();
    },
  ],
];

describe("merged #2076 protocol contract", () => {
  it.each([
    ["balanceOf", "insufficient_funds"],
    ["allowance", "permit2_allowance_required"],
  ])("keeps confirmed %s failures distinct from infrastructure", async (field, reason) => {
    const s = signer();
    s.readContract = async call =>
      call.functionName === field || call.functionName === "nonceBitmap" ? 0n : 1000000n;
    const p = {
      ...(await new Client({
        network: TRON_NILE,
        address: payer,
        signTypedData: async () => signature,
      }).createPaymentPayload(2, requirements)),
      accepted: requirements,
    };
    const f = new Facilitator(s, { store: new MemorySettlementStore() });
    expect(await f.verify(p, requirements)).toMatchObject({
      isValid: false,
      invalidReason: reason,
    });
    expect(await f.settle(p, requirements)).toMatchObject({
      success: false,
      errorReason: reason,
      transaction: "",
    });
  });

  it("requires at least one configured submitting account", async () => {
    const s = signer();
    s.getAddresses = () => [];
    const p = tipPayload();
    expect(
      await new Facilitator(s, {
        store: new MemorySettlementStore(),
        assets: [{ address: requirements.asset, methods: ["tip3009"] }],
      }).verify(p, p.accepted),
    ).toMatchObject({ isValid: false, invalidReason: "facilitator_unavailable" });
  });
  it.each([true, "false", undefined])(
    "distinguishes TIP nonce consumption from unknown state (%s)",
    async used => {
      const s = signer();
      s.readContract = async call => (call.functionName === "authorizationState" ? used : 1000000n);
      const p = tipPayload();
      const f = new Facilitator(s, {
        store: new MemorySettlementStore(),
        assets: [{ address: requirements.asset, methods: ["tip3009"] }],
      });
      const reason = used === true ? "invalid_transaction_state" : "chain_read_failed";
      expect(await f.verify(p, p.accepted)).toMatchObject({
        isValid: false,
        invalidReason: reason,
      });
      expect(await f.settle(p, p.accepted)).toMatchObject({
        success: false,
        errorReason: reason,
        transaction: "",
      });
    },
  );

  it.each(["tip3009", "permit2"])("constructs %s expiry without Number rounding", async method => {
    vi.useFakeTimers();
    vi.setSystemTime(1000000000000);
    try {
      const r = {
        ...tipPayload().accepted,
        maxTimeoutSeconds: Number.MAX_SAFE_INTEGER,
        extra: { ...tipPayload().accepted.extra, assetTransferMethod: method },
      };
      const client = new Client({
        network: TRON_NILE,
        address: payer,
        signTypedData: async () => signature,
      });
      const p = (await client.createPaymentPayload(2, r)).payload as ExactTronPayload;
      const expiry =
        "authorization" in p ? p.authorization.validBefore : p.permit2Authorization.deadline;
      expect(expiry).toBe((1000000000n + BigInt(Number.MAX_SAFE_INTEGER)).toString());
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps a large configured business budget exact at the strict expiry boundary", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000000000000);
    try {
      const p = tipPayload().payload as ExactTronPayload;
      if (!("authorization" in p)) throw new Error("TIP fixture required");
      p.authorization.validBefore = (1000000000n + BigInt(Number.MAX_SAFE_INTEGER) + 7n).toString();
      expect(
        await checkTime(
          { getChainTime: async () => ({ timestamp: 1000000000, observedAt: Date.now() }) },
          p,
          resolveTimePolicy({ clockSkewSeconds: 0 }),
          Number.MAX_SAFE_INTEGER,
        ),
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(mutateCases)("verify and settle agree on %s (%#)", async (reason, mutate) => {
    const p = tipPayload(),
      r = structuredClone(p.accepted);
    mutate(p, r);
    const s = signer();
    const prepare = vi.spyOn(s, "prepareContract");
    const f = new Facilitator(s, {
      store: new MemorySettlementStore(),
      assets: [{ address: requirements.asset, methods: ["tip3009"] }],
    });
    expect(await f.verify(p, r)).toMatchObject({ isValid: false, invalidReason: reason });
    expect(await f.settle(p, r)).toMatchObject({
      success: false,
      errorReason: reason,
      transaction: "",
      network: TRON_NILE,
    });
    expect(prepare).not.toHaveBeenCalled();
  });
  it("defaults an omitted method and paymentFlow to TIP-3009 authorization", async () => {
    const p = tipPayload();
    delete p.accepted.extra!.assetTransferMethod;
    expect(
      await new Facilitator(signer(), {
        store: new MemorySettlementStore(),
        assets: [{ address: requirements.asset, methods: ["tip3009"] }],
      }).verify(p, p.accepted),
    ).toMatchObject({ isValid: true });
  });
  it.each([0n, CURVE_ORDER, CURVE_ORDER + 1n])("rejects out-of-range signature r=%s", async r => {
    const p = tipPayload();
    p.payload.signature = "0x" + r.toString(16).padStart(64, "0") + "1".padStart(64, "0") + "1b";
    expect(
      (
        await new Facilitator(signer(), { store: new MemorySettlementStore() }).verify(
          p,
          p.accepted,
        )
      ).invalidReason,
    ).toBe("invalid_exact_tron_payload_signature");
  });
  it.each([0n, CURVE_ORDER / 2n + 1n])("rejects noncanonical signature s=%s", async s => {
    const p = tipPayload();
    p.payload.signature = "0x" + "1".padStart(64, "0") + s.toString(16).padStart(64, "0") + "1b";
    expect(
      (
        await new Facilitator(signer(), { store: new MemorySettlementStore() }).verify(
          p,
          p.accepted,
        )
      ).invalidReason,
    ).toBe("invalid_exact_tron_payload_signature");
  });
  it.each([TRON_MAINNET, TRON_NILE, TRON_SHASTA])(
    "binds real signatures to network and contract on %s",
    async network => {
      const wallet = new TronWeb({ fullHost: "https://example.com", privateKey: "01".repeat(32) });
      const r = { ...tipPayload().accepted, network };
      const p = await new Client(createClientTronSigner(wallet, network)).createPaymentPayload(
        2,
        r,
      );
      const data = buildTypedData(p.payload as ExactTronPayload, r);
      expect(data.domain.chainId).toBe(NETWORKS[network].chainId);
      const verifier = createFacilitatorTronSigner(wallet, network);
      const input = {
        ...data,
        address: String(wallet.defaultAddress.base58),
        signature: p.payload.signature as `0x${string}`,
      };
      expect(await verifier.verifyTypedData(input)).toBe(true);
      expect(
        await verifier.verifyTypedData({
          ...input,
          domain: { ...data.domain, chainId: NETWORKS[network].chainId + 1 },
        }),
      ).toBe(false);
      expect(
        await verifier.verifyTypedData({
          ...input,
          domain: { ...data.domain, verifyingContract: normalizeAddress(payTo) },
        }),
      ).toBe(false);
    },
  );
  it("rejects stale, future and out-of-bound clock observations", async () => {
    const p = tipPayload().payload as ExactTronPayload;
    for (const observation of [
      { timestamp: Date.now() / 1000, observedAt: Date.now() - 31000 },
      { timestamp: Date.now() / 1000, observedAt: Date.now() + 1000 },
      { timestamp: Date.now() / 1000 - 6, observedAt: Date.now() },
      { timestamp: NaN, observedAt: Date.now() },
    ])
      expect(
        await checkTime({ getChainTime: async () => observation }, p, resolveTimePolicy({})),
      ).toBe("chain_time_unavailable");
  });
});
