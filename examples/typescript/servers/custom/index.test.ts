import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, test } from "node:test";
import type { Server } from "node:http";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import {
  FacilitatorTimeoutError,
  SettleError,
  type PaymentPayload,
  type PaymentRequirements,
  type SettleResponse,
} from "@x402/core/types";
import { createCustomApp } from "./index.js";

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  amount: "1000",
  asset: "0x0000000000000000000000000000000000000001",
  payTo: "0x1111111111111111111111111111111111111111",
  maxTimeoutSeconds: 300,
  extra: {},
};

const routes = {
  "GET /weather": {
    scheme: "exact",
    price: "$0.001",
    network: "eip155:84532" as const,
    payTo: "0x1111111111111111111111111111111111111111",
    description: "Weather data",
    mimeType: "application/json",
  },
};

const paymentHeader = Buffer.from(
  JSON.stringify({ x402Version: 2, accepted: requirements, payload: {} }),
).toString("base64");

const leakedDetail = "DO_NOT_LEAK_facilitator_detail";

interface Harness {
  verify: (
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ) => Promise<{
    isValid: boolean;
    invalidReason?: string;
    invalidMessage?: string;
  }>;
  settle: (payload: PaymentPayload, requirements: PaymentRequirements) => Promise<SettleResponse>;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))));
});

/**
 * Start the example app on an ephemeral port.
 *
 * @param harness - Verify and settle doubles
 * @returns Base URL of the listening server
 */
async function listen(harness: Harness): Promise<string> {
  const app = createCustomApp(
    {
      buildPaymentRequirements: async () => [requirements],
      createPaymentRequiredResponse: async (accepts, resource, error) => ({
        x402Version: 2,
        error,
        resource,
        accepts,
      }),
      verifyPayment: harness.verify,
      settlePayment: harness.settle,
    },
    routes,
  );
  const server = app.listen(0);
  servers.push(server);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

/**
 * Read a JSON response and fail when the protected weather body or a log-only detail leaks.
 *
 * @param response - HTTP response from the example
 * @returns Parsed JSON body
 */
async function readBody(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  assert.equal(text.includes("San Francisco"), false);
  assert.equal(text.includes(leakedDetail), false);
  return JSON.parse(text) as Record<string, unknown>;
}

describe("custom server payment failures", () => {
  test("failed verify returns 402 with PAYMENT-REQUIRED and the reason code", async () => {
    const base = await listen({
      verify: async () => ({
        isValid: false,
        invalidReason: "insufficient_funds",
        invalidMessage: leakedDetail,
      }),
      settle: async () => {
        throw new Error("settle should not run");
      },
    });

    const response = await fetch(`${base}/weather`, {
      headers: { "payment-signature": paymentHeader },
    });
    const body = await readBody(response);
    const header = response.headers.get("payment-required");

    assert.equal(response.status, 402);
    assert.ok(header);
    assert.equal(decodePaymentRequiredHeader(header).error, "insufficient_funds");
    assert.deepEqual(body, { error: "Invalid Payment", reason: "insufficient_funds" });
    assert.equal(response.headers.get("payment-response"), null);
  });

  test("a thrown settlement error returns only the reason code", async () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args[1] ?? args[0]);
    };
    const thrown = new SettleError(402, {
      success: false,
      errorReason: "insufficient_funds",
      errorMessage: leakedDetail,
      transaction: "",
      network: "eip155:84532",
    });

    try {
      const base = await listen({
        verify: async () => ({ isValid: true }),
        settle: async () => {
          throw thrown;
        },
      });
      const response = await fetch(`${base}/weather`, {
        headers: { "payment-signature": paymentHeader },
      });
      const body = await readBody(response);

      assert.equal(response.status, 402);
      assert.deepEqual(body, { error: "insufficient_funds" });
      assert.deepEqual(
        decodePaymentResponseHeader(response.headers.get("payment-response") ?? ""),
        {
          success: false,
          errorReason: "insufficient_funds",
          transaction: "",
          network: "eip155:84532",
        },
      );
      assert.ok(logged.includes(thrown));
    } finally {
      console.error = original;
    }
  });

  test("a thrown error that is not a SettleError returns 502 without PAYMENT-RESPONSE", async () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args[1] ?? args[0]);
    };
    const thrown = new Error(leakedDetail);

    try {
      const base = await listen({
        verify: async () => ({ isValid: true }),
        settle: async () => {
          throw thrown;
        },
      });
      const response = await fetch(`${base}/weather`, {
        headers: { "payment-signature": paymentHeader },
      });
      const body = await readBody(response);

      assert.equal(response.status, 502);
      assert.deepEqual(body, { error: "Settlement Error" });
      assert.equal(response.headers.get("payment-response"), null);
      assert.ok(logged.includes(thrown));
    } finally {
      console.error = original;
    }
  });

  test("a facilitator settlement timeout returns 502 and does not claim settlement failed", async () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args[1] ?? args[0]);
    };
    const thrown = new FacilitatorTimeoutError("settle", 90_000);

    try {
      const base = await listen({
        verify: async () => ({ isValid: true }),
        settle: async () => {
          throw thrown;
        },
      });
      const response = await fetch(`${base}/weather`, {
        headers: { "payment-signature": paymentHeader },
      });
      const text = await response.text();

      assert.equal(response.status, 502);
      assert.equal(text.includes("San Francisco"), false);
      assert.equal(text.includes("timed out"), false);
      assert.equal(text.includes("settlement_failed"), false);
      assert.deepEqual(JSON.parse(text), { error: "Settlement Error" });
      assert.equal(response.headers.get("payment-response"), null);
      assert.ok(logged.includes(thrown));
    } finally {
      console.error = original;
    }
  });

  test("success: false returns only the reason code and withholds the resource", async () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args[1] ?? args[0]);
    };
    const settleResult: SettleResponse = {
      success: false,
      errorReason: "settlement_pending",
      errorMessage: leakedDetail,
      transaction: "sig-1",
      network: "eip155:84532",
    };

    try {
      const base = await listen({
        verify: async () => ({ isValid: true }),
        settle: async () => settleResult,
      });
      const response = await fetch(`${base}/weather`, {
        headers: { "payment-signature": paymentHeader },
      });
      const body = await readBody(response);

      assert.equal(response.status, 402);
      assert.deepEqual(body, { error: "settlement_pending" });
      assert.deepEqual(
        decodePaymentResponseHeader(response.headers.get("payment-response") ?? ""),
        {
          success: false,
          errorReason: "settlement_pending",
          transaction: "sig-1",
          network: "eip155:84532",
        },
      );
      assert.ok(logged.includes(settleResult));
    } finally {
      console.error = original;
    }
  });

  test("a successful settlement still returns the resource and PAYMENT-RESPONSE", async () => {
    const settleResult: SettleResponse = {
      success: true,
      transaction: "0xabc",
      network: "eip155:84532",
    };
    const base = await listen({
      verify: async () => ({ isValid: true }),
      settle: async () => settleResult,
    });

    const response = await fetch(`${base}/weather`, {
      headers: { "payment-signature": paymentHeader },
    });
    const body = (await response.json()) as { city: string };

    assert.equal(response.status, 200);
    assert.equal(body.city, "San Francisco");
    assert.ok(response.headers.get("payment-response"));
  });

  test("a thrown verify error returns 500 without the error text", async () => {
    const logged: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args[1] ?? args[0]);
    };
    const thrown = new Error(leakedDetail);

    try {
      const base = await listen({
        verify: async () => {
          throw thrown;
        },
        settle: async () => {
          throw new Error("settle should not run");
        },
      });
      const response = await fetch(`${base}/weather`, {
        headers: { "payment-signature": paymentHeader },
      });
      const body = await readBody(response);

      assert.equal(response.status, 500);
      assert.deepEqual(body, { error: "Payment Processing Error" });
      assert.ok(logged.includes(thrown));
    } finally {
      console.error = original;
    }
  });
});

describe("custom server handler exits", () => {
  test("res.send is settled too, and a handler error is not charged", async () => {
    let settles = 0;
    const app = createCustomApp(
      {
        buildPaymentRequirements: async () => [requirements],
        createPaymentRequiredResponse: async (accepts, resource, error) => ({
          x402Version: 2,
          error,
          resource,
          accepts,
        }),
        verifyPayment: async () => ({ isValid: true }),
        settlePayment: async () => {
          settles++;
          return {
            success: false,
            errorReason: "insufficient_funds",
            transaction: "",
            network: "eip155:84532",
          };
        },
      },
      { "GET /report": routes["GET /weather"], "GET /missing": routes["GET /weather"] },
    );
    app.get("/report", (_req, res) => {
      res.send("paid report");
    });
    app.get("/missing", (_req, res) => {
      res.status(404).json({ error: "not found" });
    });
    const server = app.listen(0);
    servers.push(server);
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const headers = { "payment-signature": paymentHeader };

    const report = await fetch(`${base}/report`, { headers });
    assert.equal(report.status, 402);
    assert.ok(!(await report.text()).includes("paid report"));
    assert.equal(settles, 1);

    const missing = await fetch(`${base}/missing`, { headers });
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "not found" });
    assert.equal(settles, 1);
  });
});
