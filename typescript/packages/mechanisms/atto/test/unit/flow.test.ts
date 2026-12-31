import { x402Client } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { x402ResourceServer } from "@x402/core/server";
import { afterEach, expect, it, vi } from "vitest";
import {
  ATTO_CAIP_FAMILY,
  ExactAttoClientScheme,
  ExactAttoFacilitatorScheme,
  ExactAttoServerScheme,
  InMemoryAttoSettlementStore,
  decodeAttoAddress,
  isAttoNetwork,
  toClientAttoSigner,
} from "../../src";
import { decodeTransaction, toHex } from "../../src/block";
import { ACCOUNT, NOW, REQUIREMENTS, TRANSACTION } from "../fixture";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("settles an exact payment through the x402 builder roles and native node endpoints", async () => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const mockUrl = "https://atto-node.example";
  const signer = toClientAttoSigner({
    privateKey: "01".repeat(32),
    nodeUrl: mockUrl,
    generateWork: async () => TRANSACTION.work,
  });
  const publicKey = toHex(decodeAttoAddress(signer.address));
  let submission = "";
  let account = `{
    "height": 9007199254740992, "balance": 17999999999999999999,
    "network": "LOCAL", "algorithm": "V1",
    "publicKey": "${publicKey}",
    "version": 0, "lastTransactionHash": "${ACCOUNT.lastTransactionHash}",
    "lastTransactionTimestamp": ${ACCOUNT.lastTransactionTimestamp}
  }`;
  const fetch = vi.fn(async (url: string, options?: RequestInit) => {
    const endpoint = new URL(url);
    if (endpoint.pathname === `/accounts/${publicKey}`) return new Response(account);
    if (
      endpoint.pathname === "/transactions/stream" &&
      endpoint.search === "?deduplicate=true" &&
      options?.method === "POST"
    ) {
      submission = String(options.body);
      return new Response(submission + "\n", {
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    throw new Error(`Unexpected request ${url}`);
  });
  vi.stubGlobal("fetch", fetch);

  const facilitator = new x402Facilitator().register(
    "atto:local",
    new ExactAttoFacilitatorScheme({
      nodeUrl: mockUrl,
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
    network: "atto:local",
    price: { amount: REQUIREMENTS.amount, asset: "ATTO" },
    payTo: REQUIREMENTS.payTo,
    maxTimeoutSeconds: 60,
  });
  expect(requirements).toEqual(REQUIREMENTS);

  const client = new x402Client()
    .register(ATTO_CAIP_FAMILY, new ExactAttoClientScheme(signer))
    .setSpendControls({ allowedAssets: [{ network: ATTO_CAIP_FAMILY, asset: "ATTO" }] });
  const payment = await client.createPaymentPayload({
    x402Version: 2,
    accepts: [requirements],
    resource: { url: "https://merchant.example/weather" },
  });
  const expected = toHex(decodeTransaction(payment.payload.transaction, "atto:local").blockHash);
  await expect(server.verifyPayment(payment, requirements)).resolves.toMatchObject({
    isValid: true,
    payer: signer.address,
  });
  await expect(server.settlePayment(payment, requirements)).resolves.toEqual({
    success: true,
    payer: signer.address,
    network: "atto:local",
    transaction: expected,
  });
  expect(submission).toContain('"height":9007199254740993');
  expect(submission).toContain('"balance":17999999999499999999');
  account = account
    .replace("9007199254740992", "9007199254740993")
    .replace(ACCOUNT.lastTransactionHash, expected);
  await expect(server.verifyPayment(payment, requirements)).resolves.toMatchObject({
    invalidReason: "invalid_exact_atto_chain_state",
  });
  await expect(server.settlePayment(payment, requirements)).resolves.toMatchObject({
    errorReason: "duplicate_settlement",
  });
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});
