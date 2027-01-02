import { x402Client, x402ClientConfig, x402HTTPClient } from "@x402/core/client";
import { MAX_CONTROL_PLANE_RESPONSE_BYTES, readLimitedText } from "@x402/core/http";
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
 * Context passed to a caller-owned paid-response validator.
 */
export type ValidatePaidResponseContext = {
  paymentRequired: PaymentRequired;
  recovered: boolean;
};

/**
 * Optional caller-owned check of the final non-402 response after a payment attempt.
 *
 * Includes HTTP errors and responses without settlement receipts. Release acquired body readers
 * before validation completes, and do not await body or reader cancellation inside the callback.
 *
 * @param response - Clone of the final response; reading it leaves the returned response unread
 * @param context - Payment requirements and whether this was the recovery path
 */
export type ValidatePaidResponse = (
  response: Response,
  context: ValidatePaidResponseContext,
) => void | Promise<void>;

/**
 * Optional behavior for wrapFetchWithPayment.
 */
export type WrapFetchWithPaymentOptions = {
  /** Checks final non-402 responses after a payment attempt. Omit to keep current behavior. */
  validatePaidResponse?: ValidatePaidResponse;
};

/**
 * Evidence retained when paid-response validation fails.
 */
export type PaidResponseValidationErrorDetails = {
  response: Response;
  paymentRequired: PaymentRequired;
  recovered: boolean;
  paymentResponseHeader?: string;
  cause?: unknown;
};

/**
 * Thrown when a paid response fails caller-owned validation or cannot be cloned.
 *
 * The transport does not retry or create another payment after this error.
 */
export class PaidResponseValidationError extends Error {
  readonly paymentRequired: PaymentRequired;
  readonly paymentResponseHeader?: string;
  readonly recovered: boolean;
  readonly response: Response;

  /**
   * Creates an evidence-preserving paid-response validation error.
   *
   * @param message - Validation failure message
   * @param details - Original response, payment requirements, recovery flag, pre-validator PAYMENT-RESPONSE, and cause
   */
  constructor(message: string, details: PaidResponseValidationErrorDetails) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "PaidResponseValidationError";
    this.response = details.response;
    this.paymentRequired = details.paymentRequired;
    this.recovered = details.recovered;
    this.paymentResponseHeader = details.paymentResponseHeader;
  }
}

/**
 * Runs the caller-owned validator against a clone of a paid response.
 *
 * @param validator - Caller-supplied validator
 * @param response - Original paid response about to be returned
 * @param context - Payment requirements and recovery flag
 */
async function applyValidatePaidResponse(
  validator: ValidatePaidResponse,
  response: Response,
  context: ValidatePaidResponseContext,
): Promise<void> {
  const evidence = {
    response,
    paymentRequired: context.paymentRequired,
    recovered: context.recovered,
    paymentResponseHeader:
      response.headers.get("PAYMENT-RESPONSE") ??
      response.headers.get("X-PAYMENT-RESPONSE") ??
      undefined,
  };

  let detachedResponse: Response;
  try {
    detachedResponse = response.clone();
  } catch (error) {
    throw new PaidResponseValidationError("Paid response cannot be detached for validation", {
      ...evidence,
      cause: error,
    });
  }

  try {
    await validator(detachedResponse, context);
  } catch (error) {
    const message =
      error instanceof Error && error.message ? error.message : "Paid response validation failed";
    throw new PaidResponseValidationError(message, { ...evidence, cause: error });
  } finally {
    const body = detachedResponse.body;
    if (body && !body.locked) {
      // Tee cancellation can wait for the caller's branch to finish.
      void body.cancel().catch(() => {});
    }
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
 * @param options - Optional paid-response validation; see WrapFetchWithPaymentOptions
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
 * @throws {PaidResponseValidationError} If the optional paid-response validator rejects
 */
export function wrapFetchWithPayment(
  fetch: typeof globalThis.fetch,
  client: x402Client | x402HTTPClient,
  options?: WrapFetchWithPaymentOptions,
) {
  const httpClient = client instanceof x402HTTPClient ? client : new x402HTTPClient(client);
  const validatePaidResponse = options?.validatePaidResponse;

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const clonedRequest = request.clone();

    const response = await fetch(request);

    if (response.status !== 402) {
      return response;
    }

    const responseText = await readLimitedText(response, MAX_CONTROL_PLANE_RESPONSE_BYTES);

    // Parse payment requirements from response
    let paymentRequired: PaymentRequired;
    try {
      // Create getHeader function for case-insensitive header lookup
      const getHeader = (name: string) => response.headers.get(name);

      // Try to get from headers first (v2), then from body (v1)
      let body: PaymentRequired | undefined;
      try {
        if (responseText) {
          body = JSON.parse(responseText) as PaymentRequired;
        }
      } catch {
        // Ignore JSON parse errors - might be header-only response
      }

      paymentRequired = httpClient.getPaymentRequiredResponse(getHeader, body);
    } catch (error) {
      throw Object.assign(
        new Error(
          `Failed to parse payment requirements: ${error instanceof Error ? error.message : "Unknown error"}`,
        ),
        { cause: error },
      );
    }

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
      // A terminal 402 is protocol evidence, not a paid application result.
      if (validatePaidResponse && retryResponse.status !== 402) {
        await applyValidatePaidResponse(validatePaidResponse, retryResponse, {
          paymentRequired,
          recovered: true,
        });
      }
      return capReturnedPaymentRequired(retryResponse);
    }

    if (validatePaidResponse && secondResponse.status !== 402) {
      await applyValidatePaidResponse(validatePaidResponse, secondResponse, {
        paymentRequired,
        recovered: false,
      });
    }
    return capReturnedPaymentRequired(secondResponse);
  };
}

/**
 * Creates a payment-enabled fetch function from a configuration object.
 *
 * @param fetch - The fetch function to wrap (typically globalThis.fetch)
 * @param config - Configuration options including scheme registrations and selectors
 * @param options - Same options as wrapFetchWithPayment
 * @returns A wrapped fetch function that handles 402 responses automatically
 */
export function wrapFetchWithPaymentFromConfig(
  fetch: typeof globalThis.fetch,
  config: x402ClientConfig,
  options?: WrapFetchWithPaymentOptions,
) {
  const client = x402Client.fromConfig(config);
  return wrapFetchWithPayment(fetch, client, options);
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
export { decodePaymentResponseHeader, ResponseBodyTooLargeError } from "@x402/core/http";
export type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
