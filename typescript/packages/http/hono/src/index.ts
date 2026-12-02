import {
  HTTPRequestContext,
  InitializedHTTPResourceServer,
  PaywallConfig,
  PaywallProvider,
  ServerInitState,
  x402HTTPResourceServer,
  x402ResourceServer,
  RoutesConfig,
  FacilitatorClient,
  FacilitatorResponseError,
  getFacilitatorResponseError,
  prepareHttpServer,
  SETTLEMENT_OVERRIDES_HEADER,
  SettlementOverrides,
  checkIfBazaarNeeded,
  withPrivateCacheControl,
} from "@x402/core/server";
import { SchemeNetworkServer, Network } from "@x402/core/types";
import { Context, MiddlewareHandler } from "hono";
import { basePath } from "hono/route";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { HonoAdapter } from "./adapter";

/**
 * Set settlement overrides on the response for partial settlement.
 * The middleware will extract these before settlement and strip the header from the client response.
 *
 * @param c - Hono context
 * @param overrides - Settlement overrides (e.g., { amount: "500" } for partial settlement)
 */
export function setSettlementOverrides(c: Context, overrides: SettlementOverrides): void {
  c.header(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify(overrides));
}

/**
 * Configuration for registering a payment scheme with a specific network
 */
export interface SchemeRegistration {
  /**
   * The network identifier (e.g., 'eip155:84532', 'solana:mainnet')
   */
  network: Network;

  /**
   * The scheme server implementation for this network
   */
  server: SchemeNetworkServer;
}

/**
 * Builds a normalized 502 response for facilitator boundary failures.
 *
 * @param c - The current Hono context
 * @param error - The facilitator response error to surface
 * @returns A JSON 502 response
 */
function facilitatorErrorResponse(c: Context, error: FacilitatorResponseError): Response {
  return c.json({ error: error.message }, 502);
}

/**
 * Logs an unexpected error and builds a generic 500 without leaking internals.
 *
 * @param c - The current Hono context
 * @param error - The unexpected error
 * @returns A JSON 500 response
 */
function internalErrorResponse(c: Context, error: unknown): Response {
  console.error(error);
  return c.json({ error: "Internal Server Error" }, 500);
}

/**
 * Decode `c.req.path` and strip the Hono `basePath` mount prefix.
 *
 * @param c - Hono context
 * @returns Decoded path relative to the app mount
 */
function decodedRoutePath(c: Context): string {
  let path: string;
  try {
    path = decodeURIComponent(c.req.path);
  } catch {
    path = c.req.path;
  }
  let rootPath = "";
  try {
    rootPath = basePath(c);
  } catch {
    return path;
  }
  if (!rootPath || rootPath === "/" || !path.startsWith(rootPath)) {
    return path;
  }
  if (path === rootPath) {
    return "";
  }
  if (path[rootPath.length] === "/") {
    return path.slice(rootPath.length);
  }
  return path;
}

/**
 * Hono payment middleware for x402 protocol (direct HTTP server instance).
 *
 * Use this when you need to configure HTTP-level hooks.
 *
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Hono middleware handler
 *
 * @example
 * ```typescript
 * import { paymentMiddlewareFromHTTPServer, x402ResourceServer, x402HTTPResourceServer } from "@x402/hono";
 *
 * const resourceServer = new x402ResourceServer(facilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * const httpServer = new x402HTTPResourceServer(resourceServer, routes)
 *   .onProtectedRequest(requestHook);
 *
 * app.use(paymentMiddlewareFromHTTPServer(httpServer));
 * ```
 */
export function paymentMiddlewareFromHTTPServer(
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: true,
): MiddlewareHandler;
export function paymentMiddlewareFromHTTPServer(
  httpServer: InitializedHTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): MiddlewareHandler;
/**
 * Hono payment middleware for x402 protocol (direct HTTP server instance).
 *
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Hono middleware handler
 */
export function paymentMiddlewareFromHTTPServer(
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): MiddlewareHandler {
  const { init: initializeHttpServer } = syncFacilitatorOnStart
    ? prepareHttpServer(httpServer, paywall, true)
    : prepareHttpServer(httpServer as InitializedHTTPResourceServer, paywall, false);

  let bazaarPromise: Promise<void> | null = null;
  if (checkIfBazaarNeeded(httpServer.routes)) {
    if (!httpServer.server.hasExtension("bazaar")) {
      bazaarPromise = import("@x402/extensions/bazaar").then(
        ({ bazaarResourceServerExtension }) => {
          httpServer.server.registerExtension(bazaarResourceServerExtension);
        },
      );
    }
    bazaarPromise = (bazaarPromise ?? Promise.resolve())
      .then(() => import("@x402/extensions/bazaar"))
      .then(({ validateBazaarRouteExtensions }) => {
        validateBazaarRouteExtensions(httpServer.routes);
      })
      .catch(err => {
        console.error("Failed to load bazaar extension:", err);
      });
  }

  return async (c: Context, next: () => Promise<void>) => {
    // Create adapter and context
    const adapter = new HonoAdapter(c);
    const path = c.req.path;
    const context: HTTPRequestContext = {
      adapter,
      path,
      decodedPath: decodedRoutePath(c),
      method: c.req.method,
      paymentHeader: adapter.getHeader("payment-signature") || adapter.getHeader("x-payment"),
    };

    // Check if route requires payment before initializing facilitator
    if (!httpServer.requiresPayment(context)) {
      return next();
    }

    // Only initialize when processing a protected route
    let readyServer: InitializedHTTPResourceServer;
    try {
      readyServer = await initializeHttpServer();
    } catch (error) {
      const facilitatorError = getFacilitatorResponseError(error);
      if (facilitatorError) {
        return facilitatorErrorResponse(c, facilitatorError);
      }
      return internalErrorResponse(c, error);
    }

    // Await bazaar extension loading if needed
    if (bazaarPromise) {
      await bazaarPromise;
      bazaarPromise = null;
    }

    // Process payment requirement check
    let result: Awaited<ReturnType<InitializedHTTPResourceServer["processHTTPRequest"]>>;
    try {
      result = await readyServer.processHTTPRequest(context, paywallConfig);
    } catch (error) {
      if (error instanceof FacilitatorResponseError) {
        return facilitatorErrorResponse(c, error);
      }
      return internalErrorResponse(c, error);
    }

    // Handle the different result types
    switch (result.type) {
      case "no-payment-required":
        // No payment needed, proceed directly to the route handler
        return next();

      case "payment-error":
      case "payment-handled": {
        // Payment required / invalid, or handled without invoking route handler
        const { response } = result;
        Object.entries(response.headers).forEach(([key, value]) => {
          c.header(key, value);
        });
        if (response.isHtml) {
          return c.html(response.body, response.status as ContentfulStatusCode);
        }
        return c.json(response.body || {}, response.status as ContentfulStatusCode);
      }

      case "payment-verified":
        // Payment is valid, need to wrap response for settlement
        const {
          cancellationDispatcher,
          beforeHandlerSettlement,
          paymentPayload,
          paymentRequirements,
          declaredExtensions,
        } = result;

        // Proceed to the next middleware or route handler
        try {
          await next();
        } catch (error) {
          const cancelSettlement = await cancellationDispatcher.cancel({
            reason: "handler_threw",
            error,
          });
          if (!beforeHandlerSettlement && !cancelSettlement) {
            throw error;
          }
          const res = internalErrorResponse(c, error);
          const failureHeaders = httpServer.createFailurePathSettlementHeaders(
            cancelSettlement,
            beforeHandlerSettlement,
            paymentPayload,
            res.headers.get("Cache-Control"),
          );
          if (failureHeaders) {
            Object.entries(failureHeaders).forEach(([key, value]) => {
              res.headers.set(key, value);
            });
          }
          c.res = res;
          return;
        }

        // Get the current response
        let res = c.res;

        // If the response from the protected route is >= 400, do not settle payment
        if (res.status >= 400) {
          const cancelSettlement = await cancellationDispatcher.cancel({
            reason: "handler_failed",
            responseStatus: res.status,
          });
          res.headers.delete(SETTLEMENT_OVERRIDES_HEADER);
          const failureHeaders = httpServer.createFailurePathSettlementHeaders(
            cancelSettlement,
            beforeHandlerSettlement,
            paymentPayload,
            res.headers.get("Cache-Control"),
          );
          if (failureHeaders) {
            Object.entries(failureHeaders).forEach(([key, value]) => {
              res.headers.set(key, value);
            });
          }
          return;
        }

        // Clear the response so we can modify headers
        c.res = undefined;

        try {
          // Get response body for extensions
          const responseBody = Buffer.from(await res.arrayBuffer());

          const responseHeaders: Record<string, string> = {};
          res.headers.forEach((value, key) => {
            responseHeaders[key] = value;
          });

          const settleResult = await readyServer.processSettlement(
            paymentPayload,
            paymentRequirements,
            declaredExtensions,
            { request: context, responseBody, responseHeaders },
            undefined,
            beforeHandlerSettlement,
          );

          if (!settleResult.success) {
            // Settlement failed - do not return the protected resource
            const { response } = settleResult;
            const body = response.isHtml
              ? String(response.body ?? "")
              : JSON.stringify(response.body ?? {});
            res = new Response(body, {
              status: response.status,
              headers: response.headers,
            });
          } else {
            res = new Response(res.body === null ? null : responseBody, {
              status: res.status,
              headers: res.headers,
            });
            res.headers.delete("transfer-encoding");
            // Settlement succeeded - add headers to response
            Object.entries(settleResult.headers).forEach(([key, value]) => {
              res.headers.set(key, value);
            });
            res.headers.set(
              "Cache-Control",
              withPrivateCacheControl(res.headers.get("Cache-Control")),
            );
            res.headers.delete(SETTLEMENT_OVERRIDES_HEADER);
          }
        } catch (error) {
          if (error instanceof FacilitatorResponseError) {
            res = facilitatorErrorResponse(c, error);
            c.res = res;
            return;
          }
          console.error(error);
          // If settlement fails, return an error response
          res = c.json({}, 402);
        }

        // Restore the response (potentially modified with settlement headers)
        c.res = res;
        return;

      default: {
        const exhaustiveCheck: never = result;
        throw new Error(`Unexpected HTTP process result: ${String(exhaustiveCheck)}`);
      }
    }
  };
}

/**
 * Hono payment middleware for x402 protocol (direct server instance).
 *
 * Use this when you want to pass a pre-configured x402ResourceServer instance.
 * This provides more flexibility for testing, custom configuration, and reusing
 * server instances across multiple middlewares.
 *
 * @param routes - Route configurations for protected endpoints
 * @param server - Pre-configured x402ResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Hono middleware handler
 *
 * @example
 * ```typescript
 * import { paymentMiddleware } from "@x402/hono";
 *
 * const server = new x402ResourceServer(myFacilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * app.use(paymentMiddleware(routes, server, paywallConfig));
 * ```
 */
export function paymentMiddleware(
  routes: RoutesConfig,
  server: x402ResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): MiddlewareHandler {
  // Create the x402 HTTP server instance with the resource server
  const httpServer = new x402HTTPResourceServer(server, routes);

  return syncFacilitatorOnStart
    ? paymentMiddlewareFromHTTPServer(httpServer, paywallConfig, paywall, true)
    : paymentMiddlewareFromHTTPServer(
        httpServer as unknown as InitializedHTTPResourceServer,
        paywallConfig,
        paywall,
        false,
      );
}

/**
 * Hono payment middleware for x402 protocol (configuration-based).
 *
 * Use this when you want to quickly set up middleware with simple configuration.
 * This function creates and configures the x402ResourceServer internally.
 *
 * @param routes - Route configurations for protected endpoints
 * @param facilitatorClients - Optional facilitator client(s) for payment processing
 * @param schemes - Optional array of scheme registrations for server-side payment processing
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Hono middleware handler
 *
 * @example
 * ```typescript
 * import { paymentMiddlewareFromConfig } from "@x402/hono";
 *
 * app.use(paymentMiddlewareFromConfig(
 *   routes,
 *   myFacilitatorClient,
 *   [{ network: "eip155:8453", server: evmSchemeServer }],
 *   paywallConfig
 * ));
 * ```
 */
export function paymentMiddlewareFromConfig(
  routes: RoutesConfig,
  facilitatorClients?: FacilitatorClient | FacilitatorClient[],
  schemes?: SchemeRegistration[],
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): MiddlewareHandler {
  const ResourceServer = new x402ResourceServer(facilitatorClients);

  if (schemes) {
    schemes.forEach(({ network, server: schemeServer }) => {
      ResourceServer.register(network, schemeServer);
    });
  }

  // Use the direct paymentMiddleware with the configured server
  // Note: paymentMiddleware handles dynamic bazaar registration
  return paymentMiddleware(routes, ResourceServer, paywallConfig, paywall, syncFacilitatorOnStart);
}

export { x402ResourceServer, x402HTTPResourceServer } from "@x402/core/server";

export type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  PaymentRequiredV2,
  PaymentRequirementsV2,
  PaymentPayloadV2,
  Network,
  SchemeNetworkServer,
} from "@x402/core/types";

export type { PaywallProvider, PaywallConfig, SettlementOverrides } from "@x402/core/server";

export { RouteConfigurationError, SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";

export type { RouteValidationError } from "@x402/core/server";

export { HonoAdapter } from "./adapter";
