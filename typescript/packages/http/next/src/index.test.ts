import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import type {
  CompletedSettlement,
  HTTPProcessResult,
  PaywallProvider,
  FacilitatorClient,
} from "@x402/core/server";
import {
  checkIfBazaarNeeded,
  FacilitatorResponseError,
  x402ResourceServer,
  x402HTTPResourceServer,
} from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SchemeNetworkServer } from "@x402/core/types";
import {
  paymentProxy,
  paymentProxyFromConfig,
  paymentProxyFromHTTPServer,
  setSettlementOverrides,
  withX402,
  withX402FromHTTPServer,
  getVerifiedPayment,
  type SchemeRegistration,
  type VerifiedPayment,
} from "./index";

import { createHttpServer } from "./utils";

const bazaarValidation = vi.hoisted(() => ({
  validate: vi.fn(),
}));

vi.mock("@x402/extensions/bazaar", async importOriginal => {
  const actual = await importOriginal<typeof import("@x402/extensions/bazaar")>();
  return {
    bazaarResourceServerExtension: actual.bazaarResourceServerExtension,
    validateBazaarRouteExtensions: (
      ...args: Parameters<typeof actual.validateBazaarRouteExtensions>
    ) => {
      bazaarValidation.validate(...args);
      actual.validateBazaarRouteExtensions(...args);
    },
  };
});

// Mock utils
vi.mock("./utils", async () => {
  const actual = await vi.importActual("./utils");
  return {
    ...actual,
    createHttpServer: vi.fn(),
  };
});

// Shared mock functions storage - will be populated by tests
const mockFunctions = {
  processHTTPRequest: vi.fn(),
  processSettlement: vi.fn(),
  createCompletedSettlementHeaders: vi.fn(
    (_settlement: unknown, existingCacheControl?: string | null) => ({
      "PAYMENT-RESPONSE": "before-handler-receipt",
      "Cache-Control": existingCacheControl ? `${existingCacheControl}, private` : "private",
    }),
  ),
  createFailurePathSettlementHeaders: vi.fn((cancelSettlement, beforeHandlerSettlement) => {
    if (cancelSettlement) {
      return {
        "PAYMENT-RESPONSE": cancelSettlement.success ? "cancel-receipt" : "cancel-failure-receipt",
        "Cache-Control": "private",
      };
    }
    if (beforeHandlerSettlement) {
      return {
        "PAYMENT-RESPONSE": "before-handler-receipt",
        "Cache-Control": "private",
      };
    }
    return undefined;
  }),
  requiresPayment: vi.fn().mockReturnValue(true),
};

// Mock @x402/core/server
vi.mock("@x402/core/server", async importOriginal => {
  const actual = await importOriginal<typeof import("@x402/core/server")>();
  return {
    ...actual,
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
    SETTLEMENT_OVERRIDES_HEADER: "Settlement-Overrides",
    x402ResourceServer: vi.fn().mockImplementation(function () {
      return {
        initialize: vi.fn().mockResolvedValue(undefined),
        registerExtension: vi.fn(),
        register: vi.fn(),
        hasExtension: vi.fn().mockReturnValue(false),
      };
    }),
    x402HTTPResourceServer: vi.fn().mockImplementation(function (server, routes) {
      return {
        initialize: vi.fn().mockResolvedValue(undefined),
        registerPaywallProvider: vi.fn(),
        processHTTPRequest: (...args: unknown[]) => mockFunctions.processHTTPRequest(...args),
        processSettlement: (...args: unknown[]) => mockFunctions.processSettlement(...args),
        createCompletedSettlementHeaders: (...args: unknown[]) =>
          mockFunctions.createCompletedSettlementHeaders(...args),
        createFailurePathSettlementHeaders: (...args: unknown[]) =>
          mockFunctions.createFailurePathSettlementHeaders(...args),
        requiresPayment: (...args: unknown[]) => mockFunctions.requiresPayment(...args),
        routes: routes || {},
        server: server || {
          hasExtension: vi.fn().mockReturnValue(false),
          registerExtension: vi.fn(),
        },
      };
    }),
    checkIfBazaarNeeded: vi.fn().mockReturnValue(false),
  };
});

// --- Test Fixtures ---
const mockRoutes = {
  "/api/*": {
    accepts: { scheme: "exact", payTo: "0x123", price: "$0.01", network: "eip155:84532" },
  },
} as const;

const mockRouteConfig = {
  accepts: { scheme: "exact", payTo: "0x123", price: "$0.01", network: "eip155:84532" },
  description: "Test route",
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

// --- Mock Factories ---
/**
 * Creates a mock HTTP server for testing.
 *
 * @param processResult - The result to return from processHTTPRequest.
 * @param settlementResult - Result to return from processSettlement (success with headers or failure).
 * @returns A mock x402HTTPResourceServer.
 */
function createMockHttpServer(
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
): x402HTTPResourceServer {
  const normalizedResult =
    processResult.type === "payment-verified"
      ? {
          ...processResult,
          cancellationDispatcher:
            processResult.cancellationDispatcher ?? createMockPaymentCancellationDispatcher(),
        }
      : processResult;
  return {
    processHTTPRequest: vi.fn().mockResolvedValue(normalizedResult),
    processSettlement: vi.fn().mockResolvedValue(settlementResult),
    createCompletedSettlementHeaders: vi.fn((_settlement, existingCacheControl) => ({
      "PAYMENT-RESPONSE": "before-handler-receipt",
      "Cache-Control": existingCacheControl ? `${existingCacheControl}, private` : "private",
    })),
    createFailurePathSettlementHeaders: vi.fn((cancelSettlement, beforeHandlerSettlement) => {
      if (cancelSettlement) {
        return {
          "PAYMENT-RESPONSE": cancelSettlement.success
            ? "cancel-receipt"
            : "cancel-failure-receipt",
          "Cache-Control": "private",
        };
      }
      if (beforeHandlerSettlement) {
        return {
          "PAYMENT-RESPONSE": "before-handler-receipt",
          "Cache-Control": "private",
        };
      }
      return undefined;
    }),
    registerPaywallProvider: vi.fn(),
    initialize: vi.fn().mockResolvedValue(undefined),
    requiresPayment: vi.fn().mockReturnValue(true),
    routes: mockRoutes,
    server: {
      hasExtension: vi.fn().mockReturnValue(false),
      registerExtension: vi.fn(),
    },
  } as unknown as x402HTTPResourceServer;
}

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
 * Creates a mock Next.js request for testing.
 *
 * @param options - Configuration options for the mock request.
 * @param options.url - The request URL.
 * @param options.method - The HTTP method.
 * @param options.headers - Request headers.
 * @returns A mock NextRequest.
 */
function createMockRequest(
  options: {
    url?: string;
    method?: string;
    headers?: Record<string, string>;
  } = {},
): NextRequest {
  const url = options.url || "https://example.com/api/test";
  return new NextRequest(url, {
    method: options.method || "GET",
    headers: options.headers,
  });
}

/**
 * Sets up the mock x402HTTPResourceServer constructor to return instances
 * with the provided mock server's behavior.
 *
 * @param mockServer - The mock x402HTTPResourceServer to use as template.
 */
function setupMockCreateHttpServer(mockServer: x402HTTPResourceServer): void {
  // Replace the shared mock functions with the ones from mockServer
  // This allows the mock constructor to use the configured mocks
  mockFunctions.processHTTPRequest = mockServer.processHTTPRequest as ReturnType<typeof vi.fn>;
  mockFunctions.processSettlement = mockServer.processSettlement as ReturnType<typeof vi.fn>;
  mockFunctions.createCompletedSettlementHeaders =
    mockServer.createCompletedSettlementHeaders as ReturnType<typeof vi.fn>;
  mockFunctions.createFailurePathSettlementHeaders =
    mockServer.createFailurePathSettlementHeaders as ReturnType<typeof vi.fn>;
  mockFunctions.requiresPayment = mockServer.requiresPayment as ReturnType<typeof vi.fn>;

  // Also set up createHttpServer mock for backward compatibility
  vi.mocked(createHttpServer).mockReturnValue({
    httpServer: mockServer,
    init: vi.fn().mockResolvedValue(undefined),
  });
}

describe("paymentProxy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset shared mock functions
    mockFunctions.processHTTPRequest = vi.fn();
    mockFunctions.processSettlement = vi.fn();
    mockFunctions.createCompletedSettlementHeaders = vi.fn(
      (_settlement: unknown, existingCacheControl?: string | null) => ({
        "PAYMENT-RESPONSE": "before-handler-receipt",
        "Cache-Control": existingCacheControl ? `${existingCacheControl}, private` : "private",
      }),
    );
    mockFunctions.createFailurePathSettlementHeaders = vi.fn(
      (cancelSettlement, beforeHandlerSettlement) => {
        if (cancelSettlement) {
          return {
            "PAYMENT-RESPONSE": cancelSettlement.success
              ? "cancel-receipt"
              : "cancel-failure-receipt",
            "Cache-Control": "private",
          };
        }
        if (beforeHandlerSettlement) {
          return {
            "PAYMENT-RESPONSE": "before-handler-receipt",
            "Cache-Control": "private",
          };
        }
        return undefined;
      },
    );
    mockFunctions.requiresPayment = vi.fn().mockReturnValue(true);
  });

  it("returns NextResponse.next() when no-payment-required", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(200);
  });

  it("returns 402 HTML for payment-error with isHtml", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        headers: { "Content-Type": "text/html" },
        body: "<html>Payment Required</html>",
        isHtml: true,
      },
    });
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(402);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    expect(await response.text()).toBe("<html>Payment Required</html>");
  });

  it("returns 402 JSON for payment-error", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        headers: { "X-Custom-Header": "custom-value" },
        body: { error: "Payment required" },
        isHtml: false,
      },
    });
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(402);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    const body = await response.json();
    expect(body).toEqual({ error: "Payment required" });
  });

  it("settles and returns response for payment-verified", async () => {
    const mockServer = createMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
        declaredExtensions: {},
      },
      { success: true, headers: { "X-Settlement": "complete" } },
    );
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Settlement")).toBe("complete");
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(mockServer.processSettlement).toHaveBeenCalledWith(
      mockPaymentPayload,
      mockPaymentRequirements,
      {},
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
  });

  it("passes paywallConfig to processHTTPRequest", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const paywallConfig = { appName: "test-app", testnet: true };

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer, paywallConfig);
    await proxy(createMockRequest());

    expect(mockServer.processHTTPRequest).toHaveBeenCalledWith(expect.anything(), paywallConfig);
  });

  it("registers custom paywall provider", () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const paywall: PaywallProvider = { generateHtml: vi.fn() };

    paymentProxy(mockRoutes, {} as unknown as x402ResourceServer, undefined, paywall);

    expect(x402HTTPResourceServer).toHaveBeenCalledWith(expect.anything(), mockRoutes);
  });

  it("returns 402 when settlement throws error", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    vi.mocked(mockServer.processSettlement).mockRejectedValue(new Error("Settlement rejected"));
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(402);
    const body = await response.json();
    expect(body).toEqual({});
  });

  it("returns 402 when settlement returns success: false, not the resource", async () => {
    const mockServer = createMockHttpServer(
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
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(402);
    const body = await response.json();
    expect(body).toEqual({});
    expect(response.headers.get("PAYMENT-RESPONSE")).toBe("settlement-failed-encoded");
  });

  it("returns NextResponse.next() when the route does not require payment", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.requiresPayment).mockReturnValue(false);
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(200);
    expect(mockServer.processHTTPRequest).not.toHaveBeenCalled();
  });

  it("returns 502 when facilitator init fails during a protected request", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.initialize).mockRejectedValue(
      new Error("Failed to initialize", {
        cause: new FacilitatorResponseError(
          "Facilitator supported returned invalid JSON: not-json",
        ),
      }),
    );

    const proxy = paymentProxyFromHTTPServer(mockServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Facilitator supported returned invalid JSON: not-json",
    });
    expect(mockServer.processHTTPRequest).not.toHaveBeenCalled();
  });

  it("returns a generic 500 when facilitator init throws an unexpected error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.initialize).mockRejectedValue(new Error("facilitator request timed out"));

    const proxy = paymentProxyFromHTTPServer(mockServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Internal Server Error" });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("returns 502 when processHTTPRequest surfaces FacilitatorResponseError", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.processHTTPRequest).mockRejectedValue(
      new FacilitatorResponseError("Facilitator verify returned invalid JSON: not-json"),
    );
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Facilitator verify returned invalid JSON: not-json",
    });
  });

  it("returns a generic 500 when processHTTPRequest throws an unexpected error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.processHTTPRequest).mockRejectedValue(
      new Error('[x402] Scheme "exact" does not support paymentFlow "escrow"'),
    );
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Internal Server Error" });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("returns HTML when settlement fails with isHtml", async () => {
    const mockServer = createMockHttpServer(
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
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxy(mockRoutes, {} as unknown as x402ResourceServer);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(402);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    await expect(response.text()).resolves.toBe("<html>Settlement failed</html>");
  });

  it("sets settlement overrides on the NextResponse", () => {
    const res = NextResponse.json({ ok: true });
    setSettlementOverrides(res, { amount: "500" });
    expect(res.headers.get("Settlement-Overrides")).toBe(JSON.stringify({ amount: "500" }));
  });

  it("paymentProxyFromHTTPServer registers a custom paywall and handles requests", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    const paywall: PaywallProvider = { generateHtml: vi.fn() };
    const proxy = paymentProxyFromHTTPServer(mockServer, undefined, paywall, false);
    const response = await proxy(createMockRequest());

    expect(mockServer.registerPaywallProvider).toHaveBeenCalledWith(paywall);
    expect(response.status).toBe(200);
  });

  it("paymentProxyFromHTTPServer registers the bazaar extension when it is missing", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    const mockServer = createMockHttpServer({ type: "no-payment-required" });

    const proxy = paymentProxyFromHTTPServer(mockServer, undefined, undefined, false);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(200);
    expect(mockServer.processHTTPRequest).toHaveBeenCalled();
    expect(mockServer.server.hasExtension).toHaveBeenCalledWith("bazaar");
    expect(mockServer.server.registerExtension).toHaveBeenCalled();
  });

  it("paymentProxyFromHTTPServer does not re-register an existing bazaar extension", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValueOnce(true);
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.server.hasExtension).mockReturnValue(true);

    const proxy = paymentProxyFromHTTPServer(mockServer, undefined, undefined, false);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(200);
    expect(mockServer.server.registerExtension).not.toHaveBeenCalled();
  });
});

describe("withX402", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("calls handler when no-payment-required", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it("returns 402 without calling handler for payment-error", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        headers: {},
        body: { error: "Payment required" },
        isHtml: false,
      },
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(402);
  });

  it("calls handler and settles for payment-verified", async () => {
    const mockServer = createMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
      },
      { success: true, headers: { "X-Settlement": "complete" } },
    );
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Settlement")).toBe("complete");
  });

  it.each([
    { type: "no-payment-required" as const },
    {
      type: "payment-verified" as const,
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    },
  ])("passes the route context to the handler ($type)", async processResult => {
    const mockServer = createMockHttpServer(processResult, { success: true, headers: {} });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn<
      (request: NextRequest, context: { params: Promise<{ id: string }> }) => Promise<NextResponse>
    >(async () => NextResponse.json({}));
    const request = createMockRequest();
    const context = { params: Promise.resolve({ id: "42" }) };

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const routeExport: (
      request: NextRequest,
      context: { params: Promise<{ id: string }> },
    ) => Promise<NextResponse> = wrappedHandler;
    await routeExport(request, context);

    expect(handler).toHaveBeenCalledWith(request, context);
  });

  it("accepts route context when the response type is explicit", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn<
      (
        request: NextRequest,
        context: { params: Promise<{ id: string }> },
      ) => Promise<NextResponse<{ id: string }>>
    >(async (_request, { params }) => NextResponse.json({ id: (await params).id }));
    const request = createMockRequest();
    const context = { params: Promise.resolve({ id: "42" }) };
    const wrappedHandler = withX402<{ id: string }>(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
    );
    const routeExport: (
      request: NextRequest,
      context: { params: Promise<{ id: string }> },
    ) => Promise<NextResponse<{ id: string }>> = wrappedHandler;

    const response = await routeExport(request, context);

    expect(handler).toHaveBeenCalledWith(request, context);
    expect(await response.json()).toEqual({ id: "42" });
  });

  it("exposes the verified payment to the wrapped handler", async () => {
    const mockServer = createMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
        payer: "0xpayer",
      },
      { success: true, headers: {} },
    );
    setupMockCreateHttpServer(mockServer);
    let seen: VerifiedPayment | undefined;
    const handler = vi.fn(async (request: NextRequest) => {
      seen = getVerifiedPayment(request);
      return NextResponse.json({ data: "protected" });
    });

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    await wrappedHandler(createMockRequest());

    expect(seen).toEqual({
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      payer: "0xpayer",
    });
  });

  it("does not expose a payment when none is required", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    let seen: VerifiedPayment | undefined;
    const handler = vi.fn(async (request: NextRequest) => {
      seen = getVerifiedPayment(request);
      return NextResponse.json({ data: "free" });
    });

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(seen).toBeUndefined();
  });

  it("skips settlement when handler returns >= 400", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi
      .fn()
      .mockResolvedValue(
        new NextResponse(JSON.stringify({ error: "Bad request" }), { status: 400 }),
      );

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(400);
    expect(mockServer.processSettlement).not.toHaveBeenCalled();
    const cancellationDispatcher = (
      await vi.mocked(mockServer.processHTTPRequest).mock.results[0].value
    ).cancellationDispatcher;
    expect(cancellationDispatcher.cancel).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "handler_failed",
        responseStatus: 400,
      }),
    );
  });

  it.each([204, 205, 304])("preserves a settled null-body %i response", async status => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const mockServer = createMockHttpServer(
      {
        type: "payment-verified",
        paymentPayload: mockPaymentPayload,
        paymentRequirements: mockPaymentRequirements,
        cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
      },
      { success: true, headers: { "PAYMENT-RESPONSE": "settled" } },
    );
    const original = new NextResponse(null, {
      status,
      headers: { "X-Handler": "preserved", "Cache-Control": "max-age=60" },
    });
    setSettlementOverrides(original, { amount: "500" });
    const handler = vi.fn().mockResolvedValue(original);
    const wrappedHandler = withX402FromHTTPServer(handler, mockServer, undefined, undefined, false);

    const response = await wrappedHandler(createMockRequest());

    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
    expect(response.headers.get("PAYMENT-RESPONSE")).toBe("settled");
    expect(response.headers.get("X-Handler")).toBe("preserved");
    expect(response.headers.get("Cache-Control")).toBe("max-age=60, private");
    expect(response.headers.has("Settlement-Overrides")).toBe(false);
    expect(mockServer.processSettlement).toHaveBeenCalledTimes(1);
    expect(vi.mocked(mockServer.processSettlement).mock.calls[0][3]?.responseBody).toEqual(
      Buffer.alloc(0),
    );
    expect(cancel).not.toHaveBeenCalled();
  });

  it("echoes before-handler PAYMENT-RESPONSE when handler throws", async () => {
    const beforeHandlerSettlement: CompletedSettlement = {
      phase: "before-handler",
      flow: "upfront",
      result: { success: true, transaction: "0xdeposit", network: "eip155:84532" },
      requirements: mockPaymentRequirements,
    };
    const cancel = vi.fn().mockResolvedValue(undefined);
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      beforeHandlerSettlement,
      cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockRejectedValue(new Error("handler exploded"));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const response = await wrappedHandler(createMockRequest());

    expect(response.status).toBe(500);
    expect(response.headers.get("PAYMENT-RESPONSE")).toBe("before-handler-receipt");
    expect(mockServer.processSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_threw", error: expect.any(Error) });
  });

  it("echoes before-handler PAYMENT-RESPONSE when handler returns 5xx", async () => {
    const beforeHandlerSettlement: CompletedSettlement = {
      phase: "before-handler",
      flow: "upfront",
      result: { success: true, transaction: "0xdeposit", network: "eip155:84532" },
      requirements: mockPaymentRequirements,
    };
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      beforeHandlerSettlement,
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi
      .fn()
      .mockResolvedValue(NextResponse.json({ error: "upstream" }, { status: 503 }));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const response = await wrappedHandler(createMockRequest());

    expect(response.status).toBe(503);
    expect(response.headers.get("PAYMENT-RESPONSE")).toBe("before-handler-receipt");
    expect(mockServer.processSettlement).not.toHaveBeenCalled();
  });

  it("rethrows when handler throws and nothing settled before the handler", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockRejectedValue(new Error("handler exploded"));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );

    await expect(wrappedHandler(createMockRequest())).rejects.toThrow("handler exploded");
    expect(mockServer.createCompletedSettlementHeaders).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith({ reason: "handler_threw", error: expect.any(Error) });
  });

  it("echoes before-handler PAYMENT-RESPONSE when the response body fails", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      beforeHandlerSettlement: {
        phase: "before-handler",
        flow: "upfront",
        result: { success: true, transaction: "0xdeposit", network: "eip155:84532" },
        requirements: mockPaymentRequirements,
      },
      cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn(
      async () => new NextResponse(brokenBody(), { headers: { "Set-Cookie": "session=handler" } }),
    );

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal Server Error" });
    expect(response.headers.get("PAYMENT-RESPONSE")).toBe("before-handler-receipt");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(mockServer.processSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith({
      reason: "handler_threw",
      error: new Error("body exploded"),
    });
  });

  it("cancels and rethrows when the response body fails and nothing settled", async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
      cancellationDispatcher: { cancel } as PaymentVerifiedResult["cancellationDispatcher"],
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn(async () => new NextResponse(brokenBody()));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);

    await expect(wrappedHandler(createMockRequest())).rejects.toThrow("body exploded");
    expect(mockServer.processSettlement).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("returns 402 when settlement throws error, not the handler response", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    vi.mocked(mockServer.processSettlement).mockRejectedValue(new Error("Settlement rejected"));
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(402);
    const body = await response.json();
    expect(body).toEqual({});
  });

  it("returns 402 when settlement returns success: false, not the handler response", async () => {
    const mockServer = createMockHttpServer(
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
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(402);
    const body = await response.json();
    expect(body).toEqual({});
    expect(response.headers.get("PAYMENT-RESPONSE")).toBe("settlement-failed-encoded");
  });

  it("passes a pattern-keyed routes config to x402HTTPResourceServer unchanged", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));
    const routes = { "/api/users/[id]": mockRouteConfig };

    const wrappedHandler = withX402(handler, routes, {} as unknown as x402ResourceServer);
    const response = await wrappedHandler(createMockRequest());

    expect(vi.mocked(x402HTTPResourceServer)).toHaveBeenCalledWith(expect.anything(), routes);
    expect(response.status).toBe(200);
  });

  it("passes a bare route config through for core's default wildcard handling", () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);

    expect(vi.mocked(x402HTTPResourceServer)).toHaveBeenCalledWith(
      expect.anything(),
      mockRouteConfig,
    );
  });

  it("warns once when a pattern-keyed routes config matches no request", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.requiresPayment).mockReturnValue(false);
    setupMockCreateHttpServer(mockServer);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(
      handler,
      { "/api/users/[id]": mockRouteConfig },
      {} as unknown as x402ResourceServer,
    );
    await wrappedHandler(createMockRequest());
    await wrappedHandler(createMockRequest());

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('"/api/users/[id]"');
    expect(handler).toHaveBeenCalledTimes(2);
    warnSpy.mockRestore();
  });

  it("does not warn for a bare route config when no route matches", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.requiresPayment).mockReturnValue(false);
    setupMockCreateHttpServer(mockServer);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(handler, mockRouteConfig, {} as unknown as x402ResourceServer);
    await wrappedHandler(createMockRequest());

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("returns 502 when facilitator init fails", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.initialize).mockRejectedValue(
      new Error("Failed to initialize", {
        cause: new FacilitatorResponseError(
          "Facilitator supported returned invalid JSON: not-json",
        ),
      }),
    );
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402FromHTTPServer(handler, mockServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Facilitator supported returned invalid JSON: not-json",
    });
  });

  it("returns a generic 500 when facilitator init throws an unexpected error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.initialize).mockRejectedValue(new Error("facilitator request timed out"));
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402FromHTTPServer(handler, mockServer);
    const response = await wrappedHandler(createMockRequest());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Internal Server Error" });
    consoleError.mockRestore();
  });

  it("returns 502 when processHTTPRequest surfaces FacilitatorResponseError", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.processHTTPRequest).mockRejectedValue(
      new FacilitatorResponseError("Facilitator verify returned invalid JSON: not-json"),
    );
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const response = await wrappedHandler(createMockRequest());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: "Facilitator verify returned invalid JSON: not-json",
    });
  });

  it("returns a generic 500 when processHTTPRequest throws an unexpected error", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(mockServer.processHTTPRequest).mockRejectedValue(new Error("unexpected"));
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const response = await wrappedHandler(createMockRequest());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Internal Server Error" });
    consoleError.mockRestore();
  });

  it("returns HTML paywall for payment-error with isHtml", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-error",
      response: {
        status: 402,
        headers: {},
        body: "<html>Paywall</html>",
        isHtml: true,
      },
    });
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const response = await wrappedHandler(createMockRequest());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(402);
    expect(response.headers.get("Content-Type")).toBe("text/html");
    await expect(response.text()).resolves.toBe("<html>Paywall</html>");
  });

  it("returns 502 when settlement surfaces FacilitatorResponseError", async () => {
    const mockServer = createMockHttpServer({
      type: "payment-verified",
      paymentPayload: mockPaymentPayload,
      paymentRequirements: mockPaymentRequirements,
    });
    vi.mocked(mockServer.processSettlement).mockRejectedValue(
      new FacilitatorResponseError('Facilitator settle returned invalid data: {"success":true}'),
    );
    setupMockCreateHttpServer(mockServer);
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402(
      handler,
      mockRouteConfig,
      {} as unknown as x402ResourceServer,
      undefined,
      undefined,
      false,
    );
    const response = await wrappedHandler(createMockRequest());

    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: 'Facilitator settle returned invalid data: {"success":true}',
    });
  });

  it("withX402FromHTTPServer registers a custom paywall and calls the handler", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    const paywall: PaywallProvider = { generateHtml: vi.fn() };
    const handler = vi.fn().mockResolvedValue(NextResponse.json({ data: "protected" }));

    const wrappedHandler = withX402FromHTTPServer(handler, mockServer, undefined, paywall, false);
    const response = await wrappedHandler(createMockRequest());

    expect(mockServer.registerPaywallProvider).toHaveBeenCalledWith(paywall);
    expect(handler).toHaveBeenCalled();
    expect(response.status).toBe(200);
  });

  it("withX402FromHTTPServer accepts route context when the response type is explicit", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    const handler = vi.fn<
      (
        request: NextRequest,
        context: { params: Promise<{ id: string }> },
      ) => Promise<NextResponse<{ id: string }>>
    >(async (_request, { params }) => NextResponse.json({ id: (await params).id }));
    const wrappedHandler = withX402FromHTTPServer<{ id: string }>(
      handler,
      mockServer,
      undefined,
      undefined,
      false,
    );
    const routeExport: (
      request: NextRequest,
      context: { params: Promise<{ id: string }> },
    ) => Promise<NextResponse<{ id: string }>> = wrappedHandler;
    const request = createMockRequest();
    const context = { params: Promise.resolve({ id: "42" }) };

    const response = await routeExport(request, context);

    expect(handler).toHaveBeenCalledWith(request, context);
    expect(await response.json()).toEqual({ id: "42" });
  });
});

describe("paymentProxyFromConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates x402ResourceServer with facilitator clients", () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const facilitator = { verify: vi.fn(), settle: vi.fn() } as unknown as FacilitatorClient;

    paymentProxyFromConfig(mockRoutes, facilitator);

    expect(x402ResourceServer).toHaveBeenCalledWith(facilitator);
  });

  it("registers scheme servers for each network", () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);
    const schemeServer = { verify: vi.fn(), settle: vi.fn() } as unknown as SchemeNetworkServer;
    const schemes: SchemeRegistration[] = [
      { network: "eip155:84532", server: schemeServer },
      { network: "eip155:8453", server: schemeServer },
    ];

    paymentProxyFromConfig(mockRoutes, undefined, schemes);

    const serverInstance = vi.mocked(x402ResourceServer).mock.results[0].value;
    expect(serverInstance.register).toHaveBeenCalledTimes(2);
    expect(serverInstance.register).toHaveBeenCalledWith("eip155:84532", schemeServer);
    expect(serverInstance.register).toHaveBeenCalledWith("eip155:8453", schemeServer);
  });

  it("returns a working proxy function", async () => {
    const mockServer = createMockHttpServer({ type: "no-payment-required" });
    setupMockCreateHttpServer(mockServer);

    const proxy = paymentProxyFromConfig(mockRoutes);
    const response = await proxy(createMockRequest());

    expect(response.status).toBe(200);
  });

  it("passes all config options through to paymentProxy", () => {
    const paywall: PaywallProvider = { generateHtml: vi.fn() };
    const paywallConfig = { appName: "test-app" };

    paymentProxyFromConfig(mockRoutes, undefined, undefined, paywallConfig, paywall, false);

    expect(x402HTTPResourceServer).toHaveBeenCalledWith(expect.anything(), mockRoutes);
  });
});

describe("bazaar startup validation", () => {
  const malformedWarning = 'Route "GET /paid" declares a bazaar extension but it is malformed';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkIfBazaarNeeded).mockReturnValue(false);
  });

  it("always validates bazaar routes", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValue(true);
    const httpServer = createMockHttpServer({ type: "no-payment-required" });
    vi.mocked(httpServer.server.hasExtension).mockReturnValue(true);
    const proxy = paymentProxyFromHTTPServer(httpServer, undefined, undefined, false);

    await proxy(createMockRequest());

    expect(bazaarValidation.validate).toHaveBeenCalledWith(httpServer.routes);
  });

  it("warns when a bazaar route is malformed", async () => {
    vi.mocked(checkIfBazaarNeeded).mockReturnValue(true);
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const httpServer = createMockHttpServer({ type: "no-payment-required" });
    httpServer.routes = {
      "GET /paid": {
        accepts: { scheme: "exact", payTo: "0x123", price: "$0.01", network: "eip155:84532" },
        extensions: { bazaar: "not-an-object" },
      },
    } as unknown as typeof httpServer.routes;
    vi.mocked(httpServer.server.hasExtension).mockReturnValue(true);
    const proxy = paymentProxyFromHTTPServer(httpServer, undefined, undefined, false);

    try {
      await proxy(createMockRequest());
      expect(consoleWarn).toHaveBeenCalledWith(
        `x402: ${malformedWarning} (expected an object with "info" and "schema" fields)`,
      );
    } finally {
      consoleWarn.mockRestore();
    }
  });
});
