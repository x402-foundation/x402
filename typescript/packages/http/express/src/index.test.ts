import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import http from "node:http";
import { gzipSync } from "node:zlib";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Request, Response } from "express";
import type {
  CompletedSettlement,
  HTTPProcessResult,
  x402HTTPResourceServer,
  PaywallProvider,
  FacilitatorClient,
} from "@x402/core/server";
import { validateBazaarRouteExtensions } from "@x402/extensions/bazaar";
import {
  checkIfBazaarNeeded,
  FacilitatorResponseError,
  x402ResourceServer,
  x402HTTPResourceServer as HTTPResourceServer,
} from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SchemeNetworkServer } from "@x402/core/types";
import {
  paymentMiddleware,
  paymentMiddlewareFromConfig,
  paymentMiddlewareFromHTTPServer,
  setSettlementOverrides,
  getVerifiedPayment,
  type SchemeRegistration,
  type VerifiedPayment,
} from "./index";

// --- Test Fixtures ---
const mockRoutes = {
  "/api/*": {
    accepts: { scheme: "exact", payTo: "0x123", price: "$0.01", network: "eip155:84532" },
  },
} as const;

const mockPaymentPayload = {
  scheme: "exact",
  network: "eip155:84532",
  payload: { signature: "0xabc" },
} as unknown as PaymentPayload;

const mockPaymentRequirements = {
  scheme: "exact",
  network: "eip155:84532",
  maxAmountRequired: "1000",
  payTo: "0x123",
} as unknown as PaymentRequirements;

// --- Mock setup ---
let mockProcessHTTPRequest: ReturnType<typeof vi.fn>;
let mockProcessSettlement: ReturnType<typeof vi.fn>;
let mockCreateCompletedSettlementHeaders: ReturnType<typeof vi.fn>;
let mockCreateFailurePathSettlementHeaders: ReturnType<typeof vi.fn>;
let mockRegisterPaywallProvider: ReturnType<typeof vi.fn>;
let mockRequiresPayment: ReturnType<typeof vi.fn>;

type PaymentVerifiedResult = Extract<HTTPProcessResult, { type: "payment-verified" }>;
type MockHTTPProcessResult =
  | Exclude<HTTPProcessResult, PaymentVerifiedResult>
  | (Omit<PaymentVerifiedResult, "cancellationDispatcher"> & {
      cancellationDispatcher?: PaymentVerifiedResult["cancellationDispatcher"];
    });

/**
 * Creates a mock payment cancellation dispatcher.
 *
 * @returns Mock payment cancellation dispatcher.
 */
function createMockPaymentCancellationDispatcher(): PaymentVerifiedResult["cancellationDispatcher"] {
  return {
    cancel: vi.fn().mockResolvedValue(undefined),
  } as unknown as PaymentVerifiedResult["cancellationDispatcher"];
}

type MockHTTPResourceServerOverrides = {
  initialize?: () => Promise<void>;
};

/**
 * Builds a mock x402HTTPResourceServer instance for constructor mocks.
 * Must use a `function` implementation so `new x402HTTPResourceServer()` works.
 *
 * @param server - Resource server passed to the HTTP server constructor.
 * @param routes - Route config passed to the HTTP server constructor.
 * @param overrides - Optional overrides (e.g. custom initialize).
 * @returns Mock HTTP resource server.
 */
function buildMockHTTPResourceServer(
  server: unknown,
  routes: unknown,
  overrides: MockHTTPResourceServerOverrides = {},
): x402HTTPResourceServer {
  return {
    initialize: overrides.initialize ?? vi.fn().mockResolvedValue(undefined),
    processHTTPRequest: mockProcessHTTPRequest,
    processSettlement: mockProcessSettlement,
    createCompletedSettlementHeaders: mockCreateCompletedSettlementHeaders,
    createFailurePathSettlementHeaders: mockCreateFailurePathSettlementHeaders,
    registerPaywallProvider: mockRegisterPaywallProvider,
    requiresPayment: mockRequiresPayment,
    routes,
    server: server || {
      hasExtension: vi.fn().mockReturnValue(false),
      registerExtension: vi.fn(),
    },
  } as unknown as x402HTTPResourceServer;
}

/**
 * Returns a constructor mock for x402HTTPResourceServer.
 *
 * @param overrides - Optional constructor overrides for the mock HTTP server.
 * @returns A constructible mock for x402HTTPResourceServer.
 */
function mockHTTPResourceServerConstructor(overrides: MockHTTPResourceServerOverrides = {}) {
  return function (server: unknown, routes: unknown) {
    return buildMockHTTPResourceServer(server, routes, overrides);
  };
}

vi.mock("@x402/core/server", async importOriginal => {
  const actual = await importOriginal<typeof import("@x402/core/server")>();
  return {
    ...actual,
    SETTLEMENT_OVERRIDES_HEADER: "Settlement-Overrides",
    FacilitatorResponseError: class FacilitatorResponseError extends Error {
      /**
       * Creates a mock facilitator response error.
       *
       * @param message - Error message.
       */
      constructor(message: string) {
        super(message);
        this.name = "FacilitatorResponseError";
      }
    },
    getFacilitatorResponseError: (error: unknown) => {
      let current = error;
      while (current instanceof Error) {
        if (current.name === "FacilitatorResponseError") {
          return current;
        }
        current = (current as Error & { cause?: unknown }).cause;
      }
      return null;
    },
    x402ResourceServer: vi.fn().mockImplementation(function () {
      return {
        initialize: vi.fn().mockResolvedValue(undefined),
        registerExtension: vi.fn(),
        register: vi.fn(),
        hasExtension: vi.fn().mockReturnValue(false),
      };
    }),
    x402HTTPResourceServer: vi.fn().mockImplementation(mockHTTPResourceServerConstructor()),
    checkIfBazaarNeeded: vi.fn().mockReturnValue(false),
  };
});

vi.mock("@x402/extensions/bazaar", () => ({
  bazaarResourceServerExtension: {},
  validateBazaarRouteExtensions: vi.fn(),
}));

// --- Mock Factories ---
/**
 * Sets up the mock HTTP server to return specified results.
 *
 * @param processResult - The result to return from processHTTPRequest.
 * @param settlementResult - Result to return from processSettlement.
 */
function setupMockHttpServer(
  processResult: MockHTTPProcessResult,
  settlementResult:
    | { success: true; headers: Record<string, string> }
    | {
        success: false;
        errorReason: string;
        headers: Record<string, string>;
        response: {
          status: number;
          headers: Record<string, string>;
          body?: unknown;
          isHtml?: boolean;
        };
      } = {
    success: true,
    headers: {},
  },
): void {
  const normalizedResult =
    processResult.type === "payment-verified"
      ? {
          ...processResult,
          cancellationDispatcher:
            processResult.cancellationDispatcher ?? createMockPaymentCancellationDispatcher(),
        }
      : processResult;
  mockProcessHTTPRequest.mockResolvedValue(normalizedResult);
  mockProcessSettlement.mockResolvedValue(settlementResult);
}

/**
 * Creates a mock Express Request for testing.
 *
 * @param options - Configuration options for the mock request.
 * @param options.path - The request URL path.
 * @param options.method - The HTTP method.
 * @param options.headers - Request headers.
 * @returns A mock Express Request.
 */
function createMockRequest(
  options: {
    path?: string;
    method?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const headers = options.headers || {};
  return {
    path: options.path || "/api/test",
    method: options.method || "GET",
    header: vi.fn((name: string) => headers[name.toLowerCase()]),
    headers: headers,
  } as unknown as Request;
}

/**
 * Creates a mock Express Response for testing.
 *
 * @returns A mock Express Response with tracking for method calls.
 */
function createMockResponse(): Response & {
  _status: number;
  _headers: Record<string, string>;
  _body: unknown;
  _ended: boolean;
} {
  const res = {
    _status: 200,
    _headers: {} as Record<string, string>,
    _body: undefined as unknown,
    _ended: false,
    statusCode: 200,
    status: vi.fn(function (this: typeof res, code: number) {
      this._status = code;
      this.statusCode = code;
      return this;
    }),
    setHeader: vi.fn(function (this: typeof res, key: string, value: string) {
      this._headers[key] = value;
      return this;
    }),
    getHeaders: vi.fn(function (this: typeof res) {
      return this._headers;
    }),
    getHeader: vi.fn(function (this: typeof res, key: string) {
      return this._headers[key] ?? undefined;
    }),
    removeHeader: vi.fn(function (this: typeof res, key: string) {
      delete this._headers[key];
      return this;
    }),
    json: vi.fn(function (this: typeof res, body: unknown) {
      this._body = body;
      this._ended = true;
      return this;
    }),
    send: vi.fn(function (this: typeof res, body: unknown) {
      this._body = body;
      this._ended = true;
      return this;
    }),
    writeHead: vi.fn(function (this: typeof res) {
      return this;
    }),
    write: vi.fn(function () {
      return true;
    }),
    end: vi.fn(function (this: typeof res) {
      this._ended = true;
      return this;
    }),
    flushHeaders: vi.fn(),
  };
  return res as unknown as Response & typeof res;
}

// --- Tests ---
describe("paymentMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessHTTPRequest = vi.fn();
    mockProcessSettlement = vi.fn();
    mockCreateCompletedSettlementHeaders = vi.fn((_settlement, existingCacheControl) => ({
      "PAYMENT-RESPONSE": "before-handler-receipt",
      "Cache-Control": existingCacheControl ? `${existingCacheControl}, private` : "private",
    }));
    mockCreateFailurePathSettlementHeaders = vi.fn((cancelSettlement, beforeHandlerSettlement) => {
      if (cancelSettlement) {
        return {
          "PAYMENT-RESPONSE": cancelSettlement.success
            ? "cancel-receipt"
            : "cancel-failure-receipt",
          "Cache-Control": "private",
        };
      }
      if (beforeHandlerSettlement) {
        return mockCreateCompletedSettlementHeaders(beforeHandlerSettlement, null);
      }
      return undefined;
    });
    mockRegisterPaywallProvider = vi.fn();
    mockRequiresPayment = vi.fn().mockReturnValue(true);

    vi.mocked(HTTPResourceServer).mockImplementation(mockHTTPResourceServerConstructor());
  });

  it("calls next() when no-payment-required", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(mockProcessHTTPRequest).toHaveBeenCalled();
  });

  it("uses the raw path when percent-decoding fails", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    await middleware(createMockRequest({ path: "/api/%" }), createMockResponse(), vi.fn());

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/api/%", decodedPath: "/api/%" }),
      undefined,
    );
  });

  it("returns 402 HTML for payment-error with isHtml", async () => {
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        body: "<html>Paywall</html>",
        headers: {},
        isHtml: true,
      },
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.send).toHaveBeenCalledWith("<html>Paywall</html>");
  });

  it("returns 402 JSON with an empty object when payment-error has no body", async () => {
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        headers: {},
        isHtml: false,
      },
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(createMockRequest(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({});
  });

  it("loads and validates the bazaar extension when routes need it", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    setupMockHttpServer({ type: "no-payment-required" });
    const resourceServer = {
      hasExtension: vi.fn().mockReturnValue(false),
      registerExtension: vi.fn(),
    };

    const middleware = paymentMiddleware(
      mockRoutes,
      resourceServer as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const next = vi.fn();
    await middleware(createMockRequest(), createMockResponse(), next);

    expect(next).toHaveBeenCalled();
    expect(mockProcessHTTPRequest).toHaveBeenCalled();
    expect(resourceServer.hasExtension).toHaveBeenCalledWith("bazaar");
  });

  it("skips bazaar registration when the extension is already present", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    setupMockHttpServer({ type: "no-payment-required" });
    const resourceServer = {
      hasExtension: vi.fn().mockReturnValue(true),
      registerExtension: vi.fn(),
    };

    const middleware = paymentMiddleware(
      mockRoutes,
      resourceServer as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const next = vi.fn();
    await middleware(createMockRequest(), createMockResponse(), next);

    expect(next).toHaveBeenCalled();
    expect(resourceServer.registerExtension).not.toHaveBeenCalled();
  });

  it("logs and continues when bazaar extension validation fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    vi.mocked(validateBazaarRouteExtensions).mockImplementationOnce(() => {
      throw new Error("invalid bazaar");
    });
    setupMockHttpServer({ type: "no-payment-required" });
    const resourceServer = {
      hasExtension: vi.fn().mockReturnValue(false),
      registerExtension: vi.fn(),
    };

    const middleware = paymentMiddleware(
      mockRoutes,
      resourceServer as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const next = vi.fn();
    await middleware(createMockRequest(), createMockResponse(), next);

    expect(consoleError).toHaveBeenCalledWith(
      "Failed to load bazaar extension:",
      expect.any(Error),
    );
    expect(next).toHaveBeenCalled();
    expect(mockProcessHTTPRequest).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("sends a declared text/plain payment-error body without JSON encoding", async () => {
    const expected = "Payment required.\nPreview line 2.";
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        body: expected,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        isHtml: false,
      },
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const res = createMockResponse();

    await middleware(createMockRequest(), res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.send).toHaveBeenCalledWith(expected);
    expect(res.json).not.toHaveBeenCalled();
  });

  it("returns 402 JSON for payment-error", async () => {
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        body: { error: "Payment required" },
        headers: {},
        isHtml: false,
      },
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({ error: "Payment required" });
  });

  it("sets custom headers from payment-error response", async () => {
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        body: { error: "Payment required" },
        headers: { "X-Custom-Header": "custom-value" },
        isHtml: false,
      },
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(res.setHeader).toHaveBeenCalledWith("X-Custom-Header", "custom-value");
  });

  it("settles and returns response for payment-verified with successful handler", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      // Simulate handler calling res.end()
      res.statusCode = 200;
      res.end();
    });

    await middleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(mockProcessSettlement).toHaveBeenCalledWith(
      mockPaymentPayload,
      mockPaymentRequirements,
      undefined,
      expect.objectContaining({
        request: expect.objectContaining({
          path: "/api/test",
          method: "GET",
        }),
        responseBody: expect.any(Buffer),
      }),
      undefined,
      undefined,
    );
    expect(res.setHeader).toHaveBeenCalledWith("PAYMENT-RESPONSE", "settled");
  });

  it("exposes the verified payment to the route handler", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      payer: "0xpayer",
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    let seen: VerifiedPayment | undefined;
    const next = vi.fn(() => {
      seen = getVerifiedPayment(req);
      res.end();
    });

    await middleware(req, res, next);

    expect(seen).toEqual({
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      payer: "0xpayer",
    });
  });

  it("does not expose a payment when none is required", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    await middleware(req, createMockResponse(), vi.fn());

    expect(getVerifiedPayment(req)).toBeUndefined();
  });

  it("buffers writeHead, write, flushHeaders, and end until settlement succeeds", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const originalWriteHead = res.writeHead as ReturnType<typeof vi.fn>;
    const originalWrite = res.write as ReturnType<typeof vi.fn>;
    const originalFlushHeaders = res.flushHeaders as ReturnType<typeof vi.fn>;
    const originalEnd = res.end as ReturnType<typeof vi.fn>;
    const next = vi.fn(() => {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "max-age=60");
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("hello ");
      res.flushHeaders();
      res.end("world");
    });

    await middleware(req, res, next);

    expect(mockProcessSettlement).toHaveBeenCalled();
    const settlementArgs = mockProcessSettlement.mock.calls[0][3] as { responseBody: Buffer };
    expect(settlementArgs.responseBody.toString()).toBe("hello world");
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "max-age=60, private");
    expect(originalWriteHead).toHaveBeenCalledWith(200, { "Content-Type": "text/plain" });
    expect(originalWrite).toHaveBeenCalledWith("hello ");
    expect(originalFlushHeaders).toHaveBeenCalled();
    expect(originalEnd).toHaveBeenCalledWith("world");
  });

  it("captures explicit encodings and writeHead headers for delivery binding", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );
    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    await middleware(
      req,
      res,
      vi.fn(() => {
        res.writeHead(200, { "Content-Encoding": "gzip" });
        res.write("e9", "hex");
        res.end("w6k=", "base64");
      }),
    );
    const settlementArgs = mockProcessSettlement.mock.calls[0][3];
    expect(settlementArgs.responseBody).toEqual(Buffer.from([0xe9, 0xc3, 0xa9]));
    expect(settlementArgs.responseHeaders["content-encoding"]).toBe("gzip");
  });

  it.each([
    { method: "HEAD", status: 200 },
    { method: "GET", status: 204 },
    { method: "GET", status: 304 },
  ])("captures empty delivered body for $method $status", async ({ method, status }) => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );
    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest({ method });
    const res = createMockResponse();
    await middleware(
      req,
      res,
      vi.fn(() => {
        res.statusCode = status;
        res.end("suppressed body");
      }),
    );
    expect(mockProcessSettlement.mock.calls[0][3].responseBody).toBeUndefined();
  });

  it("replays buffered writeHead, write, and flushHeaders when the handler returns >= 400", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const originalWriteHead = res.writeHead as ReturnType<typeof vi.fn>;
    const originalWrite = res.write as ReturnType<typeof vi.fn>;
    const originalFlushHeaders = res.flushHeaders as ReturnType<typeof vi.fn>;
    const originalEnd = res.end as ReturnType<typeof vi.fn>;
    const next = vi.fn(() => {
      res.statusCode = 500;
      res.setHeader("Cache-Control", "max-age=10");
      res.writeHead(500, { "Content-Type": "application/json" });
      res.write('{"error":"upstream"}');
      res.flushHeaders();
      res.end();
    });

    await middleware(req, res, next);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(originalWriteHead).toHaveBeenCalledWith(500, { "Content-Type": "application/json" });
    expect(originalWrite).toHaveBeenCalledWith('{"error":"upstream"}');
    expect(originalFlushHeaders).toHaveBeenCalled();
    expect(originalEnd).toHaveBeenCalled();
  });

  it("does not settle when the handler sets an error status only through writeHead", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const originalWriteHead = res.writeHead as ReturnType<typeof vi.fn>;
    const next = vi.fn(() => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end('{"error":"upstream"}');
    });

    await middleware(req, res, next);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(originalWriteHead).toHaveBeenCalledWith(500, { "Content-Type": "application/json" });
  });

  it("strips settlement override header from client response", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.setHeader("Settlement-Overrides", JSON.stringify({ amount: "32%" }));
      res.statusCode = 200;
      res.end();
    });

    await middleware(req, res, next);

    expect(res.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(res._headers["Settlement-Overrides"]).toBeUndefined();
  });

  it("skips settlement when handler returns >= 400", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      // Simulate handler returning error
      res.setHeader("Settlement-Overrides", JSON.stringify({ amount: "32%" }));
      res.statusCode = 500;
      res.end();
    });

    await middleware(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      undefined,
      mockPaymentPayload,
      null,
    );
    expect(res.setHeader).not.toHaveBeenCalledWith("PAYMENT-RESPONSE", expect.anything());
    expect(res.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(res._headers["Settlement-Overrides"]).toBeUndefined();
    const cancellationDispatcher = (await mockProcessHTTPRequest.mock.results[0].value)
      .cancellationDispatcher;
    expect(cancellationDispatcher.cancel).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "handler_failed",
        responseStatus: 500,
      }),
    );
  });

  it("echoes before-handler PAYMENT-RESPONSE when handler returns >= 400", async () => {
    const beforeHandlerSettlement = {
      phase: "before-handler" as const,
      flow: "upfront" as const,
      result: {
        success: true,
        transaction: "0xdeposit",
        network: "eip155:84532" as const,
      },
      requirements: mockPaymentRequirements,
    };
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
        beforeHandlerSettlement,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.statusCode = 500;
      res.end();
    });

    await middleware(req, res, next);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      beforeHandlerSettlement,
      mockPaymentPayload,
      null,
    );
    expect(res.setHeader).toHaveBeenCalledWith("PAYMENT-RESPONSE", "before-handler-receipt");
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "private");
  });

  it("prefers cancel refund receipt over deposit echo when handler fails", async () => {
    const cancel = vi.fn().mockResolvedValue({
      success: true,
      amount: "0",
      transaction: "0xrefund",
      network: "eip155:84532",
    });
    const beforeHandlerSettlement = {
      phase: "before-handler" as const,
      flow: "escrow" as const,
      result: {
        success: true,
        amount: "100000",
        transaction: "0xdeposit",
        network: "eip155:84532" as const,
      },
      requirements: mockPaymentRequirements,
    };
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
      beforeHandlerSettlement,
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.statusCode = 500;
      res.end();
    });

    await middleware(req, res, next);

    expect(cancel).toHaveBeenCalledWith({
      reason: "handler_failed",
      responseStatus: 500,
    });
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, amount: "0", transaction: "0xrefund" }),
      beforeHandlerSettlement,
      mockPaymentPayload,
      null,
    );
    expect(res.setHeader).toHaveBeenCalledWith("PAYMENT-RESPONSE", "cancel-receipt");
  });

  it("surfaces failed refund with deposit recovery extra when cancel settle fails", async () => {
    const cancel = vi.fn().mockResolvedValue({
      success: false,
      errorReason: "refund_failed",
      transaction: "",
      network: "eip155:84532",
    });
    const beforeHandlerSettlement = {
      phase: "before-handler" as const,
      flow: "escrow" as const,
      result: {
        success: true,
        amount: "100000",
        transaction: "0xdeposit",
        network: "eip155:84532" as const,
      },
      requirements: mockPaymentRequirements,
    };
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: {
        ...mockPaymentPayload,
        payload: { channelId: "channel-123" },
      } as PaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
      beforeHandlerSettlement,
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.statusCode = 500;
      res.end();
    });

    await middleware(req, res, next);

    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, errorReason: "refund_failed" }),
      beforeHandlerSettlement,
      expect.objectContaining({ payload: { channelId: "channel-123" } }),
      null,
    );
    expect(res.setHeader).toHaveBeenCalledWith("PAYMENT-RESPONSE", "cancel-failure-receipt");
  });

  it("cancels payment when handler throws", async () => {
    const cancellationDispatcher = createMockPaymentCancellationDispatcher();
    const beforeHandlerSettlement = {
      phase: "before-handler" as const,
      flow: "upfront" as const,
      result: {
        success: true,
        transaction: "0xdeposit",
        network: "eip155:84532" as const,
      },
      requirements: mockPaymentRequirements,
    };
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
        cancellationDispatcher,
        beforeHandlerSettlement,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const handlerError = new Error("Handler failed");
    const next = vi.fn((error?: unknown) => {
      if (error) {
        return;
      }
      setSettlementOverrides(res, { amount: "32%" });
      throw handlerError;
    });

    await middleware(req, res, next);

    expect(cancellationDispatcher.cancel).toHaveBeenCalledWith({
      reason: "handler_threw",
      error: handlerError,
    });
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      beforeHandlerSettlement,
      mockPaymentPayload,
      null,
    );
    expect(res.setHeader).toHaveBeenCalledWith("PAYMENT-RESPONSE", "before-handler-receipt");
    expect(res.setHeader).toHaveBeenCalledWith("Cache-Control", "private");
    expect(res.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(res._headers["Settlement-Overrides"]).toBeUndefined();
    expect(next).toHaveBeenCalledWith(handlerError);
  });

  it("returns 402 when settlement throws error", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    mockProcessSettlement.mockRejectedValue(new Error("Settlement rejected"));

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.setHeader("Settlement-Overrides", JSON.stringify({ amount: "32%" }));
      res.statusCode = 200;
      res.end();
    });

    await middleware(req, res, next);

    expect(res.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({ error: "settlement_failed" });
  });

  it("returns 502 when facilitator init fails during protected request", async () => {
    const initialize = vi.fn().mockRejectedValue(
      new Error("Failed to initialize: no supported payment kinds loaded from any facilitator.", {
        cause: new FacilitatorResponseError(
          "Facilitator supported returned invalid JSON: not-json",
        ),
      }),
    );

    vi.mocked(HTTPResourceServer).mockImplementation(
      mockHTTPResourceServerConstructor({ initialize }),
    );

    const middleware = paymentMiddleware(mockRoutes, {} as unknown as x402ResourceServer);
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: "Facilitator supported returned invalid JSON: not-json",
    });
  });

  it("retries initialization after a facilitator init failure", async () => {
    const initialize = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("Failed to initialize: no supported payment kinds loaded from any facilitator.", {
          cause: new FacilitatorResponseError(
            "Facilitator supported returned invalid JSON: not-json",
          ),
        }),
      )
      .mockResolvedValueOnce(undefined);

    vi.mocked(HTTPResourceServer).mockImplementation(
      mockHTTPResourceServerConstructor({ initialize }),
    );
    mockProcessHTTPRequest.mockResolvedValue({ type: "no-payment-required" });

    const middleware = paymentMiddleware(mockRoutes, {} as unknown as x402ResourceServer);
    const firstRes = createMockResponse();
    const secondRes = createMockResponse();
    const next = vi.fn();

    await middleware(createMockRequest(), firstRes, next);
    await middleware(createMockRequest(), secondRes, next);

    expect(firstRes.status).toHaveBeenCalledWith(502);
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(mockProcessHTTPRequest).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not surface an eager initialization failure as an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const initializationError = new Error("facilitator request timed out");
      // Hand-rolled instead of vi.fn(): the spy instruments promise results to
      // record settlements, which attaches a rejection handler and would mask
      // the unhandled rejection this test exists to detect.
      let initializeCalls = 0;
      const initialize = (): Promise<void> => {
        initializeCalls += 1;
        return initializeCalls === 1
          ? Promise.reject(initializationError)
          : Promise.resolve(undefined);
      };
      vi.mocked(HTTPResourceServer).mockImplementation(
        mockHTTPResourceServerConstructor({ initialize }),
      );
      mockProcessHTTPRequest.mockResolvedValue({ type: "no-payment-required" });

      const middleware = paymentMiddleware(mockRoutes, {} as unknown as x402ResourceServer);
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);

      const firstRes = createMockResponse();
      const firstNext = vi.fn();
      await middleware(createMockRequest(), firstRes, firstNext);
      expect(firstRes.status).toHaveBeenCalledWith(500);
      expect(firstRes.json).toHaveBeenCalledWith({ error: "Internal Server Error" });
      expect(firstNext).not.toHaveBeenCalled();

      const secondNext = vi.fn();
      await middleware(createMockRequest(), createMockResponse(), secondNext);
      expect(secondNext).toHaveBeenCalledWith();
      expect(initializeCalls).toBe(2);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("does not re-initialize the facilitator on subsequent protected requests", async () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const initialize = vi.fn().mockResolvedValue(undefined);
    vi.mocked(HTTPResourceServer).mockImplementation(
      mockHTTPResourceServerConstructor({ initialize }),
    );

    const middleware = paymentMiddleware(mockRoutes, {} as unknown as x402ResourceServer);
    const next = vi.fn();

    await middleware(createMockRequest(), createMockResponse(), next);
    await middleware(createMockRequest(), createMockResponse(), next);

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(mockProcessHTTPRequest).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it("returns 502 when processHTTPRequest surfaces FacilitatorResponseError", async () => {
    mockProcessHTTPRequest.mockRejectedValue(
      new FacilitatorResponseError("Facilitator verify returned invalid JSON: not-json"),
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: "Facilitator verify returned invalid JSON: not-json",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("returns a generic 500 when processHTTPRequest throws an unexpected error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProcessHTTPRequest.mockRejectedValue(
      new Error('[x402] Scheme "exact" does not support paymentFlow "escrow"'),
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: "Internal Server Error" });
    expect(next).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("returns 502 when settlement surfaces FacilitatorResponseError", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    mockProcessSettlement.mockRejectedValue(
      new FacilitatorResponseError('Facilitator settle returned invalid data: {"success":true}'),
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.statusCode = 200;
      res.end();
    });

    await middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Facilitator settle returned invalid data: {"success":true}',
    });
  });

  it("returns 402 when settlement returns success: false", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      {
        success: false,
        errorReason: "Insufficient funds",
        headers: { "PAYMENT-RESPONSE": "settlement-failed-encoded" },
        response: {
          status: 402,
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-RESPONSE": "settlement-failed-encoded",
          },
          body: {},
        },
      },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.setHeader("Settlement-Overrides", JSON.stringify({ amount: "32%" }));
      res.statusCode = 200;
      res.end();
    });

    await middleware(req, res, next);

    expect(res.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(res.setHeader).toHaveBeenCalledWith("PAYMENT-RESPONSE", "settlement-failed-encoded");
    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({});
  });

  it("returns 402 JSON with an empty object when settlement failure has no body", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      {
        success: false,
        errorReason: "Insufficient funds",
        headers: {},
        response: {
          status: 402,
          headers: { "Content-Type": "application/json" },
        },
      },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const res = createMockResponse();
    const next = vi.fn(() => {
      res.statusCode = 200;
      res.end();
    });

    await middleware(createMockRequest(), res, next);

    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.json).toHaveBeenCalledWith({});
  });

  it("returns HTML when settlement fails with isHtml", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      {
        success: false,
        errorReason: "Insufficient funds",
        headers: {},
        response: {
          status: 402,
          headers: { "Content-Type": "text/html" },
          body: "<html>Settlement failed</html>",
          isHtml: true,
        },
      },
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const originalEnd = res.end as ReturnType<typeof vi.fn>;
    const next = vi.fn(() => {
      res.statusCode = 200;
      res.write("secret");
      res.end();
    });

    await middleware(req, res, next);

    expect(res.status).toHaveBeenCalledWith(402);
    expect(res.send).toHaveBeenCalledWith("<html>Settlement failed</html>");
    expect(originalEnd).not.toHaveBeenCalled();
  });

  it("skips facilitator init and payment processing for unprotected routes", async () => {
    mockRequiresPayment.mockReturnValue(false);
    const initialize = vi.fn().mockResolvedValue(undefined);
    vi.mocked(HTTPResourceServer).mockImplementation(
      mockHTTPResourceServerConstructor({ initialize }),
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const next = vi.fn();

    await middleware(createMockRequest(), createMockResponse(), next);

    expect(next).toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
    expect(mockProcessHTTPRequest).not.toHaveBeenCalled();
  });

  it("sets settlement overrides on the response header", () => {
    const res = createMockResponse();
    setSettlementOverrides(res, { amount: "500" });
    expect(res.setHeader).toHaveBeenCalledWith(
      "Settlement-Overrides",
      JSON.stringify({ amount: "500" }),
    );
  });

  it("paymentMiddlewareFromHTTPServer registers a custom paywall and handles requests", async () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const paywall: PaywallProvider = { generateHtml: vi.fn() };
    const httpServer = new HTTPResourceServer(
      {} as unknown as x402ResourceServer,
      mockRoutes,
    ) as unknown as x402HTTPResourceServer;

    const middleware = paymentMiddlewareFromHTTPServer(httpServer, undefined, paywall, false);
    const next = vi.fn();
    await middleware(createMockRequest(), createMockResponse(), next);

    expect(mockRegisterPaywallProvider).toHaveBeenCalledWith(paywall);
    expect(next).toHaveBeenCalled();
  });

  it("passes paywallConfig to processHTTPRequest", async () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const paywallConfig = { appName: "test-app" };

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      paywallConfig,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(expect.anything(), paywallConfig);
  });

  it("registers custom paywall provider", () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const paywall: PaywallProvider = { generateHtml: vi.fn() };

    paymentMiddleware(mockRoutes, {} as unknown as x402ResourceServer, undefined, paywall, false);

    expect(mockRegisterPaywallProvider).toHaveBeenCalledWith(paywall);
  });
});

describe("paymentMiddlewareFromConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessHTTPRequest = vi.fn();
    mockProcessSettlement = vi.fn();
    mockRegisterPaywallProvider = vi.fn();
    mockRequiresPayment = vi.fn().mockReturnValue(true);

    vi.mocked(HTTPResourceServer).mockImplementation(mockHTTPResourceServerConstructor());

    vi.mocked(x402ResourceServer).mockImplementation(function () {
      return {
        initialize: vi.fn().mockResolvedValue(undefined),
        registerExtension: vi.fn(),
        register: vi.fn(),
      } as unknown as x402ResourceServer;
    });
  });

  it("creates x402ResourceServer with facilitator clients", () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const facilitator = { verify: vi.fn(), settle: vi.fn() } as unknown as FacilitatorClient;

    paymentMiddlewareFromConfig(mockRoutes, facilitator);

    expect(x402ResourceServer).toHaveBeenCalledWith(facilitator);
  });

  it("registers scheme servers for each network", () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const schemeServer = { verify: vi.fn(), settle: vi.fn() } as unknown as SchemeNetworkServer;
    const schemes: SchemeRegistration[] = [
      { network: "eip155:84532", server: schemeServer },
      { network: "eip155:8453", server: schemeServer },
    ];

    paymentMiddlewareFromConfig(mockRoutes, undefined, schemes);

    const serverInstance = vi.mocked(x402ResourceServer).mock.results[0].value;
    expect(serverInstance.register).toHaveBeenCalledTimes(2);
    expect(serverInstance.register).toHaveBeenCalledWith("eip155:84532", schemeServer);
    expect(serverInstance.register).toHaveBeenCalledWith("eip155:8453", schemeServer);
  });

  it("returns a working middleware function", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddlewareFromConfig(mockRoutes);
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(next).toHaveBeenCalled();
  });
});

describe("ExpressAdapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessHTTPRequest = vi.fn();
    mockProcessSettlement = vi.fn();
    mockRegisterPaywallProvider = vi.fn();
    mockRequiresPayment = vi.fn().mockReturnValue(true);

    vi.mocked(HTTPResourceServer).mockImplementation(mockHTTPResourceServerConstructor());
  });

  it("extracts path and method from request", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest({ path: "/api/weather", method: "POST" });
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/weather",
        method: "POST",
      }),
      undefined,
    );
  });

  it("extracts x-payment header", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest({ headers: { "x-payment": "payment-data" } });
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: "payment-data",
      }),
      undefined,
    );
  });

  it("extracts payment-signature header (v2)", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest({ headers: { "payment-signature": "sig-data" } });
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: "sig-data",
      }),
      undefined,
    );
  });

  it("prefers payment-signature over x-payment", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest({
      headers: { "payment-signature": "sig-data", "x-payment": "x-payment-data" },
    });
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: "sig-data",
      }),
      undefined,
    );
  });

  it("returns undefined paymentHeader when no payment headers present", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const req = createMockRequest();
    const res = createMockResponse();
    const next = vi.fn();

    await middleware(req, res, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: undefined,
      }),
      undefined,
    );
  });
});

/**
 * Real Express app probes: whether the middleware's `handler_threw` catch or its
 * `statusCode >= 400` branch runs is decided by Express's error routing.
 */
describe("before-handler receipt survives a failing handler", () => {
  const RECEIPT_HEADER = "payment-response";
  const BEFORE_HANDLER_RECEIPT = "before-handler-receipt";
  const AFTER_HANDLER_RECEIPT = "after-handler-receipt";

  const upfrontSettlement: CompletedSettlement = {
    phase: "before-handler",
    flow: "upfront",
    result: { success: true, transaction: "0xdeposit", network: "eip155:84532" },
    requirements: mockPaymentRequirements,
  };

  let beforeHandlerSettlement: CompletedSettlement | undefined;
  let cancel: ReturnType<typeof vi.fn>;
  let server: Server;
  let port: number;

  /**
   * Issues a real HTTP GET against the test server.
   *
   * @param path - Request path.
   * @returns Client-visible status and headers.
   */
  async function probe(
    path: string,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
    return new Promise((resolve, reject) => {
      const request = http.get({ host: "127.0.0.1", port, path }, response => {
        response.resume();
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers }),
        );
      });
      request.on("error", reject);
    });
  }

  beforeEach(async () => {
    beforeHandlerSettlement = upfrontSettlement;
    cancel = vi.fn().mockResolvedValue(undefined);
    mockProcessSettlement = vi.fn().mockResolvedValue({
      success: true,
      headers: { "PAYMENT-RESPONSE": AFTER_HANDLER_RECEIPT },
    });
    mockCreateCompletedSettlementHeaders = vi.fn(
      (_settlement: CompletedSettlement, existingCacheControl?: string | null) => ({
        "PAYMENT-RESPONSE": BEFORE_HANDLER_RECEIPT,
        "Cache-Control": existingCacheControl ? `${existingCacheControl}, private` : "private",
      }),
    );
    mockCreateFailurePathSettlementHeaders = vi.fn((cancelSettlement, settlement) => {
      if (cancelSettlement) {
        return {
          "PAYMENT-RESPONSE": cancelSettlement.success
            ? "cancel-receipt"
            : "cancel-failure-receipt",
          "Cache-Control": "private",
        };
      }
      if (settlement) {
        return mockCreateCompletedSettlementHeaders(settlement, null);
      }
      return undefined;
    });
    mockProcessHTTPRequest = vi.fn(async () => ({
      type: "payment-verified" as const,
      cancellationDispatcher: { cancel },
      beforeHandlerSettlement,
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    }));
    mockRegisterPaywallProvider = vi.fn();
    mockRequiresPayment = vi.fn().mockReturnValue(true);

    vi.mocked(HTTPResourceServer).mockImplementation(mockHTTPResourceServerConstructor());

    const app = express();
    app.use(
      paymentMiddleware(
        mockRoutes,
        {} as unknown as x402ResourceServer,
        undefined,
        undefined,
        false,
      ),
    );
    app.get("/api/throw-sync", () => {
      throw new Error("handler exploded");
    });
    app.get("/api/throw-async", async (_req, _res, next) => {
      await Promise.resolve();
      next(new Error("handler exploded asynchronously"));
    });
    app.get("/api/status-503", (_req, res) => {
      res.status(503).json({ error: "upstream unavailable" });
    });
    app.get("/api/ok", (_req, res) => {
      res.status(200).json({ data: "protected" });
    });
    app.get("/api/encoded", (_req, res) => {
      res.write("e9", "hex");
      res.end("w6k=", "base64");
    });
    app.get("/api/gzip", (_req, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip" });
      res.end(gzipSync("payload"));
    });
    app.get("/api/no-content", (_req, res) => {
      res.statusCode = 204;
      res.end("suppressed body");
    });
    app.head("/api/head", (_req, res) => {
      res.end("suppressed body");
    });

    server = app.listen(0);
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it("echoes the receipt when the handler throws synchronously", async () => {
    const result = await probe("/api/throw-sync");

    expect(result.status).toBe(500);
    expect(result.headers[RECEIPT_HEADER]).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 500 });
  });

  it("echoes the receipt when the handler fails asynchronously", async () => {
    const result = await probe("/api/throw-async");

    expect(result.status).toBe(500);
    expect(result.headers[RECEIPT_HEADER]).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 500 });
  });

  it("echoes the receipt when the handler returns a 5xx", async () => {
    const result = await probe("/api/status-503");

    expect(result.status).toBe(503);
    expect(result.headers[RECEIPT_HEADER]).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 503 });
  });

  it("settles after the handler when it succeeds", async () => {
    const result = await probe("/api/ok");

    expect(result.status).toBe(200);
    expect(result.headers[RECEIPT_HEADER]).toBe(AFTER_HANDLER_RECEIPT);
    expect(mockProcessSettlement).toHaveBeenCalledTimes(1);
  });

  it.each([
    { path: "/api/encoded", method: "GET", bytes: Buffer.from([0xe9, 0xc3, 0xa9]) },
    { path: "/api/gzip", method: "GET", bytes: gzipSync("payload") },
    { path: "/api/no-content", method: "GET", bytes: Buffer.alloc(0) },
    { path: "/api/head", method: "HEAD", bytes: Buffer.alloc(0) },
  ])("captures actual wire entity bytes for $path", async ({ path, method, bytes }) => {
    const received = await new Promise<Buffer>((resolve, reject) => {
      const request = http.request({ host: "127.0.0.1", port, path, method }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(Buffer.from(chunk)));
        response.on("end", () => resolve(Buffer.concat(chunks)));
        response.on("error", reject);
      });
      request.on("error", reject);
      request.end();
    });
    const transport = mockProcessSettlement.mock.calls[0][3];
    expect(received).toEqual(bytes);
    if (path === "/api/no-content" || path === "/api/head") {
      expect(transport.responseBody).toBeUndefined();
    } else {
      expect(transport.responseBody).toEqual(received);
    }
    if (path === "/api/gzip") expect(transport.responseHeaders["content-encoding"]).toBe("gzip");
  });

  it("adds no receipt for a flow that has not settled before the handler", async () => {
    beforeHandlerSettlement = undefined;

    const result = await probe("/api/throw-sync");

    expect(result.status).toBe(500);
    expect(result.headers[RECEIPT_HEADER]).toBeUndefined();
    expect(mockCreateCompletedSettlementHeaders).not.toHaveBeenCalled();
  });
});
