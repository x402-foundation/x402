import { describe, expect, it } from "vitest";
import { TronWeb } from "tronweb";
import { ExactTronScheme as Client } from "../src/exact/client";
import { ExactTronScheme as Server, MemoryDeliveryStore } from "../src/exact/server";
import { normalizeAddress, normalizeSignature, uint256 } from "../src/utils";
import { validateRequirements, validatePayment } from "../src/validation";
import { TRON_NILE, NETWORKS, CURVE_ORDER } from "../src/constants";
import { requirements, payer, signature, tipPayload } from "./fixtures";

describe("TRON exact wire validation", () => {
  it("validates checksum and preserves a 20-byte address starting with 41", () => {
    expect(normalizeAddress(TronWeb.address.fromHex("4141" + "11".repeat(19)))).toBe(
      "0x41" + "11".repeat(19),
    );
    expect(() => normalizeAddress(payer.slice(0, -1) + "0")).toThrow();
    expect(() => normalizeAddress("0x1234")).toThrow();
  });
  it("rejects hex CAIP aliases, unsupported flow and malformed integers", () => {
    expect(() => validateRequirements({ ...requirements, network: "tron:0xcd8690dc" })).toThrow();
    expect(() =>
      validateRequirements({ ...requirements, extra: { paymentFlow: "upfront" } }),
    ).toThrow();
    for (const value of ["-1", "1.1", "1e3", "0x10", (1n << 256n).toString()])
      expect(() => uint256(value)).toThrow();
    expect(uint256("100000000000000000000001")).toBe(100000000000000000000001n);
  });
  it("normalizes only wallet recovery bits and rejects high-s signatures", () => {
    expect(normalizeSignature(signature.slice(0, -2) + "00")).toBe(signature);
    expect(() =>
      normalizeSignature("0x" + "01".padStart(64, "0") + (CURVE_ORDER - 1n).toString(16) + "1b"),
    ).toThrow();
  });
  it("defaults only an omitted transfer method, rejecting explicit null", () => {
    expect(() =>
      validateRequirements({
        ...requirements,
        extra: { assetTransferMethod: null, name: "Example", version: "1" },
      }),
    ).toThrow("invalid_exact_tron_asset_transfer_method");
  });
  it("binds accepted terms and rejects both authorization shapes", () => {
    const p = tipPayload();
    expect(() => validatePayment(p, p.accepted)).not.toThrow();
    expect(() =>
      validatePayment({ ...p, accepted: { ...p.accepted, maxTimeoutSeconds: 999 } }, p.accepted),
    ).toThrow();
    expect(() =>
      validatePayment({ ...p, payload: { ...p.payload, permit2Authorization: {} } }, p.accepted),
    ).toThrow();
  });
});

describe("client and resource server", () => {
  it("signs the canonical TIP-3009 domain, fresh nonce and completion window", async () => {
    let signed: any;
    const client = new Client({
      address: payer,
      network: TRON_NILE,
      signTypedData: async data => {
        signed = data;
        return signature;
      },
    });
    const before = Math.floor(Date.now() / 1000);
    const result = await client.createPaymentPayload(2, {
      ...requirements,
      extra: { name: "Example", version: "1" },
    });
    const auth = result.payload.authorization as any;
    expect(signed.domain.chainId).toBe(3448148188);
    expect(signed.primaryType).toBe("TransferWithAuthorization");
    expect(auth.validAfter).toBe("0");
    expect(BigInt(auth.validBefore)).toBeGreaterThanOrEqual(BigInt(before + 60));
    expect(auth.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(auth.from).toBe(normalizeAddress(payer));
  });
  it("signs recipient-bound Permit2 with no domain version and no implicit approval", async () => {
    let signed: any;
    const client = new Client({
      address: payer,
      network: TRON_NILE,
      signTypedData: async data => {
        signed = data;
        return signature;
      },
    });
    const result = await client.createPaymentPayload(2, requirements);
    expect(signed.domain.verifyingContract).toBe(normalizeAddress(NETWORKS[TRON_NILE].permit2));
    expect(signed.domain).not.toHaveProperty("version");
    expect(signed.message).not.toHaveProperty("from");
    expect((result.payload.permit2Authorization as any).spender).toBe(
      normalizeAddress(NETWORKS[TRON_NILE].proxy),
    );
    expect((await client.createPaymentPayload(2, requirements)).payload).not.toEqual(
      result.payload,
    );
  });
  it("rejects mismatched signer network and client version before requesting a signature", async () => {
    const client = new Client({
      address: payer,
      network: "tron:728126428",
      signTypedData: async () => {
        throw new Error("should not sign");
      },
    });
    await expect(client.createPaymentPayload(2, requirements)).rejects.toThrow("network");
    await expect(client.createPaymentPayload(1, requirements)).rejects.toThrow(
      "invalid_x402_version",
    );
  });
  it("prices USDT exactly and enforces the advertised method", async () => {
    const server = new Server({
      resourceProcessingSeconds: 20,
      deliveryStore: new MemoryDeliveryStore(),
    });
    expect(await server.parsePrice("$0.10", TRON_NILE)).toMatchObject({
      amount: "100000",
      extra: { assetTransferMethod: "permit2" },
    });
    await expect(server.parsePrice("$0.0000001", TRON_NILE)).rejects.toThrow();
    await expect(
      server.enhancePaymentRequirements(
        requirements,
        {
          x402Version: 2,
          scheme: "exact",
          network: TRON_NILE,
          extra: { supportedAssetTransferMethods: ["tip3009"] },
        },
        [],
      ),
    ).rejects.toThrow();
  });
});
