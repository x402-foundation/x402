import {
  HTTPRequestContext,
  PaywallConfig,
  PaywallProvider,
  x402HTTPResourceServer,
  x402ResourceServer,
  RoutesConfig,
  FacilitatorClient,
  FacilitatorResponseError,
  getFacilitatorResponseError,
  prepareHttpServer,
  SETTLEMENT_OVERRIDES_HEADER,
  SettlementOverrides,
  VerifiedPayment,
  checkIfBazaarNeeded,
  registerBazaar,
  withPrivateCacheControl,
} from "@x402/core/server";
import { SchemeNetworkServer, Network } from "@x402/core/types";
import type { OutgoingHttpHeader, OutgoingHttpHeaders } from "node:http";
import { NextFunction, Request, Response } from "express";
import { ExpressAdapter } from "./adapter";

/**
 * Set settlement overrides on the response for partial settlement.
 * The middleware will extract these before settlement and strip the header from the client response.
 *
 * @param res - Express response object
 * @param overrides - Settlement overrides (e.g., { amount: "500" } for partial settlement)
 */
export function setSettlementOverrides(res: Response, overrides: SettlementOverrides): void {
  res.setHeader(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify(overrides));
}

const verifiedPayments = new WeakMap<Request, VerifiedPayment>();

/**
 * Get the payment the middleware verified for this request.
 *
 * @param req - Express request passed to the route handler
 * @returns The verified payment, or undefined if the request did not carry a verified payment
 */
export function getVerifiedPayment(req: Request): VerifiedPayment | undefined {
  return verifiedPayments.get(req);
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
 * Sends a normalized 502 response for facilitator boundary failures.
 *
 * @param res - The Express response to write to
 * @param error - The facilitator response error to surface
 */
function sendFacilitatorError(res: Response, error: FacilitatorResponseError): void {
  res.status(502).json({ error: error.message });
}

/**
 * Logs an unexpected error and sends a generic 500 without leaking internals.
 *
 * @param res - The Express response to write to
 * @param error - The unexpected error
 */
function sendInternalError(res: Response, error: unknown): void {
  console.error(error);
  res.status(500).json({ error: "Internal Server Error" });
}

/**
 * Write a payment-error body without JSON-encoding a declared plain-text payload.
 *
 * @param res - The Express response to write to
 * @param response - Payment-error instructions from the HTTP resource server
 * @param response.body - Optional response body to write
 * @param response.headers - Response headers, including Content-Type
 * @param response.isHtml - Whether the body should be sent as HTML
 */
function sendPaymentErrorBody(
  res: Response,
  response: { body?: unknown; headers: Record<string, string>; isHtml?: boolean },
): void {
  const contentType = response.headers["Content-Type"] ?? response.headers["content-type"] ?? "";
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  if (response.isHtml || (mediaType === "text/plain" && typeof response.body === "string")) {
    res.send(response.body ?? "");
    return;
  }
  res.json(response.body ?? {});
}

/**
 * Reset response headers to a snapshot, dropping headers the route handler set.
 *
 * @param res - The Express response to reset
 * @param headers - Headers captured before the route handler ran
 */
function resetHeaders(res: Response, headers: OutgoingHttpHeaders): void {
  for (const name of Object.keys(res.getHeaders())) {
    res.removeHeader(name);
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      res.setHeader(name, value);
    }
  }
}

type WriteHeadHeaders = OutgoingHttpHeaders | OutgoingHttpHeader[];
type WriteHeadArgs = [
  statusCode: number,
  statusMessageOrHeaders?: string | WriteHeadHeaders,
  headers?: WriteHeadHeaders,
];
type BufferedWriteHeadArgs = [statusCode: number, statusMessage?: string];

/**
 * Apply the headers of a writeHead() call to the response, so the middleware sees them before
 * the call is replayed.
 *
 * @param res - The Express response to write to
 * @param args - Arguments the route handler passed to writeHead()
 * @returns The writeHead() arguments to replay, without the headers
 */
function applyWriteHeadHeaders(res: Response, args: WriteHeadArgs): BufferedWriteHeadArgs {
  const [statusCode, statusMessageOrHeaders] = args;
  const hasStatusMessage = typeof statusMessageOrHeaders === "string";
  const headers = hasStatusMessage ? args[2] : (args[2] ?? statusMessageOrHeaders);
  const entries: [name: string, value: OutgoingHttpHeader][] = [];
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      entries.push([String(headers[i]), headers[i + 1]]);
    }
  } else if (headers) {
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) {
        entries.push([name, value]);
      }
    }
  }
  // The call replaces earlier headers of the same name and keeps its own repeats: a flat
  // [name, value, ...] list may repeat a name, an object may spell one in two letter cases.
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      res.appendHeader(name, typeof value === "number" ? String(value) : value);
    } else {
      res.setHeader(name, value);
      seen.add(key);
    }
  }
  return hasStatusMessage ? [statusCode, statusMessageOrHeaders] : [statusCode];
}

/**
 * Decode percent-escapes in a request path.
 *
 * @param path - Request path
 * @returns Decoded path, or the original if decoding fails
 */
function decodedRoutePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * Express payment middleware for x402 protocol (direct HTTP server instance).
 *
 * Use this when you need to configure HTTP-level hooks.
 *
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @returns Express middleware handler
 *
 * @example
 * ```typescript
 * import { paymentMiddlewareFromHTTPServer, x402ResourceServer, x402HTTPResourceServer } from "@x402/express";
 *
 * const resourceServer = new x402ResourceServer(facilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme())
 *
 * const httpServer = new x402HTTPResourceServer(resourceServer, routes)
 *   .onProtectedRequest(requestHook);
 *
 * app.use(paymentMiddlewareFromHTTPServer(httpServer));
 * ```
 */
export function paymentMiddlewareFromHTTPServer(
  httpServer: x402HTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  const { init: initializeHttpServer } = prepareHttpServer(
    httpServer,
    paywall,
    syncFacilitatorOnStart,
  );

  let bazaarPromise = checkIfBazaarNeeded(httpServer.routes)
    ? registerBazaar(httpServer, () => import("@x402/extensions/bazaar"))
    : null;

  return async (req: Request, res: Response, next: NextFunction) => {
    // Create adapter and context
    const adapter = new ExpressAdapter(req);
    const path = req.path;
    const context: HTTPRequestContext = {
      adapter,
      path,
      decodedPath: decodedRoutePath(path),
      method: req.method,
      paymentHeader: adapter.getHeader("payment-signature") || adapter.getHeader("x-payment"),
    };

    // Check if route requires payment before initializing facilitator
    if (!httpServer.requiresPayment(context)) {
      return next();
    }

    // Only initialize when processing a protected route
    if (syncFacilitatorOnStart) {
      try {
        await initializeHttpServer();
      } catch (error) {
        const facilitatorError = getFacilitatorResponseError(error);
        if (facilitatorError) {
          sendFacilitatorError(res, facilitatorError);
          return;
        }
        sendInternalError(res, error);
        return;
      }
    }

    // Await bazaar extension loading if needed
    if (bazaarPromise) {
      await bazaarPromise;
      bazaarPromise = null;
    }

    // Process payment requirement check
    let result: Awaited<ReturnType<x402HTTPResourceServer["processHTTPRequest"]>>;
    try {
      result = await httpServer.processHTTPRequest(context, paywallConfig);
    } catch (error) {
      if (error instanceof FacilitatorResponseError) {
        sendFacilitatorError(res, error);
        return;
      }
      sendInternalError(res, error);
      return;
    }

    // Handle the different result types
    switch (result.type) {
      case "no-payment-required":
        // No payment needed, proceed directly to the route handler
        return next();

      case "payment-error":
        // Payment required but not provided or invalid
        const { response } = result;
        res.status(response.status);
        Object.entries(response.headers).forEach(([key, value]) => {
          res.setHeader(key, value);
        });
        sendPaymentErrorBody(res, response);
        return;

      case "payment-verified":
        // Payment is valid, need to wrap response for settlement
        const {
          cancellationDispatcher,
          beforeHandlerSettlement,
          paymentPayload,
          paymentRequirements,
          payer,
          declaredExtensions,
        } = result;
        verifiedPayments.set(req, { paymentPayload, paymentRequirements, payer });

        // Intercept and buffer all core methods that can commit response to client
        const originalWriteHead = res.writeHead.bind(res);
        const originalWrite = res.write.bind(res);
        const originalEnd = res.end.bind(res);
        const originalFlushHeaders = res.flushHeaders.bind(res);

        type BufferedCall =
          | ["writeHead", BufferedWriteHeadArgs]
          | ["write", Parameters<typeof originalWrite>]
          | ["end", Parameters<typeof originalEnd>]
          | ["flushHeaders", []];
        let bufferedCalls: BufferedCall[] = [];
        let settled = false;

        const restoreResponseMethods = () => {
          settled = true;
          res.writeHead = originalWriteHead;
          res.write = originalWrite;
          res.end = originalEnd;
          res.flushHeaders = originalFlushHeaders;
        };

        // Create a promise that resolves when the handler finishes and calls res.end()
        let endCalled: () => void;
        const endPromise = new Promise<void>(resolve => {
          endCalled = resolve;
        });

        res.writeHead = function (...args: Parameters<typeof originalWriteHead>) {
          if (!settled) {
            // writeHead() sets the status and headers; mirror them so the >= 400 check and
            // settlement see them.
            res.statusCode = args[0];
            bufferedCalls.push(["writeHead", applyWriteHeadHeaders(res, args)]);
            return res;
          }
          return originalWriteHead(...args);
        } as typeof originalWriteHead;

        res.write = function (...args: Parameters<typeof originalWrite>) {
          if (!settled) {
            bufferedCalls.push(["write", args]);
            return true;
          }
          return originalWrite(...args);
        } as typeof originalWrite;

        res.end = function (...args: Parameters<typeof originalEnd>) {
          if (!settled) {
            bufferedCalls.push(["end", args]);
            // Signal that the handler has finished
            endCalled();
            return res;
          }
          return originalEnd(...args);
        } as typeof originalEnd;

        res.flushHeaders = function () {
          if (!settled) {
            bufferedCalls.push(["flushHeaders", []]);
            return;
          }
          return originalFlushHeaders();
        };

        const preHandlerHeaders = { ...res.getHeaders() };

        // Proceed to the next middleware or route handler
        try {
          await Promise.resolve(next());
        } catch (error) {
          const cancelSettlement = await cancellationDispatcher.cancel({
            reason: "handler_threw",
            error,
          });
          res.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
          const existingCacheControl =
            res.getHeader("Cache-Control") != null ? String(res.getHeader("Cache-Control")) : null;
          const failureHeaders = httpServer.createFailurePathSettlementHeaders(
            cancelSettlement,
            beforeHandlerSettlement,
            paymentPayload,
            existingCacheControl,
          );
          if (failureHeaders) {
            Object.entries(failureHeaders).forEach(([key, value]) => {
              res.setHeader(key, String(value));
            });
          }
          bufferedCalls = [];
          restoreResponseMethods();
          return next(error);
        }

        // Wait for the handler to actually call res.end() before checking status
        await endPromise;

        // If the response from the protected route is >= 400, do not settle payment
        if (res.statusCode >= 400) {
          const cancelSettlement = await cancellationDispatcher.cancel({
            reason: "handler_failed",
            responseStatus: res.statusCode,
          });
          res.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
          const existingCacheControl =
            res.getHeader("Cache-Control") != null ? String(res.getHeader("Cache-Control")) : null;
          const failureHeaders = httpServer.createFailurePathSettlementHeaders(
            cancelSettlement,
            beforeHandlerSettlement,
            paymentPayload,
            existingCacheControl,
          );
          if (failureHeaders) {
            Object.entries(failureHeaders).forEach(([key, value]) => {
              res.setHeader(key, String(value));
            });
          }
          restoreResponseMethods();
          // Replay all buffered calls in order
          for (const [method, args] of bufferedCalls) {
            if (method === "writeHead") originalWriteHead(...(args as BufferedWriteHeadArgs));
            else if (method === "write")
              originalWrite(...(args as Parameters<typeof originalWrite>));
            else if (method === "end") originalEnd(...(args as Parameters<typeof originalEnd>));
            else if (method === "flushHeaders") originalFlushHeaders();
          }
          bufferedCalls = [];
          return;
        }

        try {
          // Build response body buffer from buffered write/end calls
          const responseBody = Buffer.concat(
            bufferedCalls.flatMap(([m, args]) =>
              (m === "write" || m === "end") && args[0] ? [Buffer.from(args[0])] : [],
            ),
          );

          const responseHeaders: Record<string, string> = {};
          for (const [key, value] of Object.entries(res.getHeaders())) {
            if (value != null) {
              responseHeaders[key] = String(value);
            }
          }

          const settleResult = await httpServer.processSettlement(
            paymentPayload,
            paymentRequirements,
            declaredExtensions,
            { request: context, responseBody, responseHeaders },
            undefined,
            beforeHandlerSettlement,
          );

          // If settlement fails, return an error and do not send the buffered response
          if (!settleResult.success) {
            bufferedCalls = [];
            resetHeaders(res, preHandlerHeaders);
            const { response } = settleResult;
            Object.entries(response.headers).forEach(([key, value]) => {
              res.setHeader(key, value);
            });
            res.status(response.status);
            sendPaymentErrorBody(res, response);
            return;
          }

          // Settlement succeeded - add headers to response
          Object.entries(settleResult.headers).forEach(([key, value]) => {
            res.setHeader(key, value);
          });
          res.setHeader(
            "Cache-Control",
            withPrivateCacheControl(
              res.getHeader("Cache-Control") != null
                ? String(res.getHeader("Cache-Control"))
                : null,
            ),
          );
        } catch (error) {
          bufferedCalls = [];
          resetHeaders(res, preHandlerHeaders);
          if (error instanceof FacilitatorResponseError) {
            sendFacilitatorError(res, error);
            return;
          }
          console.error(error);
          res.status(402).json({ error: "settlement_failed" });
          return;
        } finally {
          restoreResponseMethods();

          res.removeHeader(SETTLEMENT_OVERRIDES_HEADER);

          // Replay all buffered calls in order
          for (const [method, args] of bufferedCalls) {
            if (method === "writeHead") originalWriteHead(...(args as BufferedWriteHeadArgs));
            else if (method === "write")
              originalWrite(...(args as Parameters<typeof originalWrite>));
            else if (method === "end") originalEnd(...(args as Parameters<typeof originalEnd>));
            else if (method === "flushHeaders") originalFlushHeaders();
          }
          bufferedCalls = [];
        }
        return;
    }
  };
}

/**
 * Express payment middleware for x402 protocol (direct server instance).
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
 * @returns Express middleware handler
 *
 * @example
 * ```typescript
 * import { paymentMiddleware } from "@x402/express";
 *
 * const server = new x402ResourceServer(myFacilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * app.use(paymentMiddleware(routes, server, paywallConfig));
 * ```
 */
export function paymentMiddleware(
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
) {
  // Create the x402 HTTP server instance with the resource server
  const httpServer = new x402HTTPResourceServer(server, routes);

  return paymentMiddlewareFromHTTPServer(
    httpServer,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
  );
}

/**
 * Express payment middleware for x402 protocol (configuration-based).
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
 * @returns Express middleware handler
 *
 * @example
 * ```typescript
 * import { paymentMiddlewareFromConfig } from "@x402/express";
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
) {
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
  PaymentRequired,
  PaymentRequirements,
  PaymentPayload,
  Network,
  SchemeNetworkServer,
} from "@x402/core/types";

export type {
  PaywallProvider,
  PaywallConfig,
  SettlementOverrides,
  VerifiedPayment,
} from "@x402/core/server";

export { RouteConfigurationError, SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";

export type { RouteValidationError } from "@x402/core/server";

export { ExpressAdapter } from "./adapter";
