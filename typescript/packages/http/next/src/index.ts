import {
  InitializedHTTPResourceServer,
  PaywallConfig,
  PaywallProvider,
  ServerInitState,
  x402ResourceServer,
  x402HTTPResourceServer,
  RoutesConfig,
  FacilitatorClient,
  FacilitatorResponseError,
  checkIfBazaarNeeded,
  SETTLEMENT_OVERRIDES_HEADER,
  SettlementOverrides,
  prepareHttpServer,
} from "@x402/core/server";
import { SchemeNetworkServer, Network } from "@x402/core/types";
import { NextRequest, NextResponse } from "next/server";
import {
  createRequestContext,
  handlePaymentError,
  handleSettlement,
  createFacilitatorErrorResponse,
  createInternalErrorResponse,
  getFacilitatorResponseError,
} from "./utils";

/**
 * Set settlement overrides on the response for partial settlement.
 * `withX402` reads this header before settlement and strips it from the client response.
 *
 * @param res - Next.js `NextResponse` from your route handler
 * @param overrides - Settlement overrides (for example `{ amount: "50%" }` for partial settlement)
 */
export function setSettlementOverrides(res: NextResponse, overrides: SettlementOverrides): void {
  res.headers.set(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify(overrides));
}

const prepareBazaar = (
  httpServer: x402HTTPResourceServer<ServerInitState>,
): Promise<void> | null => {
  if (!checkIfBazaarNeeded(httpServer.routes)) {
    return null;
  }

  return import("@x402/extensions/bazaar")
    .then(({ bazaarResourceServerExtension, validateBazaarRouteExtensions }) => {
      if (!httpServer.server.hasExtension("bazaar")) {
        httpServer.server.registerExtension(bazaarResourceServerExtension);
      }
      validateBazaarRouteExtensions(httpServer.routes);
    })
    .catch((err: unknown) => {
      console.error("Failed to load bazaar extension:", err);
    });
};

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
 * Next.js payment proxy for x402 protocol (direct HTTP server instance).
 *
 * Use this when you need to configure HTTP-level hooks.
 *
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Next.js proxy handler
 *
 * @example
 * ```typescript
 * import { paymentProxyFromHTTPServer, x402ResourceServer, x402HTTPResourceServer } from "@x402/next";
 *
 * const resourceServer = new x402ResourceServer(facilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * const httpServer = new x402HTTPResourceServer(resourceServer, routes)
 *   .onProtectedRequest(requestHook);
 *
 * export const proxy = paymentProxyFromHTTPServer(httpServer);
 * ```
 */
export function paymentProxyFromHTTPServer(
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: true,
): (req: NextRequest) => Promise<NextResponse>;
export function paymentProxyFromHTTPServer(
  httpServer: InitializedHTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (req: NextRequest) => Promise<NextResponse>;
/**
 * Next.js payment proxy for x402 protocol (direct HTTP server instance).
 *
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Next.js proxy handler
 */
export function paymentProxyFromHTTPServer(
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  const { init } = syncFacilitatorOnStart
    ? prepareHttpServer(httpServer, paywall, true)
    : prepareHttpServer(httpServer as InitializedHTTPResourceServer, paywall, false);
  let bazaarPromise = prepareBazaar(httpServer);

  return async (req: NextRequest) => {
    const context = createRequestContext(req);

    // Check if route requires payment before initializing facilitator
    if (!httpServer.requiresPayment(context)) {
      return NextResponse.next();
    }

    let readyServer: InitializedHTTPResourceServer;
    try {
      readyServer = await init();
    } catch (error) {
      const facilitatorError = getFacilitatorResponseError(error);
      if (facilitatorError) {
        return createFacilitatorErrorResponse(facilitatorError);
      }
      return createInternalErrorResponse(error);
    }

    if (bazaarPromise) {
      await bazaarPromise;
      bazaarPromise = null;
    }

    let result: Awaited<ReturnType<InitializedHTTPResourceServer["processHTTPRequest"]>>;
    try {
      result = await readyServer.processHTTPRequest(context, paywallConfig);
    } catch (error) {
      if (error instanceof FacilitatorResponseError) {
        return createFacilitatorErrorResponse(error);
      }
      return createInternalErrorResponse(error);
    }

    switch (result.type) {
      case "no-payment-required":
        return NextResponse.next();

      case "payment-error":
      case "payment-handled":
        return handlePaymentError(result.response);

      case "payment-verified": {
        const nextResponse = NextResponse.next();
        return handleSettlement(
          readyServer,
          nextResponse,
          result.paymentPayload,
          result.paymentRequirements,
          result.declaredExtensions,
          result.cancellationDispatcher,
          context,
          result.beforeHandlerSettlement,
        );
      }

      default: {
        const exhaustiveCheck: never = result;
        throw new Error(`Unexpected HTTP process result: ${String(exhaustiveCheck)}`);
      }
    }
  };
}

/**
 * Next.js payment proxy for x402 protocol (direct server instance).
 *
 * Use this when you want to pass a pre-configured x402ResourceServer instance.
 * This provides more flexibility for testing, custom configuration, and reusing
 * server instances across multiple proxies.
 *
 * @param routes - Route configurations for protected endpoints
 * @param server - Pre-configured x402ResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Next.js proxy handler
 *
 * @example
 * ```typescript
 * import { paymentProxy } from "@x402/next";
 *
 * const server = new x402ResourceServer(myFacilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * export const proxy = paymentProxy(routes, server, paywallConfig);
 * ```
 */
export function paymentProxy(
  routes: RoutesConfig,
  server: x402ResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  const httpServer = new x402HTTPResourceServer(server, routes);

  return syncFacilitatorOnStart
    ? paymentProxyFromHTTPServer(httpServer, paywallConfig, paywall, true)
    : paymentProxyFromHTTPServer(
        httpServer as unknown as InitializedHTTPResourceServer,
        paywallConfig,
        paywall,
        false,
      );
}

/**
 * Next.js payment proxy for x402 protocol (configuration-based).
 *
 * Use this when you want to quickly set up proxy with simple configuration.
 * This function creates and configures the x402ResourceServer internally.
 *
 * @param routes - Route configurations for protected endpoints
 * @param facilitatorClients - Optional facilitator client(s) for payment processing
 * @param schemes - Optional array of scheme registrations for server-side payment processing
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Next.js proxy handler
 *
 * @example
 * ```typescript
 * import { paymentProxyFromConfig } from "@x402/next";
 *
 * export const proxy = paymentProxyFromConfig(
 *   routes,
 *   myFacilitatorClient,
 *   [{ network: "eip155:8453", server: evmSchemeServer }],
 *   paywallConfig
 * );
 * ```
 */
export function paymentProxyFromConfig(
  routes: RoutesConfig,
  facilitatorClients?: FacilitatorClient | FacilitatorClient[],
  schemes?: SchemeRegistration[],
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  const ResourceServer = new x402ResourceServer(facilitatorClients);

  if (schemes) {
    schemes.forEach(({ network, server: schemeServer }) => {
      ResourceServer.register(network, schemeServer);
    });
  }

  // Note: paymentProxy handles dynamic bazaar registration
  return paymentProxy(routes, ResourceServer, paywallConfig, paywall, syncFacilitatorOnStart);
}

/**
 * Wraps a Next.js App Router API route handler with x402 payment protection (HTTP server instance).
 *
 * Use this when you need to configure HTTP-level hooks.
 *
 * @param routeHandler - The API route handler function to wrap
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns A wrapped Next.js route handler
 *
 * @example
 * ```typescript
 * import { NextRequest, NextResponse } from "next/server";
 * import { withX402FromHTTPServer, x402ResourceServer, x402HTTPResourceServer } from "@x402/next";
 *
 * const resourceServer = new x402ResourceServer(facilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * const httpServer = new x402HTTPResourceServer(resourceServer, { "/api/protected": routeConfig })
 *   .onProtectedRequest(requestHook);
 *
 * const handler = async (request: NextRequest) => {
 *   return NextResponse.json({ data: "protected content" });
 * };
 *
 * export const GET = withX402FromHTTPServer(handler, httpServer);
 * ```
 */
export function withX402FromHTTPServer<T = unknown>(
  routeHandler: (request: NextRequest) => Promise<NextResponse<T>>,
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: true,
): (request: NextRequest) => Promise<NextResponse<T>>;
export function withX402FromHTTPServer<T = unknown>(
  routeHandler: (request: NextRequest) => Promise<NextResponse<T>>,
  httpServer: InitializedHTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (request: NextRequest) => Promise<NextResponse<T>>;
/**
 * Wraps a Next.js App Router API route handler with x402 payment protection (HTTP server instance).
 *
 * @param routeHandler - The API route handler function to wrap
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns A wrapped Next.js route handler
 */
export function withX402FromHTTPServer<T = unknown>(
  routeHandler: (request: NextRequest) => Promise<NextResponse<T>>,
  httpServer: x402HTTPResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): (request: NextRequest) => Promise<NextResponse<T>> {
  const { init } = syncFacilitatorOnStart
    ? prepareHttpServer(httpServer, paywall, true)
    : prepareHttpServer(httpServer as InitializedHTTPResourceServer, paywall, false);
  let bazaarPromise = prepareBazaar(httpServer);

  let warnedNoMatch = false;

  return async (request: NextRequest): Promise<NextResponse<T>> => {
    let readyServer: InitializedHTTPResourceServer;
    try {
      readyServer = await init();
    } catch (error) {
      const facilitatorError = getFacilitatorResponseError(error);
      if (facilitatorError) {
        return createFacilitatorErrorResponse(facilitatorError) as NextResponse<T>;
      }
      return createInternalErrorResponse(error) as NextResponse<T>;
    }

    if (bazaarPromise) {
      await bazaarPromise;
      bazaarPromise = null;
    }

    const context = createRequestContext(request);

    let result: Awaited<ReturnType<InitializedHTTPResourceServer["processHTTPRequest"]>>;
    try {
      result = await readyServer.processHTTPRequest(context, paywallConfig);
    } catch (error) {
      if (error instanceof FacilitatorResponseError) {
        return createFacilitatorErrorResponse(error) as NextResponse<T>;
      }
      return createInternalErrorResponse(error) as NextResponse<T>;
    }

    switch (result.type) {
      case "no-payment-required":
        // This wrapper protects a single handler, so with pattern-keyed routes every
        // request should match one; a miss means the pattern is wrong and the handler
        // is being served without payment.
        if (
          !warnedNoMatch &&
          !("accepts" in httpServer.routes) &&
          !httpServer.requiresPayment(context)
        ) {
          warnedNoMatch = true;
          const patterns = Object.keys(httpServer.routes)
            .map(pattern => `"${pattern}"`)
            .join(", ");
          console.warn(
            `[x402] Request path "${context.path}" did not match any configured route pattern (${patterns}); ` +
              `the handler ran without payment. Check the route patterns passed to withX402.`,
          );
        }
        return routeHandler(request);

      case "payment-error":
      case "payment-handled":
        return handlePaymentError(result.response) as NextResponse<T>;

      case "payment-verified": {
        let handlerResponse: NextResponse<T>;
        try {
          handlerResponse = await routeHandler(request);
        } catch (error) {
          const cancelSettlement = await result.cancellationDispatcher.cancel({
            reason: "handler_threw",
            error,
          });
          if (!result.beforeHandlerSettlement && !cancelSettlement) {
            throw error;
          }
          const response = createInternalErrorResponse(error);
          const failureHeaders = readyServer.createFailurePathSettlementHeaders(
            cancelSettlement,
            result.beforeHandlerSettlement,
            result.paymentPayload,
            response.headers.get("Cache-Control"),
          );
          if (failureHeaders) {
            Object.entries(failureHeaders).forEach(([key, value]) => {
              response.headers.set(key, value);
            });
          }
          return response as NextResponse<T>;
        }
        return handleSettlement(
          readyServer,
          handlerResponse,
          result.paymentPayload,
          result.paymentRequirements,
          result.declaredExtensions,
          result.cancellationDispatcher,
          context,
          result.beforeHandlerSettlement,
        ) as Promise<NextResponse<T>>;
      }

      default: {
        const exhaustiveCheck: never = result;
        throw new Error(`Unexpected HTTP process result: ${String(exhaustiveCheck)}`);
      }
    }
  };
}

/**
 * Wraps a Next.js App Router API route handler with x402 payment protection.
 *
 * Unlike `paymentProxy` which works as middleware, `withX402` wraps individual route handlers
 * and guarantees that payment settlement only occurs after the handler returns a successful
 * response (status < 400). This provides more precise control over when payments are settled.
 *
 * @param routeHandler - The API route handler function to wrap
 * @param routes - Payment configuration for this route: either a bare route config
 * (matches any path, like the previous behavior) or a single-entry map keyed by the
 * route's path pattern (e.g. `{ "/api/users/[id]": config }`). Prefer the keyed form
 * when using bazaar discovery extensions so the resource is indexed with the correct path.
 * The pattern must match the request path exactly as served (including any `basePath`);
 * if it does not match, the handler runs without payment and a warning is logged.
 * @param server - Pre-configured x402ResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns A wrapped Next.js route handler
 *
 * @example
 * ```typescript
 * import { NextRequest, NextResponse } from "next/server";
 * import { withX402 } from "@x402/next";
 *
 * const server = new x402ResourceServer(myFacilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * const handler = async (request: NextRequest) => {
 *   return NextResponse.json({ data: "protected content" });
 * };
 *
 * export const GET = withX402(
 *   handler,
 *   {
 *     "/api/protected": {
 *       accepts: {
 *         scheme: "exact",
 *         payTo: "0x123...",
 *         price: "$0.01",
 *         network: "eip155:84532",
 *       },
 *       description: "Access to protected API",
 *     },
 *   },
 *   server,
 * );
 * ```
 */
export function withX402<T = unknown>(
  routeHandler: (request: NextRequest) => Promise<NextResponse<T>>,
  routes: RoutesConfig,
  server: x402ResourceServer<ServerInitState>,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): (request: NextRequest) => Promise<NextResponse<T>> {
  const httpServer = new x402HTTPResourceServer(server, routes);

  return syncFacilitatorOnStart
    ? withX402FromHTTPServer(routeHandler, httpServer, paywallConfig, paywall, true)
    : withX402FromHTTPServer(
        routeHandler,
        httpServer as unknown as InitializedHTTPResourceServer,
        paywallConfig,
        paywall,
        false,
      );
}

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

export type {
  PaywallProvider,
  PaywallConfig,
  RouteConfig,
  SettlementOverrides,
} from "@x402/core/server";

export {
  x402ResourceServer,
  x402HTTPResourceServer,
  RouteConfigurationError,
} from "@x402/core/server";

export type { RouteValidationError } from "@x402/core/server";

export { NextAdapter } from "./adapter";
