import { describe, it, expect, vi, beforeEach } from "vitest";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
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
 * Creates a mock Hono Context for testing.
 *
 * @param options - Configuration options for the mock context.
 * @param options.path - The request URL path.
 * @param options.method - The HTTP method.
 * @param options.headers - Request headers.
 * @returns A mock Hono Context.
 */
function createMockContext(
  options: {
    path?: string;
    method?: string;
    headers?: Record<string, string>;
  } = {},
): Context & {
  _status: number;
  _headers: Record<string, string>;
  _body: unknown;
  _isHtml: boolean;
} {
  const headers = options.headers || {};
  const responseHeaders = new Map<string, string>();

  const context = {
    _status: 200,
    _headers: {} as Record<string, string>,
    _body: undefined as unknown,
    _isHtml: false,
    req: {
      path: options.path || "/api/test",
      method: options.method || "GET",
      header: vi.fn((name: string) => headers[name.toLowerCase()]),
    },
    // Hono's c.res getter always returns a Response, empty until a handler sets one
    res: new Response(null) as Response | undefined,
    header: vi.fn((key: string, value: string) => {
      responseHeaders.set(key, value);
      context._headers[key] = value;
    }),
    status: vi.fn((code: number) => {
      context._status = code;
    }),
    // Like Hono's c.newResponse: a new Response carrying the headers set so far
    newResponse: vi.fn(
      (body: string | null) => new Response(body, { headers: Object.fromEntries(responseHeaders) }),
    ),
    html: vi.fn((body: string, status?: number) => {
      context._body = body;
      context._isHtml = true;
      if (status) context._status = status;
      const response = new Response(body, {
        status: status || context._status,
        headers: { "Content-Type": "text/html" },
      });
      context.res = response;
      return response;
    }),
    json: vi.fn((body: unknown, status?: number) => {
      context._body = body;
      context._isHtml = false;
      if (status) context._status = status;
      const response = new Response(JSON.stringify(body), {
        status: status || context._status,
        headers: { "Content-Type": "application/json" },
      });
      // Copy response headers
      responseHeaders.forEach((value, key) => {
        response.headers.set(key, value);
      });
      context.res = response;
      return response;
    }),
  };

  return context as unknown as Context & typeof context;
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

  it("calls next() when no-payment-required", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(next).toHaveBeenCalled();
    expect(mockProcessHTTPRequest).toHaveBeenCalled();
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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(next).not.toHaveBeenCalled();
    expect(context.html).toHaveBeenCalledWith("<html>Paywall</html>", 402, {});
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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(next).not.toHaveBeenCalled();
    expect(context.json).toHaveBeenCalledWith({}, 402, {});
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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(next).not.toHaveBeenCalled();
    expect(context.json).toHaveBeenCalledWith({ error: "Payment required" }, 402, {});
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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(context.header).toHaveBeenCalledWith("X-Custom-Header", "custom-value");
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
    const next = vi.fn().mockResolvedValue(undefined);
    await middleware(createMockContext(), next);

    expect(next).toHaveBeenCalled();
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

    const middleware = paymentMiddleware(
      mockRoutes,
      resourceServer as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const next = vi.fn().mockResolvedValue(undefined);
    await middleware(createMockContext(), next);

    expect(next).toHaveBeenCalled();
    expect(resourceServer.registerExtension).not.toHaveBeenCalled();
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
    const context = createMockContext();

    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("", { status: 200 });
    });

    await middleware(context, next);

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
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("settled");
  });

  it("exposes the verified payment to a handler in a mounted sub-app", async () => {
    setupMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
        payer: "0xpayer",
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );

    let seen: VerifiedPayment | undefined;
    const api = new Hono();
    api.get("/test", c => {
      seen = getVerifiedPayment(c);
      return c.json({ ok: true });
    });
    const app = new Hono();
    app.use(
      paymentMiddleware(
        mockRoutes,
        {} as unknown as x402ResourceServer,
        undefined,
        undefined,
        false,
      ),
    );
    app.route("/api", api);

    const res = await app.request("/api/test");

    expect(res.status).toBe(200);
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
    const context = createMockContext();
    await middleware(context, vi.fn().mockResolvedValue(undefined));

    expect(getVerifiedPayment(context)).toBeUndefined();
  });

  it("returns the protected body after a delayed settlement", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    mockProcessSettlement.mockImplementation(
      async () =>
        new Promise(resolve => {
          setTimeout(() => {
            resolve({ success: true, headers: { "PAYMENT-RESPONSE": "settled" } });
          }, 25);
        }),
    );

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const context = createMockContext();
    const original = new Response("protected-body", {
      status: 200,
      headers: { "content-type": "text/plain" },
    });
    const next = vi.fn().mockImplementation(async () => {
      context.res = original;
    });

    await middleware(context, next);

    expect(context.res).not.toBe(original);
    expect(await context.res?.text()).toBe("protected-body");
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("settled");
  });

  it("fully buffers a streaming handler body before settlement", async () => {
    setupMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    const original = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("chunk-1-"));
          controller.enqueue(new TextEncoder().encode("chunk-2"));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/plain" } },
    );
    mockProcessSettlement.mockImplementation(async () => {
      expect(original.bodyUsed).toBe(true);
      return { success: true, headers: { "PAYMENT-RESPONSE": "settled" } };
    });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const context = createMockContext();
    const next = vi.fn().mockImplementation(async () => {
      context.res = original;
    });

    await middleware(context, next);

    expect(context.res).not.toBe(original);
    expect(await context.res?.text()).toBe("chunk-1-chunk-2");
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("settled");
  });

  it.each([204, 205, 304])("preserves a settled null-body %i response", async status => {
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
    const context = createMockContext();
    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response(null, { status, headers: { "X-Handler": "preserved" } });
    });

    await middleware(context, next);

    expect(mockProcessSettlement).toHaveBeenCalledTimes(1);
    expect(context.json).not.toHaveBeenCalledWith({}, 402);
    expect(context.res?.status).toBe(status);
    expect(context.res?.body).toBeNull();
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("settled");
    expect(context.res?.headers.get("X-Handler")).toBe("preserved");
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
    const context = createMockContext();

    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("", {
        status: 200,
        headers: { "Settlement-Overrides": JSON.stringify({ amount: "32%" }) },
      });
    });

    await middleware(context, next);

    expect(context.res?.headers.has("Settlement-Overrides")).toBe(false);
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("settled");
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
    const context = createMockContext();

    const responseHeaders = new Headers();
    responseHeaders.set("Settlement-Overrides", JSON.stringify({ amount: "32%" }));
    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("Error", { status: 500, headers: responseHeaders });
    });

    await middleware(context, next);

    expect(next).toHaveBeenCalled();
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateCompletedSettlementHeaders).not.toHaveBeenCalled();
    expect(context.res?.headers.has("Settlement-Overrides")).toBe(false);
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
    const context = createMockContext();
    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("Error", { status: 500 });
    });

    await middleware(context, next);

    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      beforeHandlerSettlement,
      mockPaymentPayload,
      null,
    );
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("before-handler-receipt");
    expect(context.res?.headers.get("Cache-Control")).toBe("private");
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
    const context = createMockContext();
    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("Error", { status: 500 });
    });

    await middleware(context, next);

    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("cancel-receipt");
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
    const context = createMockContext();

    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("", { status: 200 });
    });

    await middleware(context, next);

    expect(context.res?.status).toBe(402);
    await expect(context.res?.json()).resolves.toEqual({});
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
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(createMockContext(), next);
    await middleware(createMockContext(), next);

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

      const middleware = paymentMiddleware(mockRoutes, {} as unknown as x402ResourceServer);
      await new Promise(resolve => setTimeout(resolve, 0));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).toHaveLength(0);

      const firstResult = await middleware(createMockContext(), vi.fn());
      expect(firstResult).toBeInstanceOf(Response);
      expect((firstResult as Response).status).toBe(500);
      await expect((firstResult as Response).json()).resolves.toEqual({
        error: "Internal Server Error",
      });
      expect(mockProcessHTTPRequest).not.toHaveBeenCalled();

      await middleware(createMockContext(), vi.fn().mockResolvedValue(undefined));
      expect(initializeCalls).toBe(2);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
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
    const context = createMockContext();

    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response("", { status: 200 });
    });

    await middleware(context, next);

    expect(context.res?.status).toBe(402);
    expect(context.res?.headers.get("PAYMENT-RESPONSE")).toBe("settlement-failed-encoded");
    const body = await context.res?.json();
    expect(body).toEqual({});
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
    const context = createMockContext();
    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response(null, { status: 200 });
    });

    await middleware(context, next);

    expect(context.res?.status).toBe(402);
    expect(context.res?.headers.get("Content-Type")).toBe("text/html");
    await expect(context.res?.text()).resolves.toBe("<html>Settlement failed</html>");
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
    const context = createMockContext();
    const next = vi.fn().mockImplementation(async () => {
      context.res = new Response(null, { status: 200 });
    });

    await middleware(context, next);

    expect(context.res?.status).toBe(502);
    await expect(context.res?.json()).resolves.toEqual({
      error: 'Facilitator settle returned invalid data: {"success":true}',
    });
  });

  it("rethrows when the handler throws and nothing settled before the handler", async () => {
    const handlerError = new Error("handler exploded");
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
    const context = createMockContext();
    const next = vi.fn().mockRejectedValue(handlerError);

    await expect(middleware(context, next)).rejects.toBe(handlerError);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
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
    const result = await middleware(createMockContext(), vi.fn());

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(502);
    await expect((result as Response).json()).resolves.toEqual({
      error: "Facilitator verify returned invalid JSON: not-json",
    });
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
    const result = await middleware(createMockContext(), vi.fn());

    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(500);
    await expect((result as Response).json()).resolves.toEqual({
      error: "Internal Server Error",
    });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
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
    const next = vi.fn().mockResolvedValue(undefined);
    await middleware(createMockContext(), next);

    expect(next).toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
    expect(mockProcessHTTPRequest).not.toHaveBeenCalled();
  });

  it("sets settlement overrides on the Hono context", () => {
    const context = createMockContext();
    setSettlementOverrides(context, { amount: "500" });
    expect(context.header).toHaveBeenCalledWith(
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
    const next = vi.fn().mockResolvedValue(undefined);
    await middleware(createMockContext(), next);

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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(next).toHaveBeenCalled();
  });
});

describe("HonoAdapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProcessHTTPRequest = vi.fn();
    mockProcessSettlement = vi.fn();
    mockRegisterPaywallProvider = vi.fn();
    mockRequiresPayment = vi.fn().mockReturnValue(true);

    vi.mocked(HTTPResourceServer).mockImplementation(mockHTTPResourceServerConstructor());
  });

  it("extracts path and method from context", async () => {
    setupMockHttpServer({ type: "no-payment-required" });

    const middleware = paymentMiddleware(
      mockRoutes,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const context = createMockContext({ path: "/api/weather", method: "POST" });
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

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
    const context = createMockContext({ headers: { "x-payment": "payment-data" } });
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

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
    const context = createMockContext({ headers: { "payment-signature": "sig-data" } });
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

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
    const context = createMockContext({
      headers: { "payment-signature": "sig-data", "x-payment": "x-payment-data" },
    });
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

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
    const context = createMockContext();
    const next = vi.fn().mockResolvedValue(undefined);

    await middleware(context, next);

    expect(mockProcessHTTPRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentHeader: undefined,
      }),
      undefined,
    );
  });
});

/**
 * Creates a response body that fails after its first chunk.
 *
 * @returns Failing body stream
 */
function brokenBody(): ReadableStream<Uint8Array> {
  let chunks = 0;
  return new ReadableStream({
    pull(controller) {
      if (chunks++ === 0) {
        controller.enqueue(new TextEncoder().encode("part"));
      } else {
        controller.error(new Error("body exploded"));
      }
    },
  });
}

/**
 * Real Hono app.fetch probes: whether the middleware's `handler_threw` catch or
 * its `status >= 400` branch runs is decided by Hono's `compose`.
 */
describe("before-handler receipt survives a failing handler", () => {
  const RECEIPT_HEADER = "PAYMENT-RESPONSE";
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
  let app: Hono;

  beforeEach(() => {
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

    app = new Hono();
    app.use(
      "*",
      paymentMiddleware(
        mockRoutes,
        {} as unknown as x402ResourceServer,
        undefined,
        undefined,
        false,
      ),
    );
    app.get("/api/throw-error", () => {
      throw new Error("handler exploded");
    });
    app.get("/api/throw-http-exception", () => {
      throw new HTTPException(503, { message: "upstream unavailable" });
    });
    app.get("/api/throw-non-error", () => {
      throw "handler exploded";
    });
    app.get("/api/status-503", c => c.json({ error: "upstream unavailable" }, 503));
    app.get("/api/ok", c => c.json({ data: "protected" }));
    app.get("/api/broken-body", c => {
      c.header("Set-Cookie", "session=handler");
      return c.body(brokenBody());
    });
  });

  it("echoes the receipt when the handler throws an Error", async () => {
    const response = await app.fetch(new Request("http://localhost/api/throw-error"));

    expect(response.status).toBe(500);
    expect(response.headers.get(RECEIPT_HEADER)).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 500 });
  });

  it("echoes the receipt when the handler throws an HTTPException", async () => {
    const response = await app.fetch(new Request("http://localhost/api/throw-http-exception"));

    expect(response.status).toBe(503);
    expect(response.headers.get(RECEIPT_HEADER)).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 503 });
  });

  it("echoes the receipt when the handler returns a 5xx", async () => {
    const response = await app.fetch(new Request("http://localhost/api/status-503"));

    expect(response.status).toBe(503);
    expect(response.headers.get(RECEIPT_HEADER)).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_failed", responseStatus: 503 });
  });

  it("settles after the handler when it succeeds", async () => {
    const response = await app.fetch(new Request("http://localhost/api/ok"));

    expect(response.status).toBe(200);
    expect(response.headers.get(RECEIPT_HEADER)).toBe(AFTER_HANDLER_RECEIPT);
    expect(mockProcessSettlement).toHaveBeenCalledTimes(1);
  });

  it("adds no receipt for a flow that has not settled before the handler", async () => {
    beforeHandlerSettlement = undefined;

    const response = await app.fetch(new Request("http://localhost/api/throw-error"));

    expect(response.status).toBe(500);
    expect(response.headers.get(RECEIPT_HEADER)).toBeNull();
    expect(mockCreateCompletedSettlementHeaders).not.toHaveBeenCalled();
  });

  it("echoes the receipt when the response body fails", async () => {
    const response = await app.fetch(new Request("http://localhost/api/broken-body"));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal Server Error" });
    expect(response.headers.get(RECEIPT_HEADER)).toBe(BEFORE_HANDLER_RECEIPT);
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({
      reason: "handler_threw",
      error: new Error("body exploded"),
    });
  });

  it("keeps the receipt private when earlier middleware allows caching", async () => {
    const outer = new Hono();
    outer.use("*", async (c, next) => {
      c.header("Cache-Control", "public, max-age=60");
      await next();
    });
    outer.route("/", app);

    const response = await outer.fetch(new Request("http://localhost/api/broken-body"));

    expect(response.headers.get(RECEIPT_HEADER)).toBe(BEFORE_HANDLER_RECEIPT);
    expect(response.headers.get("Cache-Control")).toBe("private");
    expect(mockCreateFailurePathSettlementHeaders).toHaveBeenCalledWith(
      undefined,
      upfrontSettlement,
      mockPaymentPayload,
      "public, max-age=60",
    );
  });

  it("cancels and rethrows when the response body fails and nothing settled", async () => {
    beforeHandlerSettlement = undefined;
    const onError = vi.fn((_error: Error, c: Context) => c.text("handled", 500));
    app.onError(onError);

    const response = await app.fetch(new Request("http://localhost/api/broken-body"));

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("handled");
    expect(response.headers.get(RECEIPT_HEADER)).toBeNull();
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(onError).toHaveBeenCalledWith(new Error("body exploded"), expect.anything());
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["with a receipt", () => upfrontSettlement],
    ["without a receipt", () => undefined],
  ])("keeps earlier middleware headers when the response body fails, %s", async (_, settled) => {
    beforeHandlerSettlement = settled();
    const outer = new Hono();
    outer.use("*", async (c, next) => {
      c.res.headers.set("Access-Control-Allow-Origin", "https://app.example");
      c.header("Set-Cookie", "session=middleware");
      await next();
    });
    outer.route("/", app);
    outer.onError((_error, c) => c.text("handled", 500));

    const response = await outer.fetch(new Request("http://localhost/api/broken-body"));

    expect(response.status).toBe(500);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example");
    expect(response.headers.getSetCookie()).toEqual(["session=middleware"]);
  });

  it("echoes the receipt when the handler throws a non-Error", async () => {
    const response = await app.fetch(new Request("http://localhost/api/throw-non-error"));

    expect(response.status).toBe(500);
    expect(response.headers.get(RECEIPT_HEADER)).toBe(BEFORE_HANDLER_RECEIPT);
    expect(mockProcessSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({
      reason: "handler_threw",
      error: "handler exploded",
    });
  });
});
