import { describe, it, expect, vi, afterEach } from "vitest";
import express from "express";
import type { Express, NextFunction, Request, Response as ExpressResponse } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  parseSSEStream,
} from "@x402/core/http";
import type { ParsedStreamFrame } from "@x402/core/http";
import { x402ResourceServer } from "@x402/core/server";
import type { RoutesConfig } from "@x402/core/server";
import type { PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import {
  getPaymentStream,
  paymentMiddleware,
  InMemoryStreamRegistry,
  PAYMENT_STREAM_HEADER,
  PAYMENT_STREAM_VERSION,
  STREAMING_NOT_SUPPORTED_ERROR,
} from "./index";
import type { PaymentMiddlewareOptions, PaymentStream } from "./index";

const TEST_NETWORK = "eip155:84532";
const PAYER = "0xpayer";
const accepts = { scheme: "exact", payTo: "0xabc", price: "$1", network: TEST_NETWORK } as const;

const routes: RoutesConfig = {
  "POST /chat": { accepts, stream: { unit: "token", unitsPerChunk: 2, maxChunks: 3 } },
  "GET /feed": { accepts, stream: { unitsPerChunk: 1 } },
  "GET /ticker": { accepts, stream: { unitsPerChunk: 1, keepaliveIntervalMs: 10 } },
  "GET /events": { accepts, mimeType: "text/event-stream" },
  "GET /paid": { accepts },
};

const servers: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

type Harness = {
  baseUrl: string;
  verify: ReturnType<typeof vi.fn>;
  settle: ReturnType<typeof vi.fn>;
};

/**
 * Starts a real Express app behind the payment middleware on an ephemeral port.
 *
 * @param registerRoutes - Adds route handlers after the middleware
 * @param options - Middleware options
 * @param wrapNext - Replaces the middleware's `next` (to simulate a failing downstream)
 * @returns Base URL and facilitator spies
 */
async function startApp(
  registerRoutes: (app: Express) => void,
  options?: PaymentMiddlewareOptions,
  wrapNext?: NextFunction,
): Promise<Harness> {
  const verify = vi.fn(async () => ({ isValid: true, payer: PAYER }));
  const settle = vi.fn(
    async (): Promise<SettleResponse> => ({
      success: true,
      transaction: "0xtx",
      network: TEST_NETWORK,
      payer: PAYER,
    }),
  );
  const resourceServer = new x402ResourceServer({
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: TEST_NETWORK }],
      extensions: [],
      signers: {},
    }),
    verify,
    settle,
  });
  resourceServer.register(TEST_NETWORK, {
    scheme: "exact",
    parsePrice: async () => ({ amount: "100", asset: "0xasset", extra: {} }),
    enhancePaymentRequirements: async requirements => requirements,
    defaultAssetTransferMethod: "default",
    paymentFlows: { default: { supported: ["authorization"], default: "authorization" } },
  });
  await resourceServer.initialize();

  const app = express();
  const middleware = paymentMiddleware(
    routes,
    resourceServer,
    undefined,
    undefined,
    false,
    options,
  );
  app.use(
    wrapNext ? (req: Request, res: ExpressResponse) => middleware(req, res, wrapNext) : middleware,
  );
  registerRoutes(app);

  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    verify,
    settle,
  };
}

/**
 * Fetches the unpaid 402 offer for a route.
 *
 * @param url - Route URL
 * @param method - HTTP method
 * @returns The decoded PaymentRequired
 */
async function unpaidOffer(url: string, method: string): Promise<PaymentRequired> {
  const response = await fetch(url, { method });
  expect(response.status).toBe(402);
  return decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED")!);
}

/**
 * PAYMENT-SIGNATURE header paying an offer's first option.
 *
 * @param offer - Offer to pay
 * @param accepted - Requirements to pay (defaults to the first option)
 * @returns Header value
 */
function paymentSignature(
  offer: PaymentRequired,
  accepted: PaymentRequirements = offer.accepts[0],
): string {
  return encodePaymentSignatureHeader({
    x402Version: 2,
    resource: offer.resource,
    accepted,
    payload: {},
  });
}

/**
 * Pays a streaming route's offer as an opted-in client.
 *
 * @param url - Route URL
 * @param method - HTTP method
 * @param signal - Optional abort signal for the request
 * @returns The open response
 */
async function payStreamOpen(url: string, method: string, signal?: AbortSignal) {
  const offer = await unpaidOffer(url, method);
  return fetch(url, {
    method,
    signal,
    headers: {
      "PAYMENT-SIGNATURE": paymentSignature(offer),
      [PAYMENT_STREAM_HEADER]: PAYMENT_STREAM_VERSION,
    },
  });
}

/**
 * Pays a streaming route's offer and opens the stream as an opted-in client.
 *
 * @param url - Route URL
 * @param method - HTTP method
 * @param signal - Optional abort signal for the request
 * @returns The open response and a frame reader over its body
 */
async function openStream(url: string, method: string, signal?: AbortSignal) {
  const response = await payStreamOpen(url, method, signal);
  const frames = parseSSEStream(response.body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
  const read: ParsedStreamFrame[] = [];
  const readUntil = async (
    predicate: (frame: ParsedStreamFrame) => boolean,
  ): Promise<ParsedStreamFrame> => {
    for (;;) {
      const next = await frames.next();
      if (next.done) {
        throw new Error(`stream ended before the expected frame; read ${JSON.stringify(read)}`);
      }
      read.push(next.value);
      if (predicate(next.value)) {
        return next.value;
      }
    }
  };
  return { response, read, readUntil };
}

/**
 * A promise with its resolver exposed.
 *
 * @returns The promise and its resolve function
 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

const isKind =
  (kind: ParsedStreamFrame["kind"]) =>
  (frame: ParsedStreamFrame): boolean =>
    frame.kind === kind;

const applicationData = (frames: ParsedStreamFrame[]): string[] =>
  frames.flatMap(frame => (frame.kind === "application" ? [frame.event.data] : []));

describe("express metered streaming", () => {
  it("delivers the first event before the handler finishes", async () => {
    const gate = deferred();
    const { baseUrl } = await startApp(app => {
      app.post("/chat", async (_req, res) => {
        const stream = getPaymentStream(res);
        await stream.send("t1", { units: 1 });
        await gate.promise;
        await stream.send("t2", { units: 1 });
        await stream.end();
      });
    });

    const { response, read, readUntil } = await openStream(`${baseUrl}/chat`, "POST");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
    const first = await readUntil(isKind("application"));
    expect(first).toEqual({ kind: "application", event: { event: "message", data: "t1" } });

    gate.resolve();
    const end = await readUntil(isKind("stream_end"));
    expect(applicationData(read)).toEqual(["t1", "t2"]);
    expect(end).toEqual({
      kind: "stream_end",
      summary: { chunksPurchased: 1, unitsDelivered: 2, totalCharged: "100", reason: "complete" },
    });
  });

  it("pauses at unit kN+1 until a POST refill returns 204, running the handler once", async () => {
    let handlerCalls = 0;
    const { baseUrl, settle } = await startApp(app => {
      app.post("/chat", async (_req, res) => {
        handlerCalls++;
        const stream = getPaymentStream(res);
        for (const token of ["t1", "t2", "t3"]) {
          await stream.send(token, { units: 1 });
        }
        await stream.end();
      });
    });

    const { read, readUntil } = await openStream(`${baseUrl}/chat`, "POST");
    const offerFrame = await readUntil(isKind("payment_required"));
    expect(applicationData(read)).toEqual(["t1", "t2"]);
    expect(settle).toHaveBeenCalledTimes(1);
    const refillOffer = (offerFrame as Extract<ParsedStreamFrame, { kind: "payment_required" }>)
      .paymentRequired;
    expect(refillOffer.accepts[0].extra.stream).toMatchObject({ chunk: 2 });

    const refill = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": paymentSignature(refillOffer) },
    });

    expect(refill.status).toBe(204);
    expect(await refill.text()).toBe("");
    const end = await readUntil(isKind("stream_end"));
    expect(applicationData(read)).toEqual(["t1", "t2", "t3"]);
    expect(end).toMatchObject({
      summary: { chunksPurchased: 2, unitsDelivered: 3, totalCharged: "200", reason: "complete" },
    });
    expect(handlerCalls).toBe(1);
    expect(settle).toHaveBeenCalledTimes(2);
  });

  it("accepts a POST refill on a GET streaming route without invoking any handler", async () => {
    let postHandlerCalls = 0;
    const { baseUrl } = await startApp(app => {
      app.get("/feed", async (_req, res) => {
        const stream = getPaymentStream(res);
        await stream.send("a", { units: 1 });
        await stream.send("b", { units: 1 });
        await stream.end();
      });
      app.post("/feed", (_req, res) => {
        postHandlerCalls++;
        res.send("handler");
      });
    });

    const { read, readUntil } = await openStream(`${baseUrl}/feed`, "GET");
    const offerFrame = await readUntil(isKind("payment_required"));
    const refillOffer = (offerFrame as Extract<ParsedStreamFrame, { kind: "payment_required" }>)
      .paymentRequired;
    const refill = await fetch(`${baseUrl}/feed`, {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": paymentSignature(refillOffer) },
    });

    expect(refill.status).toBe(204);
    expect(await readUntil(isKind("stream_end"))).toMatchObject({
      summary: { chunksPurchased: 2, unitsDelivered: 2, reason: "complete" },
    });
    expect(applicationData(read)).toEqual(["a", "b"]);
    expect(postHandlerCalls).toBe(0);
  });

  it("sends keepalive comments while paused for a refill", async () => {
    const { baseUrl } = await startApp(app => {
      app.get("/ticker", async (_req, res) => {
        const stream = getPaymentStream(res);
        await stream.send("a", { units: 1 });
        await stream.send("b", { units: 1 });
        await stream.end();
      });
    });

    const response = await payStreamOpen(`${baseUrl}/ticker`, "GET");
    const decoder = new TextDecoder();
    let text = "";
    for await (const bytes of response.body as AsyncIterable<Uint8Array>) {
      text += decoder.decode(bytes, { stream: true });
      if (text.includes(": keepalive\n\n")) {
        break;
      }
    }

    expect(text.indexOf("event: x402-payment-required")).toBeGreaterThan(-1);
    expect(text.indexOf(": keepalive\n\n")).toBeGreaterThan(
      text.indexOf("event: x402-payment-required"),
    );
  });

  it("returns 500 for a refill when the stream registry fails", async () => {
    /**
     *
     */
    class FailingRegistry extends InMemoryStreamRegistry {
      /**
       * Rejects every lookup.
       */
      override async get(): Promise<undefined> {
        throw new Error("registry unavailable");
      }
    }
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { baseUrl } = await startApp(() => {}, { streamRegistry: new FailingRegistry() });
    const offer = await unpaidOffer(`${baseUrl}/chat`, "POST");
    const accepted = {
      ...offer.accepts[0],
      extra: { stream: { id: "ms_00000000000000000000000000000any", chunk: 2 } },
    };

    const refill = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": paymentSignature(offer, accepted) },
    });

    expect(refill.status).toBe(500);
    consoleError.mockRestore();
  });

  it("answers a refill for an unknown stream with 410 without invoking the handler", async () => {
    let handlerCalls = 0;
    const { baseUrl, verify, settle } = await startApp(app => {
      app.post("/chat", (_req, res) => {
        handlerCalls++;
        res.send("handler");
      });
    });
    const offer = await unpaidOffer(`${baseUrl}/chat`, "POST");
    const accepted = {
      ...offer.accepts[0],
      extra: { stream: { id: "ms_0000000000000000000000000unknown", chunk: 2 } },
    };

    const refill = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": paymentSignature(offer, accepted) },
    });

    expect(refill.status).toBe(410);
    expect(refill.headers.get("cache-control")).toBe("no-store");
    expect(handlerCalls).toBe(0);
    expect(verify).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("rejects a legacy client without PAYMENT-STREAM before verify or settle", async () => {
    let handlerCalls = 0;
    const { baseUrl, verify, settle } = await startApp(app => {
      app.post("/chat", (_req, res) => {
        handlerCalls++;
        res.send("handler");
      });
    });
    const offer = await unpaidOffer(`${baseUrl}/chat`, "POST");

    const response = await fetch(`${baseUrl}/chat`, {
      method: "POST",
      headers: { "PAYMENT-SIGNATURE": paymentSignature(offer) },
    });

    expect(response.status).toBe(402);
    const required = decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED")!);
    expect(required.error).toBe(STREAMING_NOT_SUPPORTED_ERROR);
    expect(verify).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(handlerCalls).toBe(0);
  });

  it("serves a single-payment text/event-stream route to a non-streaming client", async () => {
    const { baseUrl, settle } = await startApp(app => {
      app.get("/events", (_req, res) => {
        res.type("text/event-stream").send("data: hello\n\n");
      });
    });
    const offer = await unpaidOffer(`${baseUrl}/events`, "GET");

    expect(offer.resource.mimeType).toBe("text/event-stream");
    expect(offer.accepts[0].extra.stream).toBeUndefined();
    const response = await fetch(`${baseUrl}/events`, {
      headers: { "PAYMENT-SIGNATURE": paymentSignature(offer) },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("data: hello\n\n");
    expect(decodePaymentResponseHeader(response.headers.get("PAYMENT-RESPONSE")!).success).toBe(
      true,
    );
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it("keeps buffering non-streaming routes until settlement", async () => {
    const gate = deferred();
    const { baseUrl } = await startApp(app => {
      app.get("/paid", async (_req, res) => {
        res.write("a");
        await gate.promise;
        res.end("b");
      });
    });
    const offer = await unpaidOffer(`${baseUrl}/paid`, "GET");

    let headersReceived = false;
    const pending = fetch(`${baseUrl}/paid`, {
      headers: { "PAYMENT-SIGNATURE": paymentSignature(offer) },
    }).then(response => {
      headersReceived = true;
      return response;
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(headersReceived).toBe(false);
    gate.resolve();
    const response = await pending;

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ab");
    expect(response.headers.get("PAYMENT-RESPONSE")).not.toBeNull();
  });

  it.each(["/free", "/paid"])("getPaymentStream throws on %s", async path => {
    let thrown: unknown;
    const { baseUrl } = await startApp(app => {
      app.get(path, (_req, res) => {
        try {
          getPaymentStream(res);
        } catch (error) {
          thrown = error;
        }
        res.send("ok");
      });
    });
    const offer = path === "/paid" ? await unpaidOffer(`${baseUrl}${path}`, "GET") : undefined;

    const response = await fetch(`${baseUrl}${path}`, {
      headers: offer ? { "PAYMENT-SIGNATURE": paymentSignature(offer) } : {},
    });

    expect(response.status).toBe(200);
    expect(thrown).toBeInstanceOf(Error);
  });

  it("aborts stream.signal and settles delivered units when the client disconnects", async () => {
    let stream: PaymentStream | undefined;
    const aborted = deferred();
    const { baseUrl, settle } = await startApp(app => {
      app.post("/chat", async (_req, res) => {
        stream = getPaymentStream(res);
        stream.signal.addEventListener("abort", aborted.resolve);
        await stream.send("t1", { units: 1 });
      });
    });
    const client = new AbortController();
    const { readUntil } = await openStream(`${baseUrl}/chat`, "POST", client.signal);
    await readUntil(isKind("application"));

    client.abort();
    await aborted.promise;

    expect(stream!.signal.aborted).toBe(true);
    await vi.waitFor(() => expect(settle).toHaveBeenCalledTimes(1));
    expect(await stream!.end()).toMatchObject({ unitsDelivered: 1, reason: "client_closed" });
  });

  it("returns 500 without running the handler when the stream cannot open", async () => {
    /**
     *
     */
    class FailingRegistry extends InMemoryStreamRegistry {
      /**
       * Rejects every registration.
       */
      override async register(): Promise<void> {
        throw new Error("registry unavailable");
      }
    }
    let handlerCalls = 0;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { baseUrl } = await startApp(
      app => {
        app.post("/chat", (_req, res) => {
          handlerCalls++;
          res.send("handler");
        });
      },
      { streamRegistry: new FailingRegistry() },
    );

    const { response } = await openStream(`${baseUrl}/chat`, "POST");

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(handlerCalls).toBe(0);
    consoleError.mockRestore();
  });

  it("ends the stream with reason error when the downstream next throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { baseUrl } = await startApp(
      () => {},
      undefined,
      () => {
        throw new Error("downstream failed");
      },
    );

    const { response, readUntil } = await openStream(`${baseUrl}/chat`, "POST");

    expect(response.status).toBe(200);
    expect(await readUntil(isKind("stream_end"))).toMatchObject({
      summary: { unitsDelivered: 0, reason: "error" },
    });
    consoleError.mockRestore();
  });
});
