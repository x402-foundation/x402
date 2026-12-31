import type { ServerResponse } from "http";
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
  PaymentCancellationDispatcher,
  CompletedSettlement,
  withPrivateCacheControl,
} from "@x402/core/server";
import {
  SchemeNetworkServer,
  Network,
  PaymentPayload,
  PaymentRequirements,
} from "@x402/core/types";
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { FastifyAdapter } from "./adapter";

/**
 * Sets settlement overrides on a Fastify reply for partial settlement (upto scheme).
 * The middleware extracts these before settlement and strips the header from the client response.
 *
 * @param reply - The Fastify reply object
 * @param overrides - Settlement overrides (e.g., { amount: "500" } for partial settlement)
 */
export function setSettlementOverrides(reply: FastifyReply, overrides: SettlementOverrides): void {
  reply.header(SETTLEMENT_OVERRIDES_HEADER, JSON.stringify(overrides));
}

type ReplyHeaderSnapshot = ReturnType<FastifyReply["getHeaders"]>;

interface X402PaymentContext {
  cancellationDispatcher: PaymentCancellationDispatcher;
  beforeHandlerSettlement?: CompletedSettlement;
  paymentPayload: PaymentPayload;
  paymentRequirements: PaymentRequirements;
  payer?: string;
  declaredExtensions?: Record<string, unknown>;
  requestContext: HTTPRequestContext;
  preHandlerHeaders: ReplyHeaderSnapshot;
}

interface BufferedWriteHead {
  method: "writeHead";
  statusCode: number;
  headers?: Record<string, unknown>;
}

interface BufferedWrite {
  method: "write";
  data: string | Buffer;
}

interface BufferedEnd {
  method: "end";
  data?: string | Buffer;
}

interface BufferedFlushHeaders {
  method: "flushHeaders";
}

type BufferedRawCall = BufferedWriteHead | BufferedWrite | BufferedEnd | BufferedFlushHeaders;

interface RawGuard {
  triggered: boolean;
  buffer: BufferedRawCall[];
  deactivate: () => void;
}

declare module "fastify" {
  interface FastifyRequest {
    x402Context?: X402PaymentContext;
    x402RawGuard?: RawGuard;
  }
}

/**
 * Gets a header value from a plain header record using a case-insensitive lookup.
 *
 * @param headers - Headers to search
 * @param headerName - Header name to find
 * @returns Matching header value or undefined
 */
function getHeaderValue(headers: Record<string, string>, headerName: string): string | undefined {
  const target = headerName.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === target)?.[1];
}

/**
 * Serializes a settlement failure body for the onSend payload. String bodies are sent as-is
 * unless the media type ends in `/json` or `+json`; other bodies are JSON-encoded, or
 * stringified when `isHtml` is set.
 *
 * @param body - Settlement failure response body
 * @param contentType - Content-Type sent with the response
 * @param isHtml - Whether the body is an HTML page
 * @returns The serialized response body
 */
function serializeSettlementFailureBody(
  body: unknown,
  contentType: string,
  isHtml?: boolean,
): string {
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  const isJson = mediaType.endsWith("/json") || mediaType.endsWith("+json");
  if (typeof body === "string" && !isJson) {
    return body;
  }
  return isHtml ? String(body ?? "") : JSON.stringify(body ?? {});
}

/**
 * Converts a Fastify onSend payload into the byte representation used for settlement.
 *
 * @param payload - Fastify payload
 * @returns Buffer when the payload can be represented eagerly, otherwise undefined
 */
function getResponseBodyBuffer(payload: unknown): Buffer | undefined {
  if (typeof payload === "string") {
    return Buffer.from(payload);
  }

  if (Buffer.isBuffer(payload)) {
    return payload;
  }

  if (payload instanceof Uint8Array) {
    return Buffer.from(payload);
  }

  if (payload instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(payload));
  }

  if (payload && typeof payload === "object" && "pipe" in payload) {
    return undefined;
  }

  return Buffer.from(JSON.stringify(payload ?? {}));
}

/**
 * Buffers reply.raw method calls on a protected route so that settlement
 * can inspect the response body before anything reaches the client.
 *
 * Fastify's normal reply flow (return value / reply.send) goes through the
 * onSend hook where settlement runs before data reaches the client.  However,
 * reply.raw gives direct access to the underlying Node.js ServerResponse,
 * allowing data to be flushed without triggering onSend.
 *
 * This guard intercepts writeHead/write/end/flushHeaders, stores them in a
 * buffer, and ensures Fastify's lifecycle still fires (via reply.send on end)
 * so that onSend can reconstruct the response, settle, then replay the calls.
 *
 * The guard is deactivated at the start of onSend so that Fastify's own
 * internal reply.raw usage (which happens after onSend) is unaffected.
 *
 * @param reply - Fastify reply whose raw ServerResponse is wrapped for buffering.
 * @returns Guard state and buffer used to replay raw writes after settlement.
 */
function guardReplyRaw(reply: FastifyReply): RawGuard {
  const raw = reply.raw;
  const origWrite = raw.write;
  const origEnd = raw.end;
  const origWriteHead = raw.writeHead;
  const origFlushHeaders = raw.flushHeaders;

  let active = true;
  const guard: RawGuard = {
    triggered: false,
    buffer: [],
    deactivate() {
      if (!active) return;
      active = false;
      raw.write = origWrite;
      raw.end = origEnd;
      raw.writeHead = origWriteHead;
      raw.flushHeaders = origFlushHeaders;
    },
  };

  raw.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    if (active) {
      guard.triggered = true;
      const statusCode = args[0] as number;
      const headers = (typeof args[1] === "string" ? args[2] : args[1]) as
        | Record<string, unknown>
        | undefined;
      guard.buffer.push({ method: "writeHead", statusCode, headers });
      return this;
    }
    return Reflect.apply(origWriteHead, this, args) as ServerResponse;
  } as ServerResponse["writeHead"];

  raw.write = function (this: ServerResponse, ...args: unknown[]) {
    if (active) {
      guard.triggered = true;
      guard.buffer.push({ method: "write", data: args[0] as string | Buffer });
      return true;
    }
    return Reflect.apply(origWrite, this, args) as boolean;
  } as ServerResponse["write"];

  raw.end = function (this: ServerResponse, ...args: unknown[]) {
    if (active) {
      guard.triggered = true;
      const data =
        typeof args[0] === "function" ? undefined : (args[0] as string | Buffer | undefined);
      guard.buffer.push({ method: "end", data });
      reply.send();
      return this;
    }
    return Reflect.apply(origEnd, this, args) as ServerResponse;
  } as ServerResponse["end"];

  raw.flushHeaders = function (this: ServerResponse) {
    if (active) {
      guard.triggered = true;
      guard.buffer.push({ method: "flushHeaders" });
    } else {
      origFlushHeaders.call(this);
    }
  };

  return guard;
}

/**
 * Sends a normalized 502 response for facilitator boundary failures.
 *
 * @param reply - The Fastify reply to write to
 * @param error - The facilitator response error to surface
 */
function sendFacilitatorError(reply: FastifyReply, error: FacilitatorResponseError): void {
  reply.status(502).send({ error: error.message });
}

/**
 * Logs an unexpected error and sends a generic 500 without leaking internals.
 *
 * @param reply - The Fastify reply to write to
 * @param error - The unexpected error
 */
function sendInternalError(reply: FastifyReply, error: unknown): void {
  console.error(error);
  reply.status(500).send({ error: "Internal Server Error" });
}

/**
 * Reset response headers to a snapshot, dropping headers the route handler set.
 *
 * @param reply - The Fastify reply to reset
 * @param headers - Headers captured before the route handler ran
 */
function resetHeaders(reply: FastifyReply, headers: ReplyHeaderSnapshot): void {
  for (const name of Object.keys(reply.getHeaders())) {
    reply.removeHeader(name);
  }
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      reply.header(name, value);
    }
  }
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
 * Get the payment the middleware verified for this request.
 *
 * @param request - Fastify request passed to the route handler
 * @returns The verified payment, or undefined if the request did not carry a verified payment
 */
export function getVerifiedPayment(request: FastifyRequest): VerifiedPayment | undefined {
  const context = request.x402Context;
  if (!context) {
    return undefined;
  }
  const { paymentPayload, paymentRequirements, payer } = context;
  return { paymentPayload, paymentRequirements, payer };
}

/**
 * Configuration for registering a payment scheme with a specific network.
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
 * Fastify payment middleware options.
 */
export interface PaymentMiddlewareOptions {
  /** Payment hook phase. Defaults to onRequest; opt into preValidation to read parsed bodies. */
  paymentHook?: "onRequest" | "preValidation";
}

/**
 * Registers x402 payment middleware on a Fastify instance using a pre-configured HTTP server.
 *
 * Use this when you need to configure HTTP-level hooks.
 *
 * @param app - The Fastify instance
 * @param httpServer - Pre-configured x402HTTPResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @param options - Payment hook phase (defaults to onRequest)
 *
 * @example
 * ```typescript
 * import { paymentMiddlewareFromHTTPServer, x402ResourceServer, x402HTTPResourceServer } from "@x402/fastify";
 *
 * const resourceServer = new x402ResourceServer(facilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * const httpServer = new x402HTTPResourceServer(resourceServer, routes)
 *   .onProtectedRequest(requestHook);
 *
 * paymentMiddlewareFromHTTPServer(app, httpServer);
 * ```
 */
export function paymentMiddlewareFromHTTPServer(
  app: FastifyInstance,
  httpServer: x402HTTPResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
  options: PaymentMiddlewareOptions = {},
): void {
  app.decorateRequest("x402Context", undefined);
  app.decorateRequest("x402RawGuard", undefined);

  const paymentHook = options.paymentHook ?? "onRequest";
  const { init: initializeHttpServer } = prepareHttpServer(
    httpServer,
    paywall,
    syncFacilitatorOnStart,
  );

  let bazaarPromise = checkIfBazaarNeeded(httpServer.routes)
    ? registerBazaar(httpServer, () => import("@x402/extensions/bazaar"))
    : null;

  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    // find-my-way 9.5-9.8 and 9.9+ (both allowed by fastify ^5) resolve absolute-form and other
    // non-origin-form request-targets to different paths, so the gate cannot mirror the router.
    // Reject them before route matching instead.
    if (request.url.charCodeAt(0) !== 47 /* "/" */) {
      return reply.status(400).send({ error: "Bad Request" });
    }
  });

  app.addHook(paymentHook, async (request: FastifyRequest, reply: FastifyReply) => {
    const path = request.url.split("?")[0];
    const adapter = new FastifyAdapter(request);
    const context: HTTPRequestContext = {
      adapter,
      path,
      decodedPath: decodedRoutePath(path),
      method: request.method,
      paymentHeader:
        (request.headers["payment-signature"] as string | undefined) ||
        (request.headers["x-payment"] as string | undefined),
    };

    if (!httpServer.requiresPayment(context)) {
      return;
    }

    if (syncFacilitatorOnStart) {
      try {
        await initializeHttpServer();
      } catch (error) {
        const facilitatorError = getFacilitatorResponseError(error);
        if (facilitatorError) {
          return sendFacilitatorError(reply, facilitatorError);
        }
        return sendInternalError(reply, error);
      }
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
        return sendFacilitatorError(reply, error);
      }
      return sendInternalError(reply, error);
    }

    switch (result.type) {
      case "no-payment-required":
        return;

      case "payment-error": {
        const { response } = result;
        for (const [key, value] of Object.entries(response.headers)) {
          reply.header(key, value);
        }
        if (response.isHtml) {
          return reply.status(response.status).type("text/html").send(response.body);
        } else {
          return reply.status(response.status).send(response.body || {});
        }
      }

      case "payment-verified": {
        const preHandlerHeaders = { ...reply.getHeaders() };
        for (const [name, value] of Object.entries(preHandlerHeaders)) {
          if (Array.isArray(value)) {
            preHandlerHeaders[name] = value.slice();
          }
        }
        request.x402Context = {
          cancellationDispatcher: result.cancellationDispatcher,
          beforeHandlerSettlement: result.beforeHandlerSettlement,
          paymentPayload: result.paymentPayload,
          paymentRequirements: result.paymentRequirements,
          payer: result.payer,
          declaredExtensions: result.declaredExtensions,
          requestContext: context,
          preHandlerHeaders,
        };
        request.x402RawGuard = guardReplyRaw(reply);
        return;
      }
    }
  });

  app.addHook("onSend", async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const rawGuard = request.x402RawGuard;
    if (rawGuard) {
      rawGuard.deactivate();
    }

    const x402Context = request.x402Context;
    if (!x402Context) {
      return payload;
    }

    let effectivePayload: unknown = payload;
    if (rawGuard?.triggered && rawGuard.buffer.length > 0) {
      const writeHeadCall = rawGuard.buffer.find(
        (c): c is BufferedWriteHead => c.method === "writeHead",
      );
      if (writeHeadCall) {
        reply.status(writeHeadCall.statusCode);
        if (writeHeadCall.headers) {
          for (const [key, value] of Object.entries(writeHeadCall.headers)) {
            if (value != null) reply.header(key, String(value));
          }
        }
      }

      const bodyChunks: Buffer[] = [];
      for (const call of rawGuard.buffer) {
        if (call.method === "write") {
          bodyChunks.push(Buffer.from(call.data));
        } else if (call.method === "end" && call.data != null) {
          bodyChunks.push(Buffer.from(call.data));
        }
      }
      if (bodyChunks.length > 0) {
        effectivePayload = Buffer.concat(bodyChunks);
      }
      // Error responses can re-enter onSend; do not replay the original response.
      rawGuard.buffer.length = 0;
    }

    if (reply.statusCode >= 400) {
      const cancelSettlement = await x402Context.cancellationDispatcher.cancel({
        reason: "handler_failed",
        responseStatus: reply.statusCode,
      });
      reply.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
      const existingCacheControl =
        reply.getHeader("Cache-Control") != null ? String(reply.getHeader("Cache-Control")) : null;
      const failureHeaders = httpServer.createFailurePathSettlementHeaders(
        cancelSettlement,
        x402Context.beforeHandlerSettlement,
        x402Context.paymentPayload,
        existingCacheControl,
      );
      if (failureHeaders) {
        for (const [key, value] of Object.entries(failureHeaders)) {
          reply.header(key, value);
        }
      }
      return effectivePayload;
    }

    try {
      const responseBody = getResponseBodyBuffer(effectivePayload);

      const responseHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(reply.getHeaders())) {
        if (value != null) {
          responseHeaders[key] = String(value);
        }
      }

      const settleResult = await httpServer.processSettlement(
        x402Context.paymentPayload,
        x402Context.paymentRequirements,
        x402Context.declaredExtensions,
        { request: x402Context.requestContext, responseBody, responseHeaders },
        undefined,
        x402Context.beforeHandlerSettlement,
      );

      if (!settleResult.success) {
        resetHeaders(reply, x402Context.preHandlerHeaders);
        const { response } = settleResult;
        reply.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
        for (const [key, value] of Object.entries(response.headers)) {
          reply.header(key, value);
        }
        reply.status(response.status);
        const contentType =
          getHeaderValue(response.headers, "content-type") ||
          (response.isHtml ? "text/html" : "application/json");
        reply.type(contentType);
        return serializeSettlementFailureBody(response.body, contentType, response.isHtml);
      }

      for (const [key, value] of Object.entries(settleResult.headers)) {
        reply.header(key, value);
      }
      reply.header(
        "Cache-Control",
        withPrivateCacheControl(
          reply.getHeader("Cache-Control") != null
            ? String(reply.getHeader("Cache-Control"))
            : null,
        ),
      );
      reply.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
      return effectivePayload;
    } catch (error) {
      resetHeaders(reply, x402Context.preHandlerHeaders);
      if (error instanceof FacilitatorResponseError) {
        reply.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
        reply.status(502);
        reply.type("application/json");
        return JSON.stringify({ error: error.message });
      }
      console.error(error);
      reply.removeHeader(SETTLEMENT_OVERRIDES_HEADER);
      reply.status(402);
      reply.type("application/json");
      return JSON.stringify({});
    }
  });

  app.addHook("onError", async (request: FastifyRequest, _reply: FastifyReply, error: Error) => {
    const x402Context = request.x402Context;
    if (!x402Context) {
      return;
    }
    await x402Context.cancellationDispatcher.cancel({
      reason: "handler_threw",
      error,
    });
  });
}

/**
 * Registers x402 payment middleware on a Fastify instance using a pre-configured resource server.
 *
 * Use this when you want to pass a pre-configured x402ResourceServer instance.
 * This provides more flexibility for testing, custom configuration, and reusing
 * server instances across multiple middlewares.
 *
 * @param app - The Fastify instance
 * @param routes - Route configurations for protected endpoints
 * @param server - Pre-configured x402ResourceServer instance
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @param options - Payment hook phase (defaults to onRequest)
 *
 * @example
 * ```typescript
 * import { paymentMiddleware } from "@x402/fastify";
 *
 * const server = new x402ResourceServer(myFacilitatorClient)
 *   .register(NETWORK, new ExactEvmScheme());
 *
 * paymentMiddleware(app, routes, server, paywallConfig);
 * ```
 */
export function paymentMiddleware(
  app: FastifyInstance,
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
  options: PaymentMiddlewareOptions = {},
): void {
  const httpServer = new x402HTTPResourceServer(server, routes);

  paymentMiddlewareFromHTTPServer(
    app,
    httpServer,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
    options,
  );
}

/**
 * Registers x402 payment middleware on a Fastify instance using configuration.
 *
 * Use this when you want to quickly set up middleware with simple configuration.
 * This function creates and configures the x402ResourceServer internally.
 *
 * @param app - The Fastify instance
 * @param routes - Route configurations for protected endpoints
 * @param facilitatorClients - Optional facilitator client(s) for payment processing
 * @param schemes - Optional array of scheme registrations for server-side payment processing
 * @param paywallConfig - Optional configuration for the built-in paywall UI
 * @param paywall - Optional custom paywall provider (overrides default)
 * @param syncFacilitatorOnStart - Whether to sync with the facilitator on startup (defaults to true)
 * @param options - Payment hook phase (defaults to onRequest)
 *
 * @example
 * ```typescript
 * import { paymentMiddlewareFromConfig } from "@x402/fastify";
 *
 * paymentMiddlewareFromConfig(
 *   app,
 *   routes,
 *   myFacilitatorClient,
 *   [{ network: "eip155:8453", server: evmSchemeServer }],
 *   paywallConfig
 * );
 * ```
 */
export function paymentMiddlewareFromConfig(
  app: FastifyInstance,
  routes: RoutesConfig,
  facilitatorClients?: FacilitatorClient | FacilitatorClient[],
  schemes?: SchemeRegistration[],
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart: boolean = true,
  options: PaymentMiddlewareOptions = {},
): void {
  const ResourceServer = new x402ResourceServer(facilitatorClients);

  if (schemes) {
    for (const { network, server: schemeServer } of schemes) {
      ResourceServer.register(network, schemeServer);
    }
  }

  paymentMiddleware(
    app,
    routes,
    ResourceServer,
    paywallConfig,
    paywall,
    syncFacilitatorOnStart,
    options,
  );
}

export { x402ResourceServer, x402HTTPResourceServer } from "@x402/core/server";

export type {
  PaymentRequired,
  PaymentRequirements,
  PaymentPayload,
  Network,
  SchemeNetworkServer,
} from "@x402/core/types";

export type { PaywallProvider, PaywallConfig, VerifiedPayment } from "@x402/core/server";

export { RouteConfigurationError, SETTLEMENT_OVERRIDES_HEADER } from "@x402/core/server";

export type { RouteValidationError } from "@x402/core/server";

export { FastifyAdapter } from "./adapter";
