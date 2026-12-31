import { describe, expect, it } from "vitest";
import { TronWeb } from "tronweb";
import { x402Client } from "@x402/core/client";
import { x402ResourceServer } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { ExactTronScheme as Client } from "../src/exact/client";
import { ExactTronScheme as Server, MemoryDeliveryStore } from "../src/exact/server";
import { ExactTronScheme as Facilitator } from "../src/exact/facilitator";
import { createClientTronSigner, createFacilitatorTronSigner } from "../src/adapters";
import { MemorySettlementStore } from "../src/settlement";
import { normalizeAddress } from "../src/utils";
import { TRON_NILE, TRANSFER_TOPIC } from "../src/constants";
import { payTo } from "./fixtures";

// Real typed-data signing and all three official registries; RPC is deterministic.
describe("official core integration", () => {
  it("negotiates USDT Permit2, signs, verifies and settles through official registries", async () => {
    const tw = new TronWeb({ fullHost: "https://nile.trongrid.io", privateKey: "01".repeat(32) });
    const signer = createFacilitatorTronSigner(tw, TRON_NILE);
    const payer = String(tw.defaultAddress.base58);
    const time = async () => ({ timestamp: Math.floor(Date.now() / 1000), observedAt: Date.now() });
    signer.getChainTime = time;
    signer.isReady = async () => true;
    signer.readContract = async c => (c.functionName === "nonceBitmap" ? 0n : 1000000n);
    signer.simulateContract = async () => "unavailable";
    const id = "ab".repeat(32);
    signer.prepareContract = async () => ({ txID: id, signedTransaction: { txID: id } });
    signer.broadcast = async () => {};
    signer.getReceipt = async () => ({
      id,
      blockNumber: 123,
      receipt: { result: "SUCCESS" },
      log: [
        {
          address: normalizeAddress("TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf").slice(2),
          topics: [
            TRANSFER_TOPIC,
            "0".repeat(24) + normalizeAddress(payer).slice(2),
            "0".repeat(24) + normalizeAddress(payTo).slice(2),
          ],
          data: 1000n.toString(16).padStart(64, "0"),
        },
      ],
    });
    // A facilitator is a different account from the payer.
    signer.getAddresses = () => [payTo];
    const facilitator = new x402Facilitator().register(
      TRON_NILE,
      new Facilitator(signer, { store: new MemorySettlementStore(), receiptTimeoutMs: 0 }),
    );
    const server = new x402ResourceServer({
      getSupported: async () => facilitator.getSupported(),
      verify: (p, r) => facilitator.verify(p, r),
      settle: (p, r) => facilitator.settle(p, r),
    }).register(
      TRON_NILE,
      new Server({
        resourceProcessingSeconds: 20,
        deliveryStore: new MemoryDeliveryStore(),
        getChainTime: time,
      }),
    );
    await server.initialize();
    const accepts = await server.buildPaymentRequirements({
      scheme: "exact",
      network: TRON_NILE,
      payTo,
      price: "$0.001",
      maxTimeoutSeconds: 60,
    });
    const payment = await new x402Client()
      .register(TRON_NILE, new Client(createClientTronSigner(tw, TRON_NILE)))
      .createPaymentPayload({
        x402Version: 2,
        resource: { url: "https://example.com/paid" },
        accepts,
      });
    expect(payment.accepted.extra.assetTransferMethod).toBe("permit2");
    const verified = await Promise.all([
      server.verifyPayment(payment, accepts[0]),
      server.verifyPayment(payment, accepts[0]),
    ]);
    expect(verified.filter(result => result.isValid)).toHaveLength(1);
    expect(verified.find(result => result.isValid)).toMatchObject({ payer });
    expect(verified.find(result => !result.isValid)).toMatchObject({
      invalidReason: "payment_already_used",
    });
    expect(await server.settlePayment(payment, accepts[0])).toMatchObject({
      success: true,
      transaction: id,
    });
  });
  it("blocks resource work when the signed window cannot cover the seller budget", async () => {
    const server = new Server({
      resourceProcessingSeconds: 50,
      deliveryStore: new MemoryDeliveryStore(),
      getChainTime: async () => ({
        timestamp: Math.floor(Date.now() / 1000),
        observedAt: Date.now(),
      }),
    });
    const { tipPayload } = await import("./fixtures");
    const p = tipPayload();
    const result = await server.schemeHooks.onBeforeVerify!({
      paymentPayload: p,
      requirements: p.accepted,
    } as any);
    expect(result).toMatchObject({ abort: true, reason: "authorization_window_insufficient" });
  });
});
