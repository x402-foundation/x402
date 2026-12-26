import {
  PaywallConfig,
  PaywallProvider,
  x402ResourceServer,
  x402HTTPResourceServer,
  RoutesConfig,
  FacilitatorClient,
  FacilitatorResponseError,
  checkIfBazaarNeeded,
  SETTLEMENT_OVERRIDES_HEADER,
  SettlementOverrides,
  VerifiedPayment,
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

const verifiedPayments = new WeakMap<NextRequest, VerifiedPayment>();

/**
 * Get the payment `withX402` verified for this request. Not available behind `paymentProxy`,
 * which runs in a separate middleware context.
 *
 * @param request - The `NextRequest` passed to the handler wrapped by `withX402`
 * @returns The verified payment, or undefined if the request did not carry a verified payment
 */
export function getVerifiedPayment(request: NextRequest): VerifiedPayment | undefined {
  return verifiedPayments.get(request);
}

const prepareBazaar = (httpServer: x402HTTPResourceServer): Promise<void> | null => {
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
  httpServer: x402HTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  const { init } = prepareHttpServer(httpServer, paywall, syncFacilitatorOnStart);
  let bazaarPromise = prepareBazaar(httpServer);

  return async (req: NextRequest) => {
    const context = createRequestContext(req);

    // Check if route requires payment before initializing facilitator
    if (!httpServer.requiresPayment(context)) {
      return NextResponse.next();
    }

    try {
      await init();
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

    let result: Awaited<ReturnType<x402HTTPResourceServer["processHTTPRequest"]>>;
    try {
      result = await httpServer.processHTTPRequest(context, paywallConfig);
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
        return handlePaymentError(result.response);

      case "payment-verified": {
        const nextResponse = NextResponse.next();
        return handleSettlement(
          httpServer,
          nextResponse,
          result.paymentPayload,
          result.paymentRequirements,
          result.declaredExtensions,
          result.cancellationDispatcher,
          context,
          result.beforeHandlerSettlement,
        );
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
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  const httpServer = new x402HTTPResourceServer(server, routes);

  return paymentProxyFromHTTPServer(httpServer, paywallConfig, paywall, syncFacilitatorOnStart);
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

type ExplicitResponseTypeRouteHandler<T> = (
  request: NextRequest,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ...args: any[]
) => Promise<NextResponse<T>>;

/**
 * Wraps a Next.js App Router API route handler with x402 payment protection (HTTP server instance).
 *
 * Use this when you need to configure HTTP-level hooks.
 *
 * @param routeHandler - The API route handler function to wrap. Any further arguments Next.js
 * passes, such as the `{ params }` context of a dynamic route, are forwarded to it.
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
export function withX402FromHTTPServer<T = unknown, Args extends unknown[] = []>(
  routeHandler: (request: NextRequest, ...args: Args) => Promise<NextResponse<T>>,
  httpServer: x402HTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (request: NextRequest, ...args: Args) => Promise<NextResponse<T>>;
/** @inheritdoc */
export function withX402FromHTTPServer<T = unknown>(
  routeHandler: ExplicitResponseTypeRouteHandler<T>,
  httpServer: x402HTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): ExplicitResponseTypeRouteHandler<T>;
/** @inheritdoc */
export function withX402FromHTTPServer<T = unknown, Args extends unknown[] = []>(
  routeHandler: (request: NextRequest, ...args: Args) => Promise<NextResponse<T>>,
  httpServer: x402HTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): (request: NextRequest, ...args: Args) => Promise<NextResponse<T>> {
  const { init } = prepareHttpServer(httpServer, paywall, syncFacilitatorOnStart);
  let bazaarPromise = prepareBazaar(httpServer);

  let warnedNoMatch = false;

  return async (request: NextRequest, ...args: Args): Promise<NextResponse<T>> => {
    try {
      await init();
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

    let result: Awaited<ReturnType<x402HTTPResourceServer["processHTTPRequest"]>>;
    try {
      result = await httpServer.processHTTPRequest(context, paywallConfig);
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
        return routeHandler(request, ...args);

      case "payment-error":
        return handlePaymentError(result.response) as NextResponse<T>;

      case "payment-verified": {
        verifiedPayments.set(request, {
          paymentPayload: result.paymentPayload,
          paymentRequirements: result.paymentRequirements,
          payer: result.payer,
        });
        let handlerResponse: NextResponse<T>;
        try {
          handlerResponse = await routeHandler(request, ...args);
        } catch (error) {
          const cancelSettlement = await result.cancellationDispatcher.cancel({
            reason: "handler_threw",
            error,
          });
          if (!result.beforeHandlerSettlement && !cancelSettlement) {
            throw error;
          }
          const response = createInternalErrorResponse(error);
          const failureHeaders = httpServer.createFailurePathSettlementHeaders(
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
          httpServer,
          handlerResponse,
          result.paymentPayload,
          result.paymentRequirements,
          result.declaredExtensions,
          result.cancellationDispatcher,
          context,
          result.beforeHandlerSettlement,
        ) as Promise<NextResponse<T>>;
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
 * @param routeHandler - The API route handler function to wrap. Any further arguments Next.js
 * passes, such as the `{ params }` context of a dynamic route, are forwarded to it.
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
export function withX402<T = unknown, Args extends unknown[] = []>(
  routeHandler: (request: NextRequest, ...args: Args) => Promise<NextResponse<T>>,
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): (request: NextRequest, ...args: Args) => Promise<NextResponse<T>>;
/** @inheritdoc */
export function withX402<T = unknown>(
  routeHandler: ExplicitResponseTypeRouteHandler<T>,
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
): ExplicitResponseTypeRouteHandler<T>;
/** @inheritdoc */
export function withX402<T = unknown, Args extends unknown[] = []>(
  routeHandler: (request: NextRequest, ...args: Args) => Promise<NextResponse<T>>,
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
): (request: NextRequest, ...args: Args) => Promise<NextResponse<T>> {
  const httpServer = new x402HTTPResourceServer(server, routes);

  return withX402FromHTTPServer(
    routeHandler,
    httpServer,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
}

export type {
  PaymentRequired,
  PaymentRequirements,
  PaymentPayload,
  Network,
  SchemeNetworkServer,
} from "@x402/core/types";

export type {
  PaywallProvider,
  PaywallConfig,
  RouteConfig,
  SettlementOverrides,
  VerifiedPayment,
} from "@x402/core/server";

export {
  x402ResourceServer,
  x402HTTPResourceServer,
  RouteConfigurationError,
} from "@x402/core/server";

export type { RouteValidationError } from "@x402/core/server";

export { NextAdapter } from "./adapter";
