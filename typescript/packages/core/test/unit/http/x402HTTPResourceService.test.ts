import { describe, it, expect, beforeEach } from "vitest";
import {
  x402HTTPResourceServer,
  HTTPRequestContext,
  HTTPAdapter,
  withPrivateCacheControl,
} from "../../../src/http/x402HTTPResourceServer";
import { x402ResourceServer, AfterSettleAbortError } from "../../../src/server/x402ResourceServer";
import { decodePaymentResponseHeader, encodePaymentSignatureHeader } from "../../../src/http";
import {
  MockFacilitatorClient,
  MockSchemeNetworkServer,
  buildSupportedResponse,
  buildVerifyResponse,
  buildPaymentPayload,
  buildPaymentRequirements,
} from "../../mocks";
import { Network, Price } from "../../../src/types";

// Mock HTTP Adapter
/**
 *
 */
class MockHTTPAdapter implements HTTPAdapter {
  private headers: Record<string, string> = {};

  /**
   *
   * @param headers
   */
  constructor(headers: Record<string, string> = {}) {
    this.headers = headers;
  }

  /**
   *
   * @param name
   */
  getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }

  /**
   *
   */
  getMethod(): string {
    return "GET";
  }

  /**
   *
   */
  getPath(): string {
    return "/api/test";
  }

  /**
   *
   */
  getUrl(): string {
    return "https://example.com/api/test";
  }

  /**
   *
   */
  getAcceptHeader(): string {
    return "application/json";
  }

  /**
   *
   */
  getUserAgent(): string {
    return "TestClient/1.0";
  }

  /**
   *
   * @param name
   * @param value
   */
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
}

describe("x402HTTPResourceServer", () => {
  let ResourceServer: x402ResourceServer;
  let mockFacilitator: MockFacilitatorClient;
  let mockScheme: MockSchemeNetworkServer;

  beforeEach(async () => {
    mockFacilitator = new MockFacilitatorClient(
      buildSupportedResponse({
        kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" as Network }],
      }),
      buildVerifyResponse({ isValid: true }),
    );

    ResourceServer = new x402ResourceServer(mockFacilitator);

    mockScheme = new MockSchemeNetworkServer("exact", {
      amount: "1000000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      extra: {},
    });

    ResourceServer.register("eip155:8453" as Network, mockScheme);
    await ResourceServer.initialize();
  });

  describe("Construction", () => {
    it("should accept ResourceServer and routes via composition", () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      expect(httpServer).toBeDefined();
    });

    it("should compile single route config", () => {
      const singleRoute = {
        accepts: {
          scheme: "exact",
          payTo: "0xabc",
          price: 1.0 as Price,
          network: "eip155:8453" as Network,
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, singleRoute);

      expect(httpServer).toBeDefined();
    });

    it("should compile multiple route configs", () => {
      const routes = {
        "GET /api/route1": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: 1.0 as Price,
            network: "eip155:8453" as Network,
          },
        },
        "POST /api/route2": {
          accepts: {
            scheme: "exact",
            payTo: "0xdef",
            price: 2.0 as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      expect(httpServer).toBeDefined();
    });
  });

  describe("Dynamic pricing", () => {
    it("should resolve dynamic price function", async () => {
      let contextReceived: HTTPRequestContext | null = null;

      const routes = {
        "/api/dynamic": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: async (context: HTTPRequestContext) => {
              contextReceived = context;
              return "$5.00" as Price;
            },
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/dynamic",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(contextReceived).toBeDefined();
      expect((contextReceived as HTTPRequestContext | null)?.path).toBe("/api/dynamic");
      expect(result.type).toBe("payment-error"); // No payment provided
    });

    it("should use static price if not a function", async () => {
      const routes = {
        "/api/static": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/static",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error");
    });

    it("should have access to request headers in dynamic price", async () => {
      let headerValue: string | undefined;

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: async (context: HTTPRequestContext) => {
              headerValue = context.adapter.getHeader("x-api-key");
              return "$1.00" as Price;
            },
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter({ "x-api-key": "secret123" });
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/test",
        method: "GET",
      };

      await httpServer.processHTTPRequest(context);

      expect(headerValue).toBe("secret123");
    });
  });

  describe("Dynamic payTo", () => {
    it("should resolve dynamic payTo function", async () => {
      let contextReceived: HTTPRequestContext | null = null;

      const routes = {
        "/api/dynamic": {
          accepts: {
            scheme: "exact",
            payTo: async (context: HTTPRequestContext) => {
              contextReceived = context;
              return "0xdynamic";
            },
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/dynamic",
        method: "GET",
      };

      await httpServer.processHTTPRequest(context);

      expect(contextReceived).toBeDefined();
      expect((contextReceived as HTTPRequestContext | null)?.path).toBe("/api/dynamic");
    });

    it("should use static payTo if not a function", async () => {
      const routes = {
        "/api/static": {
          accepts: {
            scheme: "exact",
            payTo: "0xstatic",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/static",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error");
    });
  });

  describe("Route matching", () => {
    it("should match exact path", async () => {
      const routes = {
        "/api/exact": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/exact",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error"); // Route matched, no payment
    });

    it("should match wildcard paths", async () => {
      const routes = {
        "/api/*": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/anything",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error"); // Route matched
    });

    it("should match Express-style :param dynamic routes", async () => {
      const routes = {
        "/api/chapters/:seriesId/:chapterId": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/chapters/abc123/chapter-7",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error"); // Route matched
    });

    it("should match Express-style :param with HTTP method prefix", async () => {
      const routes = {
        "GET /api/users/:id": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/users/42",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error"); // Route matched
    });

    it("should not match :param against paths with extra segments", async () => {
      const routes = {
        "/api/users/:id": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/users/42/posts",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("no-payment-required");
    });

    it("should return no-payment-required for unmatched routes", async () => {
      const routes = {
        "/api/protected": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/public", // Different path
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("no-payment-required");
    });

    it("should match HTTP methods", async () => {
      const routes = {
        "POST /api/create": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      adapter.getMethod = () => "POST";

      const context: HTTPRequestContext = {
        adapter,
        path: "/api/create",
        method: "POST",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error"); // Route matched
    });

    it("should not match wrong HTTP method", async () => {
      const routes = {
        "POST /api/create": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/create",
        method: "GET", // Wrong method
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("no-payment-required");
    });

    it.each([
      [
        "method-less route",
        {
          "/api/protected": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        },
      ],
      [
        "single route config",
        {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      ],
    ])("should not require payment for an OPTIONS preflight on a %s", async (_name, routes) => {
      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      adapter.getMethod = () => "OPTIONS";
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/protected",
        method: "OPTIONS",
      };

      expect(httpServer.requiresPayment(context)).toBe(false);
      const result = await httpServer.processHTTPRequest(context);
      expect(result.type).toBe("no-payment-required");
      expect(httpServer.requiresPayment({ ...context, method: "GET" })).toBe(true);
    });

    it("should match an explicit OPTIONS route", async () => {
      const routes = {
        "OPTIONS /api/protected": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      adapter.getMethod = () => "OPTIONS";
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/protected",
        method: "OPTIONS",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error");
    });

    describe("malformed percent-encoding", () => {
      it("should require payment for path with trailing malformed %", async () => {
        const routes = {
          "/paywall/[param]": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/paywall/test%",
          method: "GET",
        };

        const result = await httpServer.processHTTPRequest(context);
        expect(result.type).toBe("payment-error");
      });

      it("should require payment for path with malformed %c0 sequence", async () => {
        const routes = {
          "/api/*": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/api/resource%c0",
          method: "GET",
        };

        const result = await httpServer.processHTTPRequest(context);
        expect(result.type).toBe("payment-error");
      });

      it("should require payment for path with multiple malformed sequences", async () => {
        const routes = {
          "/protected/*": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/protected/data%c0%c1%",
          method: "GET",
        };

        const result = await httpServer.processHTTPRequest(context);
        expect(result.type).toBe("payment-error");
      });

      it("should correctly identify requiresPayment for malformed paths", async () => {
        const routes = {
          "/paywall/[id]": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/paywall/test%",
          method: "GET",
        };

        expect(httpServer.requiresPayment(context)).toBe(true);
      });
    });

    describe("encoded path separators", () => {
      it("should require payment when an encoded slash hides inside a :param segment", async () => {
        const routes = {
          "/api/report/:id": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/api/report/a%2Fb",
          method: "GET",
        };

        const result = await httpServer.processHTTPRequest(context);

        expect(result.type).toBe("payment-error");
      });

      it("should require payment for lowercase %2f as well", async () => {
        const routes = {
          "/api/report/:id": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/api/report/a%2fb",
          method: "GET",
        };

        const result = await httpServer.processHTTPRequest(context);

        expect(result.type).toBe("payment-error");
      });

      it.each([
        ["uppercase %5C", "/api/report/a%5Cb"],
        ["lowercase %5c", "/api/report/a%5cb"],
      ])(
        "should require payment when an encoded backslash hides inside a :param segment (%s)",
        async (_, path) => {
          const routes = {
            "/api/report/:id": {
              accepts: {
                scheme: "exact",
                payTo: "0xabc",
                price: "$1.00" as Price,
                network: "eip155:8453" as Network,
              },
            },
          };

          const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

          const adapter = new MockHTTPAdapter();
          const context: HTTPRequestContext = {
            adapter,
            path,
            method: "GET",
          };

          const result = await httpServer.processHTTPRequest(context);

          expect(result.type).toBe("payment-error");
        },
      );

      // Express hands over the escaped path, Hono an already-decoded one, so a
      // backslash can arrive raw or as %5C. Neither may be folded into a "/".
      it.each([
        ["raw backslash", "/api/report/a\\b"],
        ["raw backslash, multiple", "/api/report/a\\b\\c"],
        ["raw backslash after a decoded escape", "/api/report/a%41\\b"],
      ])("should require payment when a :param segment contains a %s", async (_, path) => {
        const routes = {
          "/api/report/:id": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path,
          method: "GET",
        };

        expect(httpServer.requiresPayment(context)).toBe(true);

        const result = await httpServer.processHTTPRequest(context);
        expect(result.type).toBe("payment-error");
      });

      it("should still decode non-separator percent-escapes for non-ASCII route patterns", async () => {
        const routes = {
          "/api/categoría/:id": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/api/categor%C3%ADa/42",
          method: "GET",
        };

        const result = await httpServer.processHTTPRequest(context);

        expect(result.type).toBe("payment-error");
      });
    });

    describe("trailing wildcard prefix", () => {
      const routes = {
        "GET /api/premium/*": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      it.each([
        ["/api/premium/abc", true],
        ["/api/premium/", true],
        ["/api/premium", true],
        ["/api/premium/a/b/c", true],
        ["/api/premiumx", false],
        ["/api/other", false],
      ])("requiresPayment(%s) === %s", (path, expected) => {
        const httpServer = new x402HTTPResourceServer(ResourceServer, routes);
        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path,
          method: "GET",
        };

        expect(httpServer.requiresPayment(context)).toBe(expected);
      });

      it("should require payment when :id contains double-encoded %252F", async () => {
        const paramRoutes = {
          "/api/report/:id": {
            accepts: {
              scheme: "exact",
              payTo: "0xabc",
              price: "$1.00" as Price,
              network: "eip155:8453" as Network,
            },
          },
        };

        const httpServer = new x402HTTPResourceServer(ResourceServer, paramRoutes);

        const adapter = new MockHTTPAdapter();
        const context: HTTPRequestContext = {
          adapter,
          path: "/api/report/a%252Fb",
          method: "GET",
        };

        expect(httpServer.requiresPayment(context)).toBe(true);
      });
    });

    describe("percent-encoded line terminators (CAT f2e83cec)", () => {
      // Without dotAll, "." (from a "*" wildcard) can't match a decoded LineTerminator.
      it.each([
        ["U+2028 LINE SEPARATOR", "/api/premium/report%E2%80%A8"],
        ["U+2029 PARAGRAPH SEPARATOR", "/api/premium/report%E2%80%A9"],
        ["LF", "/api/premium/report%0A"],
        ["CR", "/api/premium/report%0D"],
      ])(
        "should require payment when the wildcard tail contains an encoded %s",
        async (_, path) => {
          const routes = {
            "/api/premium/*": {
              accepts: {
                scheme: "exact",
                payTo: "0xabc",
                price: "$1.00" as Price,
                network: "eip155:8453" as Network,
              },
            },
          };

          const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

          const adapter = new MockHTTPAdapter();
          const context: HTTPRequestContext = {
            adapter,
            path,
            method: "GET",
          };

          expect(httpServer.requiresPayment(context)).toBe(true);

          const result = await httpServer.processHTTPRequest(context);
          expect(result.type).toBe("payment-error");
        },
      );
    });
  });

  describe("Payment processing", () => {
    it("should return payment-error if no payment provided", async () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/test",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error");
      if (result.type === "payment-error") {
        expect(result.response.status).toBe(402);
        expect(result.response.headers["PAYMENT-REQUIRED"]).toBeDefined();
        expect(result.response.headers["Cache-Control"]).toBe("no-store");
      }
    });

    it("should include bazaar service metadata on PaymentRequired.resource", async () => {
      const routes = {
        "/api/weather": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
          description: "Weather data",
          mimeType: "application/json",
          serviceName: "Weather API",
          tags: ["weather", "api"],
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);
      const adapter = new MockHTTPAdapter();
      const result = await httpServer.processHTTPRequest({
        adapter,
        path: "/api/weather",
        method: "GET",
      });

      expect(result.type).toBe("payment-error");
      if (result.type !== "payment-error") {
        throw new Error("Expected payment-error");
      }

      const { decodePaymentRequiredHeader } = await import("../../../src/http");
      const paymentRequired = decodePaymentRequiredHeader(
        result.response.headers["PAYMENT-REQUIRED"],
      );
      expect(paymentRequired.resource.serviceName).toBe("Weather API");
      expect(paymentRequired.resource.tags).toEqual(["weather", "api"]);
    });

    it("returns the verified payment with the facilitator-reported payer", async () => {
      mockFacilitator.setVerifyResponse(buildVerifyResponse({ isValid: true, payer: "0xpayer" }));

      const httpServer = new x402HTTPResourceServer(ResourceServer, {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      });
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        payTo: "0xabc",
        amount: "1000000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        maxTimeoutSeconds: 300,
        extra: {},
      });
      const payload = buildPaymentPayload({ accepted: requirements });
      const { encodePaymentSignatureHeader } = await import("../../../src/http");

      const result = await httpServer.processHTTPRequest({
        adapter: new MockHTTPAdapter({
          "payment-signature": encodePaymentSignatureHeader(payload),
        }),
        path: "/api/test",
        method: "GET",
      });

      expect(result).toMatchObject({
        type: "payment-verified",
        paymentPayload: payload,
        paymentRequirements: requirements,
        payer: "0xpayer",
      });
    });

    it("should return 412 Precondition Failed for permit2_allowance_required error", async () => {
      // Override mock to simulate permit2 allowance required error
      mockFacilitator.setVerifyResponse({
        isValid: false,
        invalidReason: "permit2_allowance_required",
      });

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      // Build requirements that match the route exactly (including amount/asset from mock scheme)
      const matchingRequirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        payTo: "0xabc",
        amount: "1000000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        maxTimeoutSeconds: 300,
        extra: {},
      });

      // Create payment payload with matching requirements
      const payload = buildPaymentPayload({
        accepted: matchingRequirements,
      });

      // Use proper encoding for payment header
      const { encodePaymentSignatureHeader } = await import("../../../src/http");
      const paymentHeader = encodePaymentSignatureHeader(payload);

      const adapter = new MockHTTPAdapter({
        "payment-signature": paymentHeader,
      });

      const context: HTTPRequestContext = {
        adapter,
        path: "/api/test",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      // Verify that the mock was called
      expect(mockFacilitator.verifyCalls.length).toBe(1);

      expect(result.type).toBe("payment-error");
      if (result.type === "payment-error") {
        // Should return 412 for permit2_allowance_required
        expect(result.response.status).toBe(412);
        expect(result.response.headers["PAYMENT-REQUIRED"]).toBeDefined();
        expect(result.response.headers["Cache-Control"]).toBe("no-store");
      }
    });

    it("threads the failed payment payload into 402 response enrichment", async () => {
      mockFacilitator.setVerifyResponse(
        buildVerifyResponse({ isValid: false, invalidReason: "stale_state" }),
      );
      const scheme = mockScheme as MockSchemeNetworkServer & {
        enrichPaymentRequiredResponse: NonNullable<
          import("../../../src/types").SchemeNetworkServer["enrichPaymentRequiredResponse"]
        >;
      };
      let sawFailedPayload = false;
      scheme.enrichPaymentRequiredResponse = async ctx => {
        if (ctx.error !== "stale_state") {
          return;
        }
        sawFailedPayload = ctx.paymentPayload?.payload.signature === "test_signature";
        ctx.requirements[0].extra.ChannelState = { channelId: "0x123" };
      };

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };
      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);
      const matchingRequirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        payTo: "0xabc",
        amount: "1000000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        maxTimeoutSeconds: 300,
        extra: {},
      });
      const payload = buildPaymentPayload({ accepted: matchingRequirements });
      const { decodePaymentRequiredHeader, encodePaymentSignatureHeader } = await import(
        "../../../src/http"
      );
      const adapter = new MockHTTPAdapter({
        "payment-signature": encodePaymentSignatureHeader(payload),
      });

      const result = await httpServer.processHTTPRequest({
        adapter,
        path: "/api/test",
        method: "GET",
      });

      expect(result.type).toBe("payment-error");
      if (result.type === "payment-error") {
        const paymentRequired = decodePaymentRequiredHeader(
          result.response.headers["PAYMENT-REQUIRED"],
        );
        expect(sawFailedPayload).toBe(true);
        expect(paymentRequired.accepts[0].extra.ChannelState).toEqual({ channelId: "0x123" });
      }
    });

    it("should delegate verification to resource service", async () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      // Create valid payment header
      const adapter = new MockHTTPAdapter({
        "payment-signature": "valid_payment_signature",
      });

      const context: HTTPRequestContext = {
        adapter,
        path: "/api/test",
        method: "GET",
      };

      // This would normally fail because we don't have a real payment,
      // but it shows delegation happens
      await httpServer.processHTTPRequest(context);

      // Verification was attempted (may fail on decoding, but that's ok for this test)
    });
  });

  describe("Settlement processing", () => {
    it("should return success with headers on successful settlement", async () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await httpServer.processSettlement(payload, requirements);

      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.headers["PAYMENT-RESPONSE"]).toBeDefined();
        expect(result.headers["Cache-Control"]).toBeUndefined();
      }
      expect(mockFacilitator.settleCalls.length).toBe(1);
    });

    it("should return failure when settlement fails", async () => {
      const landedTxHash = `0x${"cd".repeat(32)}`;
      // A failed settle that still carries the post-broadcast receipt (e.g. a landed
      // deposit whose voucher commit failed) must keep it on the wire.
      mockFacilitator.settle = async () => ({
        success: false,
        errorReason: "Insufficient funds",
        transaction: landedTxHash,
        amount: "1000000",
        extra: { channelId: "0xchannel" },
        network: "eip155:8453" as Network,
      });

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await httpServer.processSettlement(payload, requirements);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorReason).toBe("Insufficient funds");
        expect(result.headers).toBeDefined();
        expect(result.headers["PAYMENT-RESPONSE"]).toBeDefined();
        expect(result.response.headers["Cache-Control"]).toBe("no-store");
        const decoded = decodePaymentResponseHeader(result.headers["PAYMENT-RESPONSE"]);
        expect(decoded.success).toBe(false);
        expect(decoded.transaction).toBe(landedTxHash);
        expect(decoded.amount).toBe("1000000");
        expect(decoded.extra?.channelId).toBe("0xchannel");
        expect(result.transaction).toBe(landedTxHash);
      }
    });

    it("preserves beforeSettle abort extra in PAYMENT-RESPONSE", async () => {
      ResourceServer.onBeforeSettle(async () => ({
        abort: true,
        reason: "charge_not_revertible",
        message: "state advanced",
        extra: { channelState: { chargedCumulativeAmount: "3000" } },
      }));

      const httpServer = new x402HTTPResourceServer(ResourceServer, {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      });

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
      });

      const result = await httpServer.processSettlement(payload, requirements);

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorReason).toBe("charge_not_revertible");
        const decoded = decodePaymentResponseHeader(result.headers["PAYMENT-RESPONSE"]);
        expect(decoded.extra).toEqual({ channelState: { chargedCumulativeAmount: "3000" } });
      }
    });

    it("keeps the onchain receipt when an afterSettle abort fails the settle closed", async () => {
      mockFacilitator.settle = async () => ({
        success: true,
        transaction: "0xdeposit",
        network: "eip155:8453" as Network,
        payer: "0xpayer",
        amount: "1000000",
        extra: { channelState: "kept" },
      });
      ResourceServer.onAfterSettle(async () => {
        throw new AfterSettleAbortError("voucher_store_unavailable", "store down");
      });

      const httpServer = new x402HTTPResourceServer(ResourceServer, {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      });

      const result = await httpServer.processSettlement(
        buildPaymentPayload(),
        buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.response.status).toBe(402);
      const decoded = decodePaymentResponseHeader(result.headers["PAYMENT-RESPONSE"]);
      expect(decoded.success).toBe(false);
      expect(decoded.errorReason).toBe("voucher_store_unavailable");
      expect(decoded.transaction).toBe("0xdeposit");
      expect(decoded.amount).toBe("1000000");
      expect(decoded.extra?.channelState).toBe("kept");
    });

    it("keeps the receipt of a failed settle response returned by the facilitator", async () => {
      const reason = "invalid_batch_settlement_evm_voucher_store_unavailable";
      mockFacilitator.settle = async () => ({
        success: false,
        errorReason: reason,
        transaction: "0xdeposit",
        network: "eip155:8453" as Network,
        payer: "0xpayer",
        amount: "1000000",
        extra: { channelState: "kept" },
      });

      const httpServer = new x402HTTPResourceServer(ResourceServer, {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      });

      const result = await httpServer.processSettlement(
        buildPaymentPayload(),
        buildPaymentRequirements({ scheme: "exact", network: "eip155:8453" as Network }),
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.response.status).toBe(402);
      expect(result.transaction).toBe("0xdeposit");
      const decoded = decodePaymentResponseHeader(result.headers["PAYMENT-RESPONSE"]);
      expect(decoded.success).toBe(false);
      expect(decoded.errorReason).toBe(reason);
      expect(decoded.transaction).toBe("0xdeposit");
      expect(decoded.amount).toBe("1000000");
      expect(decoded.extra?.channelState).toBe("kept");
    });

    it("should forward explicit settlementOverrides to settlePayment", async () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      const result = await httpServer.processSettlement(
        payload,
        requirements,
        undefined,
        undefined,
        { amount: "500000" },
      );

      expect(result.success).toBe(true);
      // Verify the facilitator received the overridden amount
      expect(mockFacilitator.settleCalls[0].requirements.amount).toBe("500000");
    });

    it("should extract overrides from responseHeaders in transport context", async () => {
      const { SETTLEMENT_OVERRIDES_HEADER } = await import(
        "../../../src/http/x402HTTPResourceServer"
      );

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      const result = await httpServer.processSettlement(payload, requirements, undefined, {
        request: {
          adapter: new MockHTTPAdapter(),
          path: "/api/test",
          method: "GET",
        },
        responseHeaders: {
          [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount: "300000" }),
        },
      });

      expect(result.success).toBe(true);
      expect(mockFacilitator.settleCalls[0].requirements.amount).toBe("300000");
    });

    it("should ignore malformed overrides header gracefully", async () => {
      const { SETTLEMENT_OVERRIDES_HEADER } = await import(
        "../../../src/http/x402HTTPResourceServer"
      );

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      const result = await httpServer.processSettlement(payload, requirements, undefined, {
        request: {
          adapter: new MockHTTPAdapter(),
          path: "/api/test",
          method: "GET",
        },
        responseHeaders: {
          [SETTLEMENT_OVERRIDES_HEADER]: "not-valid-json{{{",
        },
      });

      // Should succeed with original amount (malformed header is ignored)
      expect(result.success).toBe(true);
      expect(mockFacilitator.settleCalls[0].requirements.amount).toBe("1000000");
    });

    it("should prefer explicit overrides over header overrides", async () => {
      const { SETTLEMENT_OVERRIDES_HEADER } = await import(
        "../../../src/http/x402HTTPResourceServer"
      );

      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const payload = buildPaymentPayload();
      const requirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        amount: "1000000",
      });

      const result = await httpServer.processSettlement(
        payload,
        requirements,
        undefined,
        {
          request: {
            adapter: new MockHTTPAdapter(),
            path: "/api/test",
            method: "GET",
          },
          responseHeaders: {
            [SETTLEMENT_OVERRIDES_HEADER]: JSON.stringify({ amount: "999999" }),
          },
        },
        { amount: "100000" }, // explicit takes precedence
      );

      expect(result.success).toBe(true);
      expect(mockFacilitator.settleCalls[0].requirements.amount).toBe("100000");
    });
  });

  describe("Fallback paywall HTML", () => {
    /**
     * Render the fallback paywall HTML for a request whose URL contains the
     * given attacker-controlled tail. Returns the raw response body string.
     *
     * @param attackerTail - Attacker-controlled portion of the URL/query string
     * @param appName - Optional appName from paywall config (developer-controlled,
     *   but treated as untrusted in multi-tenant deployments).
     * @returns The HTML body returned by the fallback paywall
     */
    async function renderFallbackPaywallFor(
      attackerTail: string,
      appName?: string,
    ): Promise<string> {
      const routes = {
        "/api/protected": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      adapter.getAcceptHeader = () => "text/html,application/xhtml+xml";
      adapter.getUserAgent = () => "Mozilla/5.0";
      adapter.getUrl = () => `https://example.com/api/protected${attackerTail}`;

      const context: HTTPRequestContext = {
        adapter,
        path: "/api/protected",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(
        context,
        appName !== undefined ? { appName } : undefined,
      );
      if (result.type !== "payment-error" || !result.response.isHtml) {
        throw new Error(`expected HTML payment-error, got ${JSON.stringify(result)}`);
      }
      return String(result.response.body);
    }

    it("does not reflect any portion of the request URL into the HTML", async () => {
      const html = await renderFallbackPaywallFor(
        "?token=ATTACKER_SENTINEL_8a7b6c&x='%3Cscript%3Ealert(1)%3C/script%3E",
      );

      expect(html).not.toContain("ATTACKER_SENTINEL_8a7b6c");
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("alert(1)");
      expect(html).not.toMatch(/'\s*onfocus/i);
    }, 15000);

    it("does not reflect paywallConfig.appName into the HTML", async () => {
      const html = await renderFallbackPaywallFor("", "TENANT_SENTINEL_x9y8z7\"' onerror=alert(1)");

      expect(html).not.toContain("TENANT_SENTINEL_x9y8z7");
      expect(html).not.toContain("onerror=alert");
    });

    it("does not emit a data-requirements attribute (no JSON reflection surface)", async () => {
      const html = await renderFallbackPaywallFor("?q=anything");

      expect(html).not.toContain("data-requirements");
    });

    it("still tells the developer to install @x402/paywall", async () => {
      const html = await renderFallbackPaywallFor("");

      expect(html).toContain("@x402/paywall");
      expect(html).toMatch(/Payment Required/);
    });
  });

  describe("Browser detection", () => {
    it("should detect web browser from accept header and user agent", async () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      adapter.getAcceptHeader = () => "text/html,application/xhtml+xml";
      adapter.getUserAgent = () => "Mozilla/5.0 (Windows NT 10.0; Win64; x64)";

      const context: HTTPRequestContext = {
        adapter,
        path: "/api/test",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(result.type).toBe("payment-error");
      if (result.type !== "payment-error") {
        throw new Error("Expected payment-error result");
      }
      expect(result.response.isHtml).toBe(true);
      expect(result.response.headers["PAYMENT-REQUIRED"]).toBeDefined();
    });

    it("should bypass the resource handler when an AfterVerifyHook returns skipHandler", async () => {
      mockFacilitator.setVerifyResponse({
        isValid: true,
        payer: "0xpayer",
      });

      ResourceServer.onAfterVerify(async () => ({
        skipHandler: true,
        response: {
          contentType: "application/json",
          body: { message: "Refund acknowledged" },
        },
      }));

      const routes = {
        "/api/refund": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const matchingRequirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        payTo: "0xabc",
        amount: "1000000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        maxTimeoutSeconds: 300,
        extra: {},
      });
      const payload = buildPaymentPayload({ accepted: matchingRequirements });
      const { encodePaymentSignatureHeader } = await import("../../../src/http");
      const paymentHeader = encodePaymentSignatureHeader(payload);

      const adapter = new MockHTTPAdapter({ "payment-signature": paymentHeader });
      const context: HTTPRequestContext = {
        adapter,
        path: "/api/refund",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      expect(mockFacilitator.verifyCalls.length).toBe(1);
      expect(mockFacilitator.settleCalls.length).toBe(1);

      expect(result.type).toBe("payment-error");
      if (result.type === "payment-error") {
        expect(result.response.status).toBe(200);
        expect(result.response.headers["PAYMENT-RESPONSE"]).toBeDefined();
        expect(result.response.headers["Cache-Control"]).toBe("private");
        expect(result.response.body).toEqual({ message: "Refund acknowledged" });
      }
    });

    it("settles a skipHandler payment before the handler under the upfront flow", async () => {
      ResourceServer.register(
        "eip155:8453" as Network,
        Object.assign(
          new MockSchemeNetworkServer("exact", {
            amount: "1000000",
            asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
            extra: {},
          }),
          { paymentFlows: { default: { supported: ["upfront"], default: "upfront" } } },
        ),
      );
      await ResourceServer.initialize();

      const settlePhases: string[] = [];
      ResourceServer.onBeforeVerify(async () => ({ requireVerify: true }))
        .onAfterVerify(async () => ({
          skipHandler: true,
          response: { contentType: "application/json", body: { message: "Refund acknowledged" } },
        }))
        .onBeforeSettle(async context => {
          settlePhases.push(context.phase);
        });

      const httpServer = new x402HTTPResourceServer(ResourceServer, {
        "/api/refund": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      });

      const matchingRequirements = buildPaymentRequirements({
        scheme: "exact",
        network: "eip155:8453" as Network,
        payTo: "0xabc",
        amount: "1000000",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        maxTimeoutSeconds: 300,
        extra: { paymentFlow: "upfront" },
      });
      const payload = buildPaymentPayload({ accepted: matchingRequirements });
      const adapter = new MockHTTPAdapter({
        "payment-signature": encodePaymentSignatureHeader(payload),
      });

      const result = await httpServer.processHTTPRequest({
        adapter,
        path: "/api/refund",
        method: "GET",
      });

      expect(mockFacilitator.verifyCalls.length).toBe(1);
      expect(mockFacilitator.settleCalls.length).toBe(1);
      expect(settlePhases).toEqual(["before-handler"]);
      expect(result.type).toBe("payment-error");
      if (result.type === "payment-error") {
        expect(result.response.status).toBe(200);
        expect(result.response.headers["PAYMENT-RESPONSE"]).toBeDefined();
        expect(result.response.body).toEqual({ message: "Refund acknowledged" });
      }
    });

    it("should not treat API clients as browsers", async () => {
      const routes = {
        "/api/test": {
          accepts: {
            scheme: "exact",
            payTo: "0xabc",
            price: "$1.00" as Price,
            network: "eip155:8453" as Network,
          },
        },
      };

      const httpServer = new x402HTTPResourceServer(ResourceServer, routes);

      const adapter = new MockHTTPAdapter();
      adapter.getAcceptHeader = () => "application/json";
      adapter.getUserAgent = () => "TestClient/1.0";

      const context: HTTPRequestContext = {
        adapter,
        path: "/api/test",
        method: "GET",
      };

      const result = await httpServer.processHTTPRequest(context);

      // Should return JSON response for API clients
      if (result.type === "payment-error") {
        expect(result.response.isHtml).toBeFalsy();
      }
    });
  });

  describe("withPrivateCacheControl", () => {
    it("returns private when no existing header is set", () => {
      expect(withPrivateCacheControl(null)).toBe("private");
      expect(withPrivateCacheControl("")).toBe("private");
    });

    it("appends private to existing directives", () => {
      expect(withPrivateCacheControl("max-age=60")).toBe("max-age=60, private");
    });

    it("is idempotent when private is already present", () => {
      expect(withPrivateCacheControl("max-age=60, private")).toBe("max-age=60, private");
      expect(withPrivateCacheControl("private")).toBe("private");
    });

    it("detects private case-insensitively", () => {
      expect(withPrivateCacheControl("max-age=60, Private")).toBe("max-age=60, Private");
    });
  });
});
