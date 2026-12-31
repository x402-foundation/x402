import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { RequestHandler, Response as ExpressResponse } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { x402ResourceServer } from "@x402/core/server";
import type { PaymentFlowName, SettleResponse } from "@x402/core/types";
import { paymentMiddleware } from "./index";

const TEST_NETWORK = "eip155:84532";

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

/**
 * Starts an app whose paid route runs `handler` and settles with `settle`.
 *
 * @param handler - Paid route handler
 * @param settle - Facilitator settle implementation
 * @param flow - Payment flow of the route: settle after the handler, or upfront
 * @returns Base URL of the running app
 */
async function startApp(
  handler: RequestHandler,
  settle: () => Promise<SettleResponse>,
  flow: PaymentFlowName = "authorization",
): Promise<string> {
  const resourceServer = new x402ResourceServer({
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: TEST_NETWORK }],
      extensions: [],
      signers: {},
    }),
    verify: async () => ({ isValid: true, payer: "0xpayer" }),
    settle,
  });
  resourceServer.register(TEST_NETWORK, {
    scheme: "exact",
    parsePrice: async () => ({ amount: "1", asset: "0xasset", extra: {} }),
    enhancePaymentRequirements: async requirements => requirements,
    defaultAssetTransferMethod: "default",
    paymentFlows: { default: { supported: [flow], default: flow } },
  });
  await resourceServer.initialize();

  const app = express();
  app.use(
    paymentMiddleware(
      {
        "GET /paid": {
          accepts: { scheme: "exact", payTo: "0xabc", price: "$1", network: TEST_NETWORK },
        },
      },
      resourceServer,
      undefined,
      undefined,
      false,
    ),
  );
  app.get("/paid", handler);

  server = app.listen(0);
  await new Promise<void>(resolve => server!.once("listening", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * Requests the paid route with a payment built from its 402.
 *
 * @param baseUrl - Base URL of the running app
 * @returns The paid response
 */
async function payAndFetch(baseUrl: string): Promise<Response> {
  const unpaid = await fetch(`${baseUrl}/paid`);
  const paymentRequired = JSON.parse(
    Buffer.from(unpaid.headers.get("PAYMENT-REQUIRED")!, "base64").toString(),
  );
  const payload = {
    x402Version: 2,
    resource: paymentRequired.resource,
    accepted: paymentRequired.accepts[0],
    payload: {},
  };
  return fetch(`${baseUrl}/paid`, {
    headers: { "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload)).toString("base64") },
  });
}

const settled = async (): Promise<SettleResponse> => ({
  success: true,
  transaction: "0xtransaction",
  network: TEST_NETWORK,
  payer: "0xpayer",
});

describe("express end-to-end: headers passed to res.writeHead()", () => {
  it.each([
    [
      "an object",
      "OK",
      (res: ExpressResponse) =>
        res.writeHead(200, {
          "Content-Type": "text/plain",
          "Content-Length": 12,
          "Cache-Control": "public, max-age=3600",
        }),
    ],
    [
      "an object after a status message",
      "Paid",
      (res: ExpressResponse) =>
        res.writeHead(200, "Paid", {
          "Content-Type": "text/plain",
          "Content-Length": 12,
          "Cache-Control": "public, max-age=3600",
        }),
    ],
    [
      "an object after an undefined status message",
      "OK",
      (res: ExpressResponse) =>
        res.writeHead(200, undefined, {
          "Content-Type": "text/plain",
          "Content-Length": 12,
          "Cache-Control": "public, max-age=3600",
        }),
    ],
    [
      "a list",
      "OK",
      (res: ExpressResponse) =>
        res.writeHead(200, [
          "Content-Type",
          "text/plain",
          "Content-Length",
          12,
          "Cache-Control",
          "public, max-age=3600",
        ]),
    ],
  ])("adds private to a Cache-Control header passed as %s", async (_, statusText, writeHead) => {
    const response = await payAndFetch(
      await startApp((_req, res) => {
        writeHead(res);
        res.end("paid content");
      }, settled),
    );

    expect(response.status).toBe(200);
    expect(response.statusText).toBe(statusText);
    expect(await response.text()).toBe("paid content");
    expect(response.headers.get("PAYMENT-RESPONSE")).not.toBeNull();
    expect(response.headers.get("Content-Type")).toBe("text/plain");
    expect(response.headers.get("Content-Length")).toBe("12");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600, private");
  });

  it("keeps repeated headers of a list and replaces an earlier header of the same name", async () => {
    const response = await payAndFetch(
      await startApp((_req, res) => {
        res.setHeader("X-Source", "stale");
        res.writeHead(200, ["X-Source", "cache", "X-Source", "origin"]);
        res.end("paid content");
      }, settled),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Source")).toBe("cache, origin");
  });

  it("keeps both values of an object header named in two letter cases", async () => {
    const response = await payAndFetch(
      await startApp((_req, res) => {
        res.writeHead(200, { "Set-Cookie": "session=1", "set-cookie": "theme=dark" });
        res.end("paid content");
      }, settled),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Set-Cookie")).toBe("session=1, theme=dark");
  });

  it("replays a call without headers", async () => {
    const response = await payAndFetch(
      await startApp((_req, res) => {
        res.setHeader("Cache-Control", "max-age=60");
        res.writeHead(201);
        res.end("paid content");
      }, settled),
    );

    expect(response.status).toBe(201);
    expect(await response.text()).toBe("paid content");
    expect(response.headers.get("Cache-Control")).toBe("max-age=60, private");
  });

  it("adds private to a Cache-Control header on a failed response that carries a receipt", async () => {
    const response = await payAndFetch(
      await startApp(
        (_req, res) => {
          res.writeHead(503, { "Cache-Control": "public, max-age=60" });
          res.end("upstream unavailable");
        },
        settled,
        "upfront",
      ),
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("PAYMENT-RESPONSE")).not.toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60, private");
  });

  it("drops the headers when settlement fails", async () => {
    const response = await payAndFetch(
      await startApp(
        (_req, res) => {
          res.writeHead(200, { "Set-Cookie": "session=paid-access" });
          res.end("paid content");
        },
        async () => ({
          success: false,
          errorReason: "insufficient_funds",
          transaction: "",
          network: TEST_NETWORK,
        }),
      ),
    );

    expect(response.status).toBe(402);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });
});
