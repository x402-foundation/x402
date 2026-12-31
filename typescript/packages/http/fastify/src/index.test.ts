import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type {
  CompletedSettlement,
  HTTPProcessResult,
  x402HTTPResourceServer,
  PaywallProvider,
  FacilitatorClient,
} from "@x402/core/server";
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
let mockCreateCompletedSettlementHeaders: ReturnType<
  typeof vi.fn<
    (
      settlement: CompletedSettlement,
      existingCacheControl?: string | null,
    ) => Record<string, string>
  >
>;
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
       * Mock error class matching @x402/core/server FacilitatorResponseError.
       *
       * @param message - Error message passed to the superclass.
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

// --- Hook Capture ---
type HookHandler = (...args: unknown[]) => Promise<unknown>;

/**
 * Captured hooks from a mock Fastify instance.
 */
interface CapturedHooks {
  onRequest: HookHandler[];
  onSend: HookHandler[];
  onError: HookHandler[];
}

/**
 * Creates a mock Fastify instance that captures registered hooks.
 *
 * @returns Object containing the mock app and captured hooks.
 */
function createMockApp(): { app: FastifyInstance; hooks: CapturedHooks } {
  // onRequest[0] guards the request target; onRequest[1] checks payment by default.
  const hooks: CapturedHooks = { onRequest: [], onSend: [], onError: [] };

  const app = {
    addHook: vi.fn((name: string, handler: HookHandler) => {
      if (name === "onRequest") hooks.onRequest.push(handler);
      if (name === "onSend") hooks.onSend.push(handler);
      if (name === "onError") hooks.onError.push(handler);
    }),
    decorateRequest: vi.fn(),
  } as unknown as FastifyInstance;

  return { app, hooks };
}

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
 * Creates a mock Fastify request for testing.
 *
 * @param options - Configuration options for the mock request.
 * @param options.url - The request URL path.
 * @param options.method - The HTTP method.
 * @param options.headers - Request headers.
 * @returns A mock Fastify request.
 */
function createMockRequest(
  options: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
  } = {},
): FastifyRequest {
  return {
    url: options.url || "/api/test",
    method: options.method || "GET",
    headers: options.headers || {},
    query: {},
    body: undefined,
    protocol: "https",
    hostname: "example.com",
  } as unknown as FastifyRequest;
}

/**
 * Creates a mock Fastify reply for testing.
 *
 * @returns A mock Fastify reply with tracking properties.
 */
function createMockReply(): FastifyReply & {
  _status: number;
  _headers: Record<string, string>;
  _body: unknown;
  _type: string | undefined;
} {
  const reply = {
    _status: 200,
    _headers: {} as Record<string, string>,
    _body: undefined as unknown,
    _type: undefined as string | undefined,
    statusCode: 200,
    raw: {
      write: vi.fn(),
      end: vi.fn(),
      writeHead: vi.fn(),
      flushHeaders: vi.fn(),
    },
    getHeaders: vi.fn(function (this: typeof reply) {
      return this._headers;
    }),
    getHeader: vi.fn(function (this: typeof reply, key: string) {
      return this._headers[key];
    }),
    removeHeader: vi.fn(function (this: typeof reply, key: string) {
      delete this._headers[key];
      return this;
    }),
    header: vi.fn(function (this: typeof reply, key: string, value: string) {
      this._headers[key] = value;
      return this;
    }),
    status: vi.fn(function (this: typeof reply, code: number) {
      this._status = code;
      this.statusCode = code;
      return this;
    }),
    type: vi.fn(function (this: typeof reply, contentType: string) {
      this._type = contentType;
      return this;
    }),
    send: vi.fn(function (this: typeof reply, body: unknown) {
      this._body = body;
      return this;
    }),
  };

  return reply as unknown as FastifyReply & {
    _status: number;
    _headers: Record<string, string>;
    _body: unknown;
    _type: string | undefined;
  };
}

// --- Tests ---
describe("paymentMiddleware", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessHTTPRequest = vi.fn();
    mockProcessSettlement = vi.fn();
    mockCreateCompletedSettlementHeaders = vi.fn(
      (_settlement: CompletedSettlement, existingCacheControl?: string | null) => ({
        "PAYMENT-RESPONSE": "before-handler-receipt",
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
    mockRegisterPaywallProvider = vi.fn();
    mockRequiresPayment = vi.fn().mockReturnValue(true);

    vi.mocked(HTTPResourceServer).mockImplementation(mockHTTPResourceServerConstructor());
  });

  it("registers onRequest and onSend hooks by default", () => {
    const { app } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    expect(app.addHook).toHaveBeenCalledWith("onRequest", expect.any(Function));
    expect(app.addHook).toHaveBeenCalledWith("onSend", expect.any(Function));
  });

  it("proceeds when no-payment-required", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalled();
    expect(reply.send).not.toHaveBeenCalled();
  });

  it("does not surface an eager initialization failure as an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      // Hand-rolled instead of vi.fn(): the spy instruments promise results to
      // record settlements, which attaches a rejection handler and would mask
      // the unhandled rejection this test exists to detect.
      let initializeCalls = 0;
      const initialize = (): Promise<void> => {
        initializeCalls += 1;
        return initializeCalls === 1
          ? Promise.reject(new Error("facilitator request timed out"))
          : Promise.resolve(undefined);
      };
      vi.mocked(HTTPResourceServer).mockImplementation(
        mockHTTPResourceServerConstructor({ initialize }),
      );
      mockProcessHTTPRequest.mockResolvedValue({ type: "no-payment-required" });

      const { app, hooks } = createMockApp();
      paymentMiddleware(app, mockRoutes, {} as unknown as x402ResourceServer);
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);

      const firstReply = createMockReply();
      await hooks.onRequest[1](createMockRequest(), firstReply);
      expect(firstReply.status).toHaveBeenCalledWith(500);
      expect(firstReply.send).toHaveBeenCalledWith({ error: "Internal Server Error" });
      expect(mockProcessHTTPRequest).not.toHaveBeenCalled();

      await hooks.onRequest[1](createMockRequest(), createMockReply());
      expect(initializeCalls).toBe(2);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("skips payment check for non-protected routes", async () => {
    mockRequiresPayment.mockReturnValue(false);

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest({ url: "/health" });
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).not.toHaveBeenCalled();
    expect(reply.send).not.toHaveBeenCalled();
  });

  it("returns 402 HTML for payment-error with isHtml", async () => {
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        body: "<html>Paywall</html>",
        headers: { "PAYMENT-REQUIRED": "encoded-data" },
        isHtml: true,
      },
    });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(reply.status).toHaveBeenCalledWith(402);
    expect(reply.type).toHaveBeenCalledWith("text/html");
    expect(reply.send).toHaveBeenCalledWith("<html>Paywall</html>");
    expect(reply.header).toHaveBeenCalledWith("PAYMENT-REQUIRED", "encoded-data");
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

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(reply.status).toHaveBeenCalledWith(402);
    expect(reply.send).toHaveBeenCalledWith({ error: "Payment required" });
  });

  it("stashes payment context on request for payment-verified", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(reply.send).not.toHaveBeenCalled();
    expect(request.x402Context).toBeDefined();
    expect(request.x402RawGuard).toBeDefined();
  });

  it("exposes the verified payment to the route handler", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      payer: "0xpayer",
    });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    await hooks.onRequest[0](request, createMockReply());

    expect(getVerifiedPayment(request)).toEqual({
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      payer: "0xpayer",
    });
  });

  it("settles payment and adds headers in onSend for verified payments", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();

    // Step 1: onRequest stashes payment context
    await hooks.onRequest[1](request, reply);

    // Step 2: onSend settles payment
    const payload = JSON.stringify({ data: "premium content" });
    const result = await hooks.onSend[0](request, reply, payload);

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
    expect(reply.header).toHaveBeenCalledWith("PAYMENT-RESPONSE", "settled");
    expect(result).toBe(payload);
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

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    reply._headers["Settlement-Overrides"] = JSON.stringify({ amount: "32%" });

    await hooks.onRequest[1](request, reply);
    await hooks.onSend[0](request, reply, JSON.stringify({ data: "premium content" }));

    expect(reply.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(reply._headers["Settlement-Overrides"]).toBeUndefined();
  });

  it("passes Buffer payload bytes to settlement without JSON stringifying them", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    const payload = Buffer.from([0, 1, 2, 255]);

    await hooks.onRequest[1](request, reply);
    const result = await hooks.onSend[0](request, reply, payload);

    expect(result).toBe(payload);
    expect(mockProcessSettlement).toHaveBeenCalledTimes(1);
    expect(
      (mockProcessSettlement.mock.calls[0]?.[3] as { responseBody?: Buffer }).responseBody,
    ).toEqual(payload);
  });

  it("skips settlement for non-payment requests in onSend", async () => {
    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    const payload = JSON.stringify({ data: "free content" });

    const result = await hooks.onSend[0](request, reply, payload);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(result).toBe(payload);
  });

  it("skips settlement when handler returns >= 400", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: {} },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();

    await hooks.onRequest[1](request, reply);

    reply.statusCode = 500;
    reply._headers["Settlement-Overrides"] = JSON.stringify({ amount: "32%" });
    const payload = JSON.stringify({ error: "Server error" });
    const result = await hooks.onSend[0](request, reply, payload);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      undefined,
      mockPaymentPayload,
      null,
    );
    expect(reply.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(reply._headers["Settlement-Overrides"]).toBeUndefined();
    expect(request.x402Context?.cancellationDispatcher.cancel).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "handler_failed",
        responseStatus: 500,
      }),
    );
    expect(result).toBe(payload);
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
      { success: true, headers: {} },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();

    await hooks.onRequest[1](request, reply);

    reply.statusCode = 500;
    const payload = JSON.stringify({ error: "Server error" });
    const result = await hooks.onSend[0](request, reply, payload);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      beforeHandlerSettlement,
      mockPaymentPayload,
      null,
    );
    expect(reply.header).toHaveBeenCalledWith("PAYMENT-RESPONSE", "before-handler-receipt");
    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "private");
    expect(result).toBe(payload);
  });

  it("returns 402 when settlement fails", async () => {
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
          headers: {
            "PAYMENT-RESPONSE": "failed",
            "Content-Type": "application/json",
          },
          body: { error: "Settlement failed" },
        },
      },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();

    await hooks.onRequest[1](request, reply);

    reply.type("application/octet-stream");
    reply._headers["Settlement-Overrides"] = JSON.stringify({ amount: "32%" });
    const payload = JSON.stringify({ data: "premium content" });
    const result = await hooks.onSend[0](request, reply, payload);

    expect(reply.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(reply._headers["Settlement-Overrides"]).toBeUndefined();
    expect(reply.status).toHaveBeenCalledWith(402);
    expect(reply.header).toHaveBeenCalledWith("PAYMENT-RESPONSE", "failed");
    expect(reply.type).toHaveBeenCalledWith("application/json");
    expect(result).toBe(JSON.stringify({ error: "Settlement failed" }));
  });

  it("returns 402 when settlement throws error", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    mockProcessSettlement.mockRejectedValue(new Error("Settlement rejected"));

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();

    await hooks.onRequest[1](request, reply);

    reply._headers["Settlement-Overrides"] = JSON.stringify({ amount: "32%" });
    const payload = JSON.stringify({ data: "premium content" });
    const result = await hooks.onSend[0](request, reply, payload);

    expect(reply.removeHeader).toHaveBeenCalledWith("Settlement-Overrides");
    expect(reply.status).toHaveBeenCalledWith(402);
    expect(reply.type).toHaveBeenCalledWith("application/json");
    expect(result).toBe(JSON.stringify({}));
  });

  it("passes paywallConfig to processHTTPRequest", async () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const paywallConfig = { appName: "test-app" };

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      paywallConfig,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(expect.anything(), paywallConfig);
  });

  it("registers custom paywall provider", () => {
    const { app } = createMockApp();
    const paywall: PaywallProvider = { generateHtml: vi.fn() };

    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      paywall,
      false,
    );

    expect(mockRegisterPaywallProvider).toHaveBeenCalledWith(paywall);
  });

  it("returns 502 when processHTTPRequest surfaces FacilitatorResponseError", async () => {
    mockProcessHTTPRequest.mockRejectedValue(
      new FacilitatorResponseError("Facilitator verify returned invalid JSON: not-json"),
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const reply = createMockReply();
    await hooks.onRequest[1](createMockRequest(), reply);

    expect(reply.status).toHaveBeenCalledWith(502);
    expect(reply.send).toHaveBeenCalledWith({
      error: "Facilitator verify returned invalid JSON: not-json",
    });
  });

  it("returns a generic 500 when processHTTPRequest throws an unexpected error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mockProcessHTTPRequest.mockRejectedValue(new Error("unexpected"));

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const reply = createMockReply();
    await hooks.onRequest[1](createMockRequest(), reply);

    expect(reply.status).toHaveBeenCalledWith(500);
    expect(reply.send).toHaveBeenCalledWith({ error: "Internal Server Error" });
    consoleError.mockRestore();
  });

  it("returns 502 when facilitator init fails during a protected request", async () => {
    const initialize = vi.fn().mockRejectedValue(
      new Error("Failed to initialize", {
        cause: new FacilitatorResponseError(
          "Facilitator supported returned invalid JSON: not-json",
        ),
      }),
    );
    vi.mocked(HTTPResourceServer).mockImplementation(
      mockHTTPResourceServerConstructor({ initialize }),
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(app, mockRoutes, {} as unknown as x402ResourceServer);
    const reply = createMockReply();
    await hooks.onRequest[1](createMockRequest(), reply);

    expect(reply.status).toHaveBeenCalledWith(502);
    expect(reply.send).toHaveBeenCalledWith({
      error: "Facilitator supported returned invalid JSON: not-json",
    });
    expect(mockProcessHTTPRequest).not.toHaveBeenCalled();
  });

  it("returns HTML when settlement fails with isHtml and no content-type header", async () => {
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
          headers: {},
          body: "<html>Settlement failed</html>",
          isHtml: true,
        },
      },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);
    const result = await hooks.onSend[0](request, reply, JSON.stringify({ data: "secret" }));

    expect(reply.status).toHaveBeenCalledWith(402);
    expect(reply.type).toHaveBeenCalledWith("text/html");
    expect(result).toBe("<html>Settlement failed</html>");
  });

  it.each([
    { contentType: "text/plain", expected: "Settlement failed.\nPlease retry." },
    { contentType: "application/x-ndjson", expected: "Settlement failed.\nPlease retry." },
    { contentType: "application/json", expected: '"Settlement failed.\\nPlease retry."' },
    {
      contentType: "Application/JSON; charset=utf-8",
      expected: '"Settlement failed.\\nPlease retry."',
    },
    { contentType: "application/problem+json", expected: '"Settlement failed.\\nPlease retry."' },
  ])(
    "JSON-encodes a string settlement failure body only for JSON content types ($contentType)",
    async ({ contentType, expected }) => {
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
            headers: { "Content-Type": contentType },
            body: "Settlement failed.\nPlease retry.",
          },
        },
      );

      const { app, hooks } = createMockApp();
      paymentMiddleware(
        app,
        mockRoutes,
        {} as unknown as x402ResourceServer,
        undefined,
        undefined,
        false,
      );

      const request = createMockRequest();
      const reply = createMockReply();
      await hooks.onRequest[0](request, reply);
      const result = await hooks.onSend[0](request, reply, JSON.stringify({ data: "secret" }));

      expect(reply.status).toHaveBeenCalledWith(402);
      expect(reply.type).toHaveBeenCalledWith(contentType);
      expect(result).toBe(expected);
    },
  );

  it("returns 502 when settlement surfaces FacilitatorResponseError", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    mockProcessSettlement.mockRejectedValue(
      new FacilitatorResponseError('Facilitator settle returned invalid data: {"success":true}'),
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);
    const result = await hooks.onSend[0](request, reply, JSON.stringify({ data: "secret" }));

    expect(reply.status).toHaveBeenCalledWith(502);
    expect(reply.type).toHaveBeenCalledWith("application/json");
    expect(result).toBe(
      JSON.stringify({ error: 'Facilitator settle returned invalid data: {"success":true}' }),
    );
  });

  it("passes Uint8Array and ArrayBuffer payloads to settlement as buffers", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);
    const bytes = new Uint8Array([1, 2, 3]);
    await hooks.onSend[0](request, reply, bytes);
    expect(
      (mockProcessSettlement.mock.calls[0]?.[3] as { responseBody?: Buffer }).responseBody,
    ).toEqual(Buffer.from([1, 2, 3]));

    const request2 = createMockRequest();
    const reply2 = createMockReply();
    await hooks.onRequest[1](request2, reply2);
    const arrayBuffer = new Uint8Array([4, 5]).buffer;
    await hooks.onSend[0](request2, reply2, arrayBuffer);
    expect(
      (mockProcessSettlement.mock.calls[1]?.[3] as { responseBody?: Buffer }).responseBody,
    ).toEqual(Buffer.from([4, 5]));
  });

  it("omits streamed payloads from the settlement body buffer", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);
    const stream = { pipe: vi.fn() };
    await hooks.onSend[0](request, reply, stream);

    expect(
      (mockProcessSettlement.mock.calls[0]?.[3] as { responseBody?: Buffer }).responseBody,
    ).toBeUndefined();
  });

  it("JSON-stringifies object payloads for settlement", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    reply._headers["Cache-Control"] = "max-age=60";
    await hooks.onRequest[1](request, reply);
    const payload = { data: "premium" };
    await hooks.onSend[0](request, reply, payload);

    expect(
      (mockProcessSettlement.mock.calls[0]?.[3] as { responseBody?: Buffer }).responseBody,
    ).toEqual(Buffer.from(JSON.stringify(payload)));
    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "max-age=60, private");
  });

  it("reconstructs the body from raw write/end/flushHeaders calls before settlement", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(request.x402RawGuard).toBeDefined();
    reply.raw.writeHead(200, { "X-From-Raw": "yes" });
    reply.raw.write("hello ");
    reply.raw.flushHeaders();
    reply.raw.end("world");

    const result = await hooks.onSend[0](request, reply, JSON.stringify({ ignored: true }));

    expect(reply.status).toHaveBeenCalledWith(200);
    expect(reply.header).toHaveBeenCalledWith("X-From-Raw", "yes");
    expect(
      (mockProcessSettlement.mock.calls[0]?.[3] as { responseBody?: Buffer }).responseBody,
    ).toEqual(Buffer.from("hello world"));
    expect(result).toEqual(Buffer.from("hello world"));
  });

  it("reconstructs writeHead when the reason phrase is passed as the second argument", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);
    reply.raw.writeHead(201, "Created", { "X-From-Raw": "yes" });
    reply.raw.end();

    await hooks.onSend[0](request, reply, "");

    expect(reply.status).toHaveBeenCalledWith(201);
    expect(reply.header).toHaveBeenCalledWith("X-From-Raw", "yes");
  });

  it("lets Fastify's own raw writes through after the guard is deactivated", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    const originalWrite = reply.raw.write as ReturnType<typeof vi.fn>;
    const originalEnd = reply.raw.end as ReturnType<typeof vi.fn>;
    const originalWriteHead = reply.raw.writeHead as ReturnType<typeof vi.fn>;
    const originalFlushHeaders = reply.raw.flushHeaders as ReturnType<typeof vi.fn>;

    await hooks.onRequest[1](request, reply);
    const wrappedWrite = reply.raw.write;
    const wrappedEnd = reply.raw.end;
    const wrappedWriteHead = reply.raw.writeHead;
    const wrappedFlushHeaders = reply.raw.flushHeaders;

    await hooks.onSend[0](request, reply, "ok");
    request.x402RawGuard?.deactivate();

    Reflect.apply(wrappedWrite, reply.raw, ["after"]);
    Reflect.apply(wrappedEnd, reply.raw, []);
    wrappedWriteHead.call(reply.raw, 200);
    wrappedFlushHeaders.call(reply.raw);

    expect(originalWrite).toHaveBeenCalledWith("after");
    expect(originalEnd).toHaveBeenCalled();
    expect(originalWriteHead).toHaveBeenCalledWith(200);
    expect(originalFlushHeaders).toHaveBeenCalled();
  });

  it("cancels settlement from the onError hook when a handler throws", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);
    const handlerError = new Error("handler exploded");
    await hooks.onError[0](request, reply, handlerError);

    expect(request.x402Context?.cancellationDispatcher.cancel).toHaveBeenCalledWith({
      reason: "handler_threw",
      error: handlerError,
    });
  });

  it("ignores onError when the request has no payment context", async () => {
    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    await hooks.onError[0](createMockRequest(), createMockReply(), new Error("unrelated"));
    expect(mockProcessSettlement).not.toHaveBeenCalled();
  });

  it("sets settlement overrides on the Fastify reply", () => {
    const reply = createMockReply();
    setSettlementOverrides(reply, { amount: "500" });
    expect(reply.header).toHaveBeenCalledWith(
      "Settlement-Overrides",
      JSON.stringify({ amount: "500" }),
    );
  });

  it("paymentMiddlewareFromHTTPServer registers a custom paywall and hooks", () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const { app } = createMockApp();
    const paywall: PaywallProvider = { generateHtml: vi.fn() };
    const httpServer = new HTTPResourceServer(
      {} as unknown as x402ResourceServer,
      mockRoutes,
    ) as unknown as x402HTTPResourceServer;

    paymentMiddlewareFromHTTPServer(app, httpServer, undefined, paywall, false);

    expect(mockRegisterPaywallProvider).toHaveBeenCalledWith(paywall);
    expect(app.addHook).toHaveBeenCalledWith("onRequest", expect.any(Function));
    expect(app.addHook).toHaveBeenCalledWith("onSend", expect.any(Function));
    expect(app.addHook).toHaveBeenCalledWith("onError", expect.any(Function));
  });

  it("does not re-initialize the facilitator on subsequent protected requests", async () => {
    setupMockHttpServer({ type: "no-payment-required" });
    const initialize = vi.fn().mockResolvedValue(undefined);
    vi.mocked(HTTPResourceServer).mockImplementation(
      mockHTTPResourceServerConstructor({ initialize }),
    );

    const { app, hooks } = createMockApp();
    paymentMiddleware(app, mockRoutes, {} as unknown as x402ResourceServer);

    await hooks.onRequest[1](createMockRequest(), createMockReply());
    await hooks.onRequest[1](createMockRequest(), createMockReply());

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(mockProcessHTTPRequest).toHaveBeenCalledTimes(2);
  });

  it("loads and validates the bazaar extension when routes need it", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    setupMockHttpServer({ type: "no-payment-required" });
    const resourceServer = {
      hasExtension: vi.fn().mockReturnValue(false),
      registerExtension: vi.fn(),
    };
    const httpServer = buildMockHTTPResourceServer(resourceServer, mockRoutes);
    const { app, hooks } = createMockApp();

    paymentMiddlewareFromHTTPServer(app, httpServer, undefined, undefined, false);
    await hooks.onRequest[1](createMockRequest(), createMockReply());

    expect(mockProcessHTTPRequest).toHaveBeenCalled();
    expect(resourceServer.hasExtension).toHaveBeenCalledWith("bazaar");
    expect(resourceServer.registerExtension).toHaveBeenCalled();
  });

  it("skips bazaar registration when the extension is already present", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    setupMockHttpServer({ type: "no-payment-required" });
    const resourceServer = {
      hasExtension: vi.fn().mockReturnValue(true),
      registerExtension: vi.fn(),
    };
    const httpServer = buildMockHTTPResourceServer(resourceServer, mockRoutes);
    const { app, hooks } = createMockApp();

    paymentMiddlewareFromHTTPServer(app, httpServer, undefined, undefined, false);
    await hooks.onRequest[1](createMockRequest(), createMockReply());

    expect(mockProcessHTTPRequest).toHaveBeenCalled();
    expect(resourceServer.registerExtension).not.toHaveBeenCalled();
  });
  it.each(["resource server", "HTTP server"])(
    "opts into preValidation with a pre-configured %s",
    serverType => {
      const { app, hooks } = createMockApp();
      if (serverType === "resource server") {
        paymentMiddleware(app, mockRoutes, {} as x402ResourceServer, undefined, undefined, false, {
          paymentHook: "preValidation",
        });
      } else {
        const httpServer = new HTTPResourceServer({} as x402ResourceServer, mockRoutes);
        paymentMiddlewareFromHTTPServer(app, httpServer, undefined, undefined, false, {
          paymentHook: "preValidation",
        });
      }

      // Only the request-target guard stays in onRequest when payment moves later.
      expect(hooks.onRequest).toHaveLength(1);
      expect(app.addHook).toHaveBeenCalledWith("preValidation", expect.any(Function));
    },
  );

  it("sends an empty JSON body when payment-error has no body", async () => {
    setupMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        headers: {},
        isHtml: false,
      },
    });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const reply = createMockReply();
    await hooks.onRequest[1](createMockRequest(), reply);

    expect(reply.status).toHaveBeenCalledWith(402);
    expect(reply.send).toHaveBeenCalledWith({});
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
    const { app } = createMockApp();
    const facilitator = { verify: vi.fn(), settle: vi.fn() } as unknown as FacilitatorClient;

    paymentMiddlewareFromConfig(app, mockRoutes, facilitator);

    expect(x402ResourceServer).toHaveBeenCalledWith(facilitator);
  });

  it("registers scheme servers for each network", () => {
    const { app } = createMockApp();
    const schemeServer = { verify: vi.fn(), settle: vi.fn() } as unknown as SchemeNetworkServer;
    const schemes: SchemeRegistration[] = [
      { network: "eip155:84532", server: schemeServer },
      { network: "eip155:8453", server: schemeServer },
    ];

    paymentMiddlewareFromConfig(app, mockRoutes, undefined, schemes);

    const serverInstance = vi.mocked(x402ResourceServer).mock.results[0].value;
    expect(serverInstance.register).toHaveBeenCalledTimes(2);
    expect(serverInstance.register).toHaveBeenCalledWith("eip155:84532", schemeServer);
    expect(serverInstance.register).toHaveBeenCalledWith("eip155:8453", schemeServer);
  });

  it("forwards the opt-in payment hook from configuration", () => {
    const { app, hooks } = createMockApp();
    paymentMiddlewareFromConfig(
      app,
      mockRoutes,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      {
        paymentHook: "preValidation",
      },
    );

    expect(hooks.onRequest).toHaveLength(1);
    expect(app.addHook).toHaveBeenCalledWith("preValidation", expect.any(Function));
  });

  it("registers hooks on the Fastify instance", () => {
    const { app } = createMockApp();
    paymentMiddlewareFromConfig(app, mockRoutes);

    expect(app.addHook).toHaveBeenCalledWith("onRequest", expect.any(Function));
    expect(app.addHook).toHaveBeenCalledWith("onSend", expect.any(Function));
  });
});

describe("FastifyAdapter integration", () => {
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

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest({ url: "/api/weather", method: "POST" });
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/weather",
        method: "POST",
      }),
      undefined,
    );
  });

  it("strips query string from path", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest({ url: "/api/weather?city=NYC" });
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/api/weather",
      }),
      undefined,
    );
  });

  it("extracts payment-signature header", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest({ headers: { "payment-signature": "sig-data" } });
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: "sig-data",
      }),
      undefined,
    );
  });

  it("extracts x-payment header", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest({ headers: { "x-payment": "payment-data" } });
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: "payment-data",
      }),
      undefined,
    );
  });

  it("prefers payment-signature over x-payment", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest({
      headers: { "payment-signature": "sig-data", "x-payment": "x-payment-data" },
    });
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: "sig-data",
      }),
      undefined,
    );
  });

  it("returns undefined paymentHeader when no payment headers present", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const { app, hooks } = createMockApp();
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    const request = createMockRequest();
    const reply = createMockReply();
    await hooks.onRequest[1](request, reply);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: undefined,
      }),
      undefined,
    );
  });
});

/**
 * Real Fastify inject probes: the receipt depends on onSend running after onError
 * for a thrown handler, which only the real lifecycle can show.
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
  let app: FastifyInstance;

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

    app = Fastify({ logger: false });
    paymentMiddleware(
      app,
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    app.get("/api/throw", async () => {
      throw new Error("handler exploded");
    });
    app.get("/api/status-503", async (_request, reply) => {
      reply.status(503);
      return { error: "upstream unavailable" };
    });
    app.get("/api/ok", async () => ({ data: "protected" }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it("echoes the receipt when the handler throws", async () => {
    const response = await app.inject({ method: "GET", url: "/api/throw" });

    expect(response.statusCode).toBe(500);
    expect(response.headers[RECEIPT_HEADER]).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenNthCalledWith(1, {
      reason: "handler_threw",
      error: expect.any(Error),
    });
  });

  it("echoes the receipt when the handler returns a 5xx", async () => {
    const response = await app.inject({ method: "GET", url: "/api/status-503" });

    expect(response.statusCode).toBe(503);
    expect(response.headers[RECEIPT_HEADER]).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 503 });
  });

  it("settles after the handler when it succeeds", async () => {
    const response = await app.inject({ method: "GET", url: "/api/ok" });

    expect(response.statusCode).toBe(200);
    expect(response.headers[RECEIPT_HEADER]).toBe(AFTER_HANDLER_RECEIPT);
    expect(mockProcessSettlement).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();
  });

  it("adds no receipt for a flow that has not settled before the handler", async () => {
    beforeHandlerSettlement = undefined;

    const response = await app.inject({ method: "GET", url: "/api/throw" });

    expect(response.statusCode).toBe(500);
    expect(response.headers[RECEIPT_HEADER]).toBeUndefined();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalled();
  });
});
