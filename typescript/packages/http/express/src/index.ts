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
  InMemoryStreamRegistry,
  PaymentStreamController,
} from "@x402/core/server";
import type {
  HTTPProcessResult,
  HTTPResponseInstructions,
  PaymentStream,
  StreamFrameSink,
  StreamOpenContext,
  StreamRegistry,
} from "@x402/core/server";
import { createSSEStreamHeaders, formatSSEEvent, SSE_KEEPALIVE_FRAME } from "@x402/core/http";
import { SchemeNetworkServer, Network } from "@x402/core/types";
import type { OutgoingHttpHeaders } from "node:http";
import { NextFunction, Request, Response } from "express";
import { ExpressAdapter } from "./adapter";

/**
 * Options for the payment middleware.
 */
export interface PaymentMiddlewareOptions {
  /**
   * Registry shared by open metered streams and their refills. Defaults to an in-memory registry
   * per middleware; pass a shared-store {@link StreamRegistry} implementation when refills can
   * reach a different process than the open (`InMemoryStreamRegistry` keeps stream entries
   * in-process even with a shared `StreamPubSubAdapter`).
   */
  streamRegistry?: StreamRegistry;
}

const paymentStreams = new WeakMap<Response, PaymentStream>();

/**
 * Get the metered payment stream for a route configured with `stream`.
 *
 * @param res - Express response of the paid open request
 * @returns The stream to send units on
 * @throws Error when the response has no metered payment stream
 */
export function getPaymentStream(res: Response): PaymentStream {
  const stream = paymentStreams.get(res);
  if (!stream) {
    throw new Error(
      "[x402] getPaymentStream(res) called on a response without a metered payment stream. Configure `stream` on the route and call it from that route's handler.",
    );
  }
  return stream;
}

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
 * Sends a 502 for facilitator boundary failures, otherwise a generic 500.
 *
 * @param res - The Express response to write to
 * @param error - The thrown error
 */
function sendUnexpectedError(res: Response, error: unknown): void {
  const facilitatorError = getFacilitatorResponseError(error);
  if (facilitatorError) {
    sendFacilitatorError(res, facilitatorError);
    return;
  }
  sendInternalError(res, error);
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

/**
 * Write a stream refill response; refills never reach the route handler.
 *
 * @param res - The Express response to write to
 * @param response - Refill response instructions from the HTTP resource server
 */
function sendStreamRefillResponse(res: Response, response: HTTPResponseInstructions): void {
  res.status(response.status);
  Object.entries(response.headers).forEach(([key, value]) => {
    res.setHeader(key, value);
  });
  if (response.status === 204) {
    res.end();
    return;
  }
  sendPaymentErrorBody(res, response);
}

/**
 * Stream frame sink that writes unbuffered SSE frames to an Express response.
 *
 * @param res - The Express response carrying the stream
 * @returns The sink
 */
function createSSEFrameSink(res: Response): StreamFrameSink {
  const write = (frame: string): void => {
    if (!res.writableEnded) {
      res.write(frame);
      (res as Response & { flush?: () => void }).flush?.();
    }
  };
  return {
    writeEvent: (event, data) => write(formatSSEEvent(event, data, { allowControlEvent: true })),
    writeKeepalive: () => write(SSE_KEEPALIVE_FRAME),
    close: () => {
      if (!res.writableEnded) {
        res.end();
      }
    },
  };
}

/**
 * Open a metered stream on the response, expose it to the handler, and run the handler.
 *
 * @param res - The Express response carrying the stream
 * @param next - Express next function that runs the route handler
 * @param result - Verified payment result
 * @param stream - Stream open context from the verified result
 * @param registry - Stream registry shared with the refill path
 */
async function servePaymentStream(
  res: Response,
  next: NextFunction,
  result: Extract<HTTPProcessResult, { type: "payment-verified" }>,
  stream: StreamOpenContext,
  registry: StreamRegistry,
): Promise<void> {
  const preStreamHeaders = { ...res.getHeaders() };
  Object.entries(createSSEStreamHeaders(result.beforeHandlerSettlement)).forEach(([key, value]) => {
    res.setHeader(key, value);
  });

  let controller: PaymentStreamController;
  try {
    controller = await PaymentStreamController.open(stream, createSSEFrameSink(res), registry);
  } catch (error) {
    await result.cancellationDispatcher.cancel({ reason: "handler_threw", error });
    resetHeaders(res, preStreamHeaders);
    sendInternalError(res, error);
    return;
  }
  res.flushHeaders();
  paymentStreams.set(res, controller);

  const onClose = () => {
    if (!res.writableFinished) {
      controller.handleDisconnect().catch(error => {
        console.error("[x402] Failed to close metered stream after client disconnect:", error);
      });
    }
  };
  res.on("close", onClose);
  if (res.destroyed) {
    onClose();
  }

  try {
    await Promise.resolve(next());
  } catch (error) {
    console.error("[x402] Metered stream handler threw:", error);
    await controller.fail().catch(failError => {
      console.error("[x402] Failed to end metered stream after handler error:", failError);
    });
  }
}

/**
 * Whether any route sells a metered stream.
 *
 * @param routes - Route configuration
 * @returns True when a route declares `stream`
 */
function hasStreamRoutes(routes: RoutesConfig): boolean {
  const configs = "accepts" in routes ? [routes] : Object.values(routes);
  return configs.some(config => config.stream !== undefined);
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
 * @param options - Optional middleware options (for example a shared stream registry)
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
  options?: PaymentMiddlewareOptions,
) {
  const { init: initializeHttpServer } = prepareHttpServer(
    httpServer,
    paywall,
    syncFacilitatorOnStart,
  );
  const streamRegistry = options?.streamRegistry ?? new InMemoryStreamRegistry();
  const acceptsStreamRefills = hasStreamRoutes(httpServer.routes);

  /**
   * Initialize the facilitator, writing an error response on failure.
   *
   * @param res - The Express response to write a failure to
   * @returns True when the request can proceed
   */
  const initialize = async (res: Response): Promise<boolean> => {
    if (!syncFacilitatorOnStart) {
      return true;
    }
    try {
      await initializeHttpServer();
      return true;
    } catch (error) {
      sendUnexpectedError(res, error);
      return false;
    }
  };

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

    // A refill is a paid POST to a streaming route's path, whatever method opened the stream
    if (acceptsStreamRefills && context.method === "POST" && context.paymentHeader) {
      if (!(await initialize(res))) {
        return;
      }
      let refillResponse: HTTPResponseInstructions | null;
      try {
        refillResponse = await httpServer.tryHandleStreamRefill(context, streamRegistry);
      } catch (error) {
        sendUnexpectedError(res, error);
        return;
      }
      if (refillResponse) {
        sendStreamRefillResponse(res, refillResponse);
        return;
      }
    }

    // Check if route requires payment before initializing facilitator
    if (!httpServer.requiresPayment(context)) {
      return next();
    }

    // Only initialize when processing a protected route
    if (!(await initialize(res))) {
      return;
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
        if (result.stream) {
          await servePaymentStream(res, next, result, result.stream, streamRegistry);
          return;
        }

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
          | ["writeHead", Parameters<typeof originalWriteHead>]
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
            bufferedCalls.push(["writeHead", args]);
            // writeHead() sets the status; mirror it so the >= 400 check sees it.
            res.statusCode = args[0];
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
            if (method === "writeHead")
              originalWriteHead(...(args as Parameters<typeof originalWriteHead>));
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
            if (method === "writeHead")
              originalWriteHead(...(args as Parameters<typeof originalWriteHead>));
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
 * @param options - Optional middleware options (for example a shared stream registry)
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
  options?: PaymentMiddlewareOptions,
) {
  // Create the x402 HTTP server instance with the resource server
  const httpServer = new x402HTTPResourceServer(server, routes);

  return paymentMiddlewareFromHTTPServer(
    httpServer,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
    options,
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
 * @param options - Optional middleware options (for example a shared stream registry)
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
  options?: PaymentMiddlewareOptions,
) {
  const ResourceServer = new x402ResourceServer(facilitatorClients);

  if (schemes) {
    schemes.forEach(({ network, server: schemeServer }) => {
      ResourceServer.register(network, schemeServer);
    });
  }

  // Use the direct paymentMiddleware with the configured server
  // Note: paymentMiddleware handles dynamic bazaar registration
  return paymentMiddleware(
    routes,
    ResourceServer,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
    options,
  );
}

export {
  x402ResourceServer,
  x402HTTPResourceServer,
  InMemoryStreamRegistry,
  STREAMING_NOT_SUPPORTED_ERROR,
} from "@x402/core/server";

export type {
  PaymentStream,
  StreamConfig,
  StreamEndEvent,
  StreamEndReason,
  StreamRegistry,
  StreamPubSubAdapter,
} from "@x402/core/server";

export { PAYMENT_STREAM_HEADER, PAYMENT_STREAM_VERSION } from "@x402/core/http";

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
