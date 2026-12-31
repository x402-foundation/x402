import { x402Client, x402ClientConfig, x402HTTPClient } from "@x402/core/client";
import {
  MAX_CONTROL_PLANE_RESPONSE_BYTES,
  PAYMENT_STREAM_HEADER,
  PAYMENT_STREAM_VERSION,
  isStreamingPaymentRequired,
  parseSSEStream,
  readLimitedText,
  type PaymentStreamLimits,
  type SSEEvent,
} from "@x402/core/http";
import type { StreamEndEvent } from "@x402/core/server";
import { type PaymentRequired } from "@x402/core/types";

/**
 * Caps a 402 that will be returned to the caller. Paid resource payloads are left
 * untouched. The body is re-materialized so callers can still read it.
 *
 * @param response - Fetch response from the resource server
 * @returns The original response, or a 402 with a bounded body
 */
async function capReturnedPaymentRequired(response: Response): Promise<Response> {
  if (response.status !== 402) {
    return response;
  }

  const body = await readLimitedText(response, MAX_CONTROL_PLANE_RESPONSE_BYTES);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Parses the payment requirements of a 402 from its headers (v2) or bounded body (v1).
 *
 * @param httpClient - HTTP client that decodes the requirements
 * @param response - 402 response from the resource server
 * @returns The payment requirements
 * @throws {Error} If the response carries no valid payment requirements
 */
async function readPaymentRequired(
  httpClient: x402HTTPClient,
  response: Response,
): Promise<PaymentRequired> {
  const responseText = await readLimitedText(response, MAX_CONTROL_PLANE_RESPONSE_BYTES);
  try {
    let body: PaymentRequired | undefined;
    try {
      if (responseText) {
        body = JSON.parse(responseText) as PaymentRequired;
      }
    } catch {
      // Ignore JSON parse errors - might be header-only response
    }
    return httpClient.getPaymentRequiredResponse(name => response.headers.get(name), body);
  } catch (error) {
    throw Object.assign(
      new Error(
        `Failed to parse payment requirements: ${error instanceof Error ? error.message : "Unknown error"}`,
      ),
      { cause: error },
    );
  }
}

/**
 * Enables the payment of APIs using the x402 payment protocol v2.
 *
 * This function wraps the native fetch API to automatically handle 402 Payment Required responses
 * by creating and sending payment headers. It will:
 * 1. Make the initial request
 * 2. If a 402 response is received, parse the payment requirements
 * 3. Create a payment header using the configured x402HTTPClient
 * 4. Retry the request with the payment header
 *
 * @param fetch - The fetch function to wrap (typically globalThis.fetch)
 * @param client - Configured x402Client or x402HTTPClient instance for handling payments
 * @returns A wrapped fetch function that handles 402 responses automatically
 *
 * @example
 * ```typescript
 * import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
 * import { ExactEvmScheme } from '@x402/evm';
 * import { ExactSvmScheme } from '@x402/svm';
 *
 * const client = new x402Client()
 *   .register('eip155:8453', new ExactEvmScheme(evmSigner))
 *   .register('solana:mainnet', new ExactSvmScheme(svmSigner))
 *   .register('eip155:1', new ExactEvmScheme(evmSigner), 1); // v1 protocol
 *
 * const fetchWithPay = wrapFetchWithPayment(fetch, client);
 *
 * // Make a request that may require payment
 * const response = await fetchWithPay('https://api.example.com/paid-endpoint');
 * ```
 *
 * @throws {Error} If no schemes are provided
 * @throws {Error} If the request configuration is missing
 * @throws {Error} If a payment has already been attempted for this request
 * @throws {Error} If there's an error creating the payment header
 */
export function wrapFetchWithPayment(
  fetch: typeof globalThis.fetch,
  client: x402Client | x402HTTPClient,
) {
  const httpClient = client instanceof x402HTTPClient ? client : new x402HTTPClient(client);

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const clonedRequest = request.clone();

    const response = await fetch(request);

    if (response.status !== 402) {
      return response;
    }

    const paymentRequired = await readPaymentRequired(httpClient, response);

    // Run payment required hooks
    const requestUrl = response.url || request.url;
    const hookHeaders = await httpClient.handlePaymentRequired(paymentRequired, requestUrl);
    if (hookHeaders) {
      const hookRequest = clonedRequest.clone();
      for (const [key, value] of Object.entries(hookHeaders)) {
        hookRequest.headers.set(key, value);
      }
      const hookResponse = await fetch(hookRequest);
      if (hookResponse.status !== 402) {
        return hookResponse; // Hook succeeded
      }
      // The hook's retry returned another 402 whose requirements may differ
      // from the first offer. Re-parse them so payment is created from the
      // latest 402, not the superseded one (#3582). Read through
      // readLimitedText so the hook body is subject to the same response-size
      // bound as every other control-plane read. The read sits outside the
      // parse handling below so an oversized body still surfaces as
      // ResponseBodyTooLargeError instead of being wrapped.
      const hookText = await readLimitedText(hookResponse, MAX_CONTROL_PLANE_RESPONSE_BYTES);
      try {
        const getHookHeader = (name: string) => hookResponse.headers.get(name);
        let hookBody: PaymentRequired | undefined;
        try {
          if (hookText) {
            hookBody = JSON.parse(hookText) as PaymentRequired;
          }
        } catch {
          // Ignore JSON parse errors - might be header-only response
        }
        paymentRequired = httpClient.getPaymentRequiredResponse(getHookHeader, hookBody);
      } catch (error) {
        throw Object.assign(
          new Error(
            `Failed to parse payment requirements: ${error instanceof Error ? error.message : "Unknown error"}`,
          ),
          { cause: error },
        );
      }
    }

    // Check if this is already a retry to prevent infinite loops
    if (clonedRequest.headers.has("PAYMENT-SIGNATURE") || clonedRequest.headers.has("X-PAYMENT")) {
      throw new Error("Payment already attempted");
    }

    // Create payment payload (copy extensions from PaymentRequired)
    let paymentPayload;
    try {
      paymentPayload = await client.createPaymentPayload(paymentRequired);
    } catch (error) {
      let detail = "Unknown error";
      if (error instanceof Error) {
        detail = error.message.trim() ? error.message : error.name.trim() || "Error";
      }
      throw Object.assign(new Error(`Failed to create payment payload: ${detail}`), {
        cause: error,
      });
    }

    // Encode payment header
    const paymentHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);

    // Add payment headers to cloned request
    for (const [key, value] of Object.entries(paymentHeaders)) {
      clonedRequest.headers.set(key, value);
    }

    // Retry the request with payment
    const secondResponse = await fetch(clonedRequest.clone());

    // Fire payment response hooks and handle recovery
    const result = await httpClient.processPaymentResult(
      paymentPayload,
      name => secondResponse.headers.get(name),
      secondResponse.status,
    );

    if (result.recovered) {
      if (secondResponse.status === 402) {
        await readLimitedText(secondResponse, MAX_CONTROL_PLANE_RESPONSE_BYTES);
      }
      // Hook fixed state — retry with fresh payload (bounded to one recovery)
      const freshPayload = await client.createPaymentPayload(paymentRequired);
      const retryHeaders = httpClient.encodePaymentSignatureHeader(freshPayload);
      const retryRequest = clonedRequest;
      for (const [k, v] of Object.entries(retryHeaders)) {
        retryRequest.headers.set(k, v);
      }
      const retryResponse = await fetch(retryRequest);
      // Fire hooks on retry response — no further recovery to prevent loops
      await httpClient.processPaymentResult(
        freshPayload,
        name => retryResponse.headers.get(name),
        retryResponse.status,
      );
      return capReturnedPaymentRequired(retryResponse);
    }

    return capReturnedPaymentRequired(secondResponse);
  };
}

/**
 * Creates a payment-enabled fetch function from a configuration object.
 *
 * @param fetch - The fetch function to wrap (typically globalThis.fetch)
 * @param config - Configuration options including scheme registrations and selectors
 * @returns A wrapped fetch function that handles 402 responses automatically
 */
export function wrapFetchWithPaymentFromConfig(
  fetch: typeof globalThis.fetch,
  config: x402ClientConfig,
) {
  const client = x402Client.fromConfig(config);
  return wrapFetchWithPayment(fetch, client);
}

/** Client spend limits for one metered stream. */
export type PaymentStreamOptions = PaymentStreamLimits;

/**
 * An opened SSE stream. Iterate it once for application events; `summary` is set once the server
 * sends `x402-stream-end`.
 */
export type PaymentStreamResponse = AsyncIterable<SSEEvent> & {
  readonly response: Response;
  readonly summary?: StreamEndEvent;
};

/**
 * Thrown when a stream request does not end in a `2xx` `text/event-stream` response. A `402`
 * response is re-materialized with a bounded body.
 */
export class PaymentStreamOpenError extends Error {
  readonly response: Response;

  /**
   * Creates an open error.
   *
   * @param response - Final response from the resource server
   */
  constructor(response: Response) {
    super(
      `[x402] Payment stream did not open: HTTP ${response.status}, Content-Type ${response.headers.get("Content-Type") ?? "none"}`,
    );
    this.name = "PaymentStreamOpenError";
    this.response = response;
  }
}

/**
 * Enables metered x402 streaming over Server-Sent Events.
 *
 * Opens the stream (paying chunk 1 when the server answers `402`, and sending `PAYMENT-STREAM: v1`
 * when the offer carries `extra.stream`), then yields application events while paying each refill
 * offer with a `POST` to the original request URL. Single-payment and free SSE endpoints stream
 * through the same interface.
 *
 * @param fetch - The fetch function to wrap (typically globalThis.fetch)
 * @param client - Configured x402Client or x402HTTPClient instance for handling payments
 * @param options - Spend limits enforced on refill offers
 * @returns A function that opens a stream and resolves once the server responds
 *
 * @example
 * ```typescript
 * const fetchStream = wrapFetchWithPaymentStream(fetch, client, { maxTotal: "$0.05" });
 * const stream = await fetchStream("https://api.example.com/chat", { method: "POST", body });
 * for await (const event of stream) {
 *   console.log(event.data);
 * }
 * console.log(stream.summary);
 * ```
 *
 * @throws {PaymentStreamOpenError} If the final response is not a `2xx` event stream
 * @throws {PaymentStreamAbortError} While iterating, if a refill offer breaks pinned terms or limits
 */
export function wrapFetchWithPaymentStream(
  fetch: typeof globalThis.fetch,
  client: x402Client | x402HTTPClient,
  options?: PaymentStreamOptions,
) {
  const httpClient = client instanceof x402HTTPClient ? client : new x402HTTPClient(client);

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<PaymentStreamResponse> => {
    const request = new Request(input, init);
    if (!request.headers.has("Accept")) {
      request.headers.set("Accept", "text/event-stream");
    }
    const requestUrl = request.url;
    const clonedRequest = request.clone();

    const response = await fetch(request);
    if (response.status !== 402) {
      return openApplicationStream(response);
    }

    const paymentRequired = await readPaymentRequired(httpClient, response);
    const hookHeaders = await httpClient.handlePaymentRequired(paymentRequired, requestUrl);
    if (hookHeaders) {
      const hookRequest = clonedRequest.clone();
      for (const [key, value] of Object.entries(hookHeaders)) {
        hookRequest.headers.set(key, value);
      }
      const hookResponse = await fetch(hookRequest);
      if (hookResponse.status !== 402) {
        return openApplicationStream(hookResponse);
      }
      await hookResponse.body?.cancel();
    }

    if (clonedRequest.headers.has("PAYMENT-SIGNATURE") || clonedRequest.headers.has("X-PAYMENT")) {
      throw new Error("Payment already attempted");
    }

    const metered = isStreamingPaymentRequired(paymentRequired);
    const sendPaidOpen = async () => {
      const payload = await httpClient.createPaymentPayload(paymentRequired);
      const paidRequest = clonedRequest.clone();
      for (const [key, value] of Object.entries(httpClient.encodePaymentSignatureHeader(payload))) {
        paidRequest.headers.set(key, value);
      }
      if (metered) {
        paidRequest.headers.set(PAYMENT_STREAM_HEADER, PAYMENT_STREAM_VERSION);
      }
      const paidResponse = await fetch(paidRequest);
      // A metered open's receipts arrive in-stream, so its 2xx headers must not fire hooks too.
      const { recovered } =
        metered && paidResponse.ok
          ? { recovered: false }
          : await httpClient.processPaymentResult(
              payload,
              name => paidResponse.headers.get(name),
              paidResponse.status,
            );
      return { payload, response: paidResponse, recovered };
    };

    let paid = await sendPaidOpen();
    if (paid.recovered) {
      await paid.response.body?.cancel();
      paid = await sendPaidOpen();
    }

    if (!metered) {
      return openApplicationStream(paid.response);
    }
    const body = await requireEventStream(paid.response);
    const { payload } = paid;
    return toPaymentStream(paid.response, onSummary =>
      httpClient.consumePaymentStream({
        byteStream: readBody(body),
        initialPayload: payload,
        options,
        onSummary,
        sendRefill: async refillPayload => {
          const refillResponse = await fetch(
            new Request(requestUrl, {
              method: "POST",
              redirect: "error",
              headers: httpClient.encodePaymentSignatureHeader(refillPayload),
            }),
          );
          await refillResponse.body?.cancel();
          return { status: refillResponse.status };
        },
      }),
    );
  };
}

/**
 * Streams the application events of a response that needs no in-stream payments.
 *
 * @param response - Final response from the resource server
 * @returns The stream
 * @throws {PaymentStreamOpenError} If the response is not a `2xx` event stream
 */
async function openApplicationStream(response: Response): Promise<PaymentStreamResponse> {
  const body = await requireEventStream(response);
  return toPaymentStream(response, async function* () {
    for await (const frame of parseSSEStream(readBody(body))) {
      if (frame.kind === "application") {
        yield frame.event;
      }
    }
  });
}

/**
 * Returns the body of a `2xx` event-stream response.
 *
 * @param response - Final response from the resource server
 * @returns The response body
 * @throws {PaymentStreamOpenError} For any other response, after releasing its body
 */
async function requireEventStream(response: Response): Promise<ReadableStream<Uint8Array>> {
  const contentType = response.headers.get("Content-Type") ?? "";
  if (response.ok && response.body && contentType.includes("text/event-stream")) {
    return response.body;
  }
  if (response.status === 402) {
    throw new PaymentStreamOpenError(await capReturnedPaymentRequired(response));
  }
  await response.body?.cancel();
  throw new PaymentStreamOpenError(response);
}

/**
 * Wraps an event generator as a {@link PaymentStreamResponse}.
 *
 * @param response - Open response
 * @param events - Creates the event generator, given a callback that records the summary
 * @returns The stream
 */
function toPaymentStream(
  response: Response,
  events: (onSummary: (summary: StreamEndEvent) => void) => AsyncIterator<SSEEvent>,
): PaymentStreamResponse {
  let summary: StreamEndEvent | undefined;
  const iterator = events(value => {
    summary = value;
  });
  return {
    response,
    get summary() {
      return summary;
    },
    [Symbol.asyncIterator]: () => iterator,
  };
}

/**
 * Reads a Fetch body as an async iterable. Stopping early cancels the body, which closes the
 * connection.
 *
 * @param body - Response body
 * @yields Body chunks
 */
async function* readBody(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      yield value;
    }
  } finally {
    await reader.cancel();
  }
}

// Re-export types and utilities for convenience
export { x402Client, x402HTTPClient } from "@x402/core/client";
export type { HTTPResourceResponse } from "@x402/core/client";
export type {
  PaymentPolicy,
  SchemeRegistration,
  SelectPaymentRequirements,
  x402ClientConfig,
} from "@x402/core/client";
export {
  decodePaymentResponseHeader,
  PaymentStreamAbortError,
  ResponseBodyTooLargeError,
} from "@x402/core/http";
export type { PaymentStreamAbortReason, SSEEvent } from "@x402/core/http";
export type { StreamEndEvent, StreamEndReason } from "@x402/core/server";
export type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
