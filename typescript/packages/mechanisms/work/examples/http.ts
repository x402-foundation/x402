import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { x402Client } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  x402HTTPResourceServer,
} from "@x402/core/http";
import type { SupportedResponse } from "@x402/core/types";
import { x402ResourceServer } from "@x402/core/server";
import {
  InMemoryWorkSettlementStore,
  WorkClientScheme,
  WorkFacilitatorScheme,
  WorkServerScheme,
} from "../src";
import { aux, fixture, network, payTo } from "./quai";

export const run = async (vector: (typeof aux)[number]) => {
  const { issuer, solver, verifier } = fixture(vector);
  const facilitator = new x402Facilitator().register(
    network,
    new WorkFacilitatorScheme({
      profiles: [verifier],
      store: new InMemoryWorkSettlementStore(),
    }),
  );
  const server = new x402ResourceServer({
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
    verify: (payment, requirement) => facilitator.verify(payment, requirement),
    settle: (payment, requirement) => facilitator.settle(payment, requirement),
  }).register(network, new WorkServerScheme({ issuers: [issuer] }));
  await server.initialize();
  const { amount, profile } = vector;
  const path = "/data";
  const http = new x402HTTPResourceServer(server, {
    [path]: {
      accepts: {
        scheme: "work",
        network,
        payTo,
        price: { amount, asset: "hash", extra: { profile } },
      },
    },
  });

  const listener = createServer(async (request, response) => {
    try {
      const result = await http.processHTTPRequest({
        path,
        method: "GET",
        adapter: {
          getHeader: name => request.headersDistinct[name.toLowerCase()]?.[0],
          getMethod: () => "GET",
          getPath: () => path,
          getUrl: () => url,
          getAcceptHeader: () => "application/json",
          getUserAgent: () => request.headers["user-agent"] ?? "",
        },
      });
      if (result.type === "payment-error") {
        response.writeHead(result.response.status, result.response.headers).end();
        return;
      }
      assert.equal(result.type, "payment-verified");
      const receipt = await http.processSettlement(
        result.paymentPayload,
        result.paymentRequirements,
      );
      assert(receipt.success);
      response.writeHead(200, receipt.headers).end("paid content");
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}${path}`;
  try {
    const client = new x402Client()
      .setSpendControls({
        allowedAssets: [{ network, asset: "hash", maxAmountPerPayment: amount }],
      })
      .register(network, new WorkClientScheme({ solvers: [solver] }));
    const unpaid = await fetch(url);
    assert.equal(unpaid.status, 402);
    const required = decodePaymentRequiredHeader(unpaid.headers.get("payment-required")!);
    const payment = await client.createPaymentPayload(required);
    const headers = { "payment-signature": encodePaymentSignatureHeader(payment) };
    const paid = await fetch(url, { headers });
    assert.equal(paid.status, 200);
    assert.equal(await paid.text(), "paid content");
    const receipt = decodePaymentResponseHeader(paid.headers.get("payment-response")!);
    assert.equal(receipt.success, true);
    assert.equal(receipt.transaction, vector.fingerprint);
    const replay = await fetch(url, { headers });
    assert.equal(replay.status, 402);
    const rejected = decodePaymentRequiredHeader(replay.headers.get("payment-required")!);
    assert.equal(rejected.error, "invalid_work_state");
    return { profile, amount, receipt: receipt.transaction, replay: rejected.error };
  } finally {
    listener.close();
    await once(listener, "close");
  }
};
