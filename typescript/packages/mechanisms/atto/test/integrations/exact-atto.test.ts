import { x402Client } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { x402ResourceServer } from "@x402/core/server";
import { expect, it } from "vitest";
import {
  ATTO_CAIP_FAMILY,
  ExactAttoClientScheme,
  ExactAttoFacilitatorScheme,
  ExactAttoServerScheme,
  InMemoryAttoSettlementStore,
  isAttoNetwork,
  toClientAttoSigner,
} from "../../src";

const { ATTO_TEST_NODE_URL, ATTO_TEST_WORKER_URL, ATTO_TEST_PRIVATE_KEY, ATTO_TEST_PAY_TO } =
  process.env;

it.skipIf(
  !(ATTO_TEST_NODE_URL && ATTO_TEST_WORKER_URL && ATTO_TEST_PRIVATE_KEY && ATTO_TEST_PAY_TO),
)(
  "verifies and settles a funded native test payment",
  async () => {
    const network = process.env.ATTO_TEST_NETWORK || "atto:beta";
    if (!isAttoNetwork(network) || network === "atto:live") {
      throw new Error("Use a non-live Atto network");
    }
    const nodeUrl = ATTO_TEST_NODE_URL!;
    const signer = toClientAttoSigner({
      privateKey: ATTO_TEST_PRIVATE_KEY!,
      nodeUrl,
      workerUrl: ATTO_TEST_WORKER_URL!,
    });
    const facilitator = new x402Facilitator().register(
      network,
      new ExactAttoFacilitatorScheme({
        nodeUrl,
        store: new InMemoryAttoSettlementStore(),
      }),
    );
    const server = new x402ResourceServer({
      getSupported: async () => {
        const supported = facilitator.getSupported();
        const kinds = supported.kinds.map(kind => {
          if (!isAttoNetwork(kind.network)) throw new Error("Unexpected facilitator network");
          return { ...kind, network: kind.network };
        });
        return { ...supported, kinds };
      },
      verify: (...args) => facilitator.verify(...args),
      settle: (...args) => facilitator.settle(...args),
    }).register(ATTO_CAIP_FAMILY, new ExactAttoServerScheme());
    await server.initialize();
    const [requirements] = await server.buildPaymentRequirements({
      scheme: "exact",
      network,
      price: { amount: "1000000", asset: "ATTO" },
      payTo: ATTO_TEST_PAY_TO!,
      maxTimeoutSeconds: 300,
    });
    const client = new x402Client()
      .register(ATTO_CAIP_FAMILY, new ExactAttoClientScheme(signer))
      .setSpendControls({
        allowedAssets: [
          { network: ATTO_CAIP_FAMILY, asset: "ATTO", maxAmountPerPayment: "1000000" },
        ],
      });
    const payment = await client.createPaymentPayload({
      x402Version: 2,
      accepts: [requirements],
      resource: { url: "https://merchant.example/weather" },
    });
    await expect(server.verifyPayment(payment, requirements)).resolves.toMatchObject({
      isValid: true,
      payer: signer.address,
    });
    await expect(server.settlePayment(payment, requirements)).resolves.toMatchObject({
      success: true,
      network,
      payer: signer.address,
    });
  },
  360_000,
);
