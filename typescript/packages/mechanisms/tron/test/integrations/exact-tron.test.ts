import { describe, expect, it } from "vitest";
import { TronWeb } from "tronweb";
import { x402Client } from "@x402/core/client";
import { x402ResourceServer } from "@x402/core/server";
import { x402Facilitator } from "@x402/core/facilitator";
import { createClientTronSigner, createFacilitatorTronSigner } from "../../src/adapters";
import { NETWORKS, TRON_NILE } from "../../src/constants";
import { MemoryDeliveryStore, MemorySettlementStore } from "../../src/settlement";
import { ExactTronScheme as Client } from "../../src/exact/client";
import { ExactTronScheme as Server } from "../../src/exact/server";
import { ExactTronScheme as Facilitator } from "../../src/exact/facilitator";

const rpc = process.env.TRON_RPC_URL;
const payerKey = process.env.CLIENT_TRON_PRIVATE_KEY;
const facilitatorKey = process.env.FACILITATOR_TRON_PRIVATE_KEY;
const payTo = process.env.SERVER_TRON_ADDRESS;
const tipAsset = process.env.TRON_TIP3009_ASSET;
const configured = Boolean(rpc && payerKey && facilitatorKey && payTo);

// Explicit opt-in: these tests submit real transactions using funded Nile accounts.
describe.skipIf(!configured)("live Nile exact", () => {
  for (const method of ["permit2", "tip3009"] as const) {
    it.skipIf(method === "tip3009" && !tipAsset)(
      `${method}: settles once and reconciles the same transaction`,
      async () => {
        const payer = new TronWeb({ fullHost: rpc!, privateKey: payerKey! });
        const wallet = new TronWeb({ fullHost: rpc!, privateKey: facilitatorKey! });
        expect(wallet.defaultAddress.base58).not.toBe(payer.defaultAddress.base58);
        expect(payTo).not.toBe(payer.defaultAddress.base58);
        const asset = method === "permit2" ? NETWORKS[TRON_NILE].usdt : tipAsset!;
        const token = await payer.contract().at(asset);
        const balance = async (address: string) =>
          BigInt(String(await token.balanceOf(address).call()));
        const from = String(payer.defaultAddress.base58);
        const before = { payer: await balance(from), payee: await balance(payTo!) };
        const signer = createFacilitatorTronSigner(wallet, TRON_NILE);
        let broadcasts = 0;
        const broadcast = signer.broadcast;
        signer.broadcast = async transaction => {
          broadcasts++;
          await broadcast(transaction);
        };
        const facilitator = new x402Facilitator().register(
          TRON_NILE,
          new Facilitator(signer, {
            store: new MemorySettlementStore(),
            assets: [{ address: asset, methods: [method] }],
            clockSkewSeconds: 10,
            confirmationPolicy: "solidified",
            receiptTimeoutMs: 120000,
          }),
        );
        const server = new x402ResourceServer({
          getSupported: async () => facilitator.getSupported(),
          verify: (p, r) => facilitator.verify(p, r),
          settle: (p, r) => facilitator.settle(p, r),
        }).register(
          "tron:*",
          new Server({
            deliveryStore: new MemoryDeliveryStore(),
            resourceProcessingSeconds: 120,
            clockSkewSeconds: 10,
            getChainTime: () => signer.getChainTime(),
          }),
        );
        await server.initialize();
        const accepts = await server.buildPaymentRequirements({
          scheme: "exact",
          network: TRON_NILE,
          payTo: payTo!,
          maxTimeoutSeconds: 240,
          price: {
            asset,
            amount: "1",
            extra: {
              assetTransferMethod: method,
              ...(method === "tip3009"
                ? {
                    name: process.env.TRON_TIP3009_NAME!,
                    version: process.env.TRON_TIP3009_VERSION ?? "1",
                  }
                : {}),
            },
          },
        });
        const client = new x402Client()
          .setSpendControls({
            allowedAssets: [{ network: TRON_NILE, asset, maxAmountPerPayment: "1" }],
          })
          .register("tron:*", new Client(createClientTronSigner(payer, TRON_NILE)));
        const payment = await client.createPaymentPayload({
          x402Version: 2,
          resource: { url: "https://example.com/test" },
          accepts,
        });
        const verified = await Promise.all([
          server.verifyPayment(payment, accepts[0]),
          server.verifyPayment(payment, accepts[0]),
        ]);
        expect(verified.filter(result => result.isValid)).toHaveLength(1);
        expect(verified.find(result => !result.isValid)?.invalidReason).toBe(
          "payment_already_used",
        );
        const settled = await server.settlePayment(payment, accepts[0]);
        expect(settled.success).toBe(true);
        expect(broadcasts).toBe(1);
        expect(await facilitator.settle(payment, accepts[0])).toMatchObject({
          success: true,
          transaction: settled.transaction,
        });
        expect(broadcasts).toBe(1);
        expect((await server.verifyPayment(payment, accepts[0])).isValid).toBe(false);
        const receipt = await wallet.trx.getTransactionInfo(settled.transaction);
        expect(receipt.receipt?.result).toBe("SUCCESS");
        expect(receipt.blockNumber).toBeGreaterThan(0);
        expect(before.payer - (await balance(from))).toBe(1n);
        expect((await balance(payTo!)) - before.payee).toBe(1n);
        if (method === "tip3009") {
          const authorization = payment.payload.authorization as { nonce: string };
          expect(await token.authorizationState(from, authorization.nonce).call()).toBe(true);
        }
        console.info(
          JSON.stringify({
            network: TRON_NILE,
            method,
            asset,
            transaction: settled.transaction,
            solidifiedBlock: receipt.blockNumber,
          }),
        );
      },
    );
  }
});
