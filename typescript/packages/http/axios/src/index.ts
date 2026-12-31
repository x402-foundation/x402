import { x402Client, x402ClientConfig, x402HTTPClient } from "@x402/core/client";
import { MAX_CONTROL_PLANE_RESPONSE_BYTES, ResponseBodyTooLargeError } from "@x402/core/http";
import { type PaymentRequired } from "@x402/core/types";
import {
  AxiosError,
  CanceledError,
  type AxiosInstance,
  type AxiosResponse,
  type GenericAbortSignal,
  type InternalAxiosRequestConfig,
} from "axios";

type X402RetryConfig = InternalAxiosRequestConfig & { __is402Retry?: boolean };
type AxiosHeaderValue = string | string[];
type AxiosHeaderRecord = Record<string, AxiosHeaderValue>;

/**
 * Resolves the final absolute URL for an Axios 402 response.
 *
 * @param config - Original Axios request configuration
 * @param axiosInstance - Axios instance used to serialize the request URL
 * @param response - Axios error response, if present
 * @returns Absolute request URL (prefers final URL after redirects)
 */
function resolveAxiosRequestUrl(
  config: InternalAxiosRequestConfig,
  axiosInstance: AxiosInstance,
  response?: AxiosError["response"],
): string {
  const responseUrl =
    (response?.request as { responseURL?: string } | undefined)?.responseURL ??
    (response?.request as { res?: { responseUrl?: string } } | undefined)?.res?.responseUrl;

  if (responseUrl) {
    return responseUrl;
  }

  const url = config.url ?? "";
  if (config.baseURL) {
    try {
      return new URL(axiosInstance.getUri(config)).href;
    } catch {
      return url || config.baseURL;
    }
  }

  return axiosInstance.getUri(config);
}

/**
 * Clones Axios headers into a plain record so the caller's Axios instance can
 * normalize them for the retry request.
 *
 * @param headers - Headers from the caller's original Axios request config.
 * @returns Serializable headers for Axios to normalize in the caller's instance.
 */
function cloneAxiosHeaders(headers: InternalAxiosRequestConfig["headers"]): AxiosHeaderRecord {
  const source =
    typeof headers.toJSON === "function"
      ? (headers.toJSON() as Record<string, unknown>)
      : (headers as unknown as Record<string, unknown>);

  return Object.entries(source).reduce<AxiosHeaderRecord>((acc, [key, value]) => {
    if (value === undefined || value === null || typeof value === "function") {
      return acc;
    }

    // Axios joins a Cookie array with "; " in its HTTP adapter. String()
    // joins with "," and changes the cookie the paid retry sends.
    if (Array.isArray(value)) {
      // Keep empty strings. Axios joins them too, so "" + "locale=zh"
      // stays "; locale=zh" on the paid retry instead of "locale=zh".
      // Keep an empty array. Dropping Cookie: [] lets Axios merge an
      // instance default back in on the paid retry.
      acc[key] = value.filter((item): item is string => typeof item === "string");
      return acc;
    }

    acc[key] = String(value);
    return acc;
  }, {});
}

/**
 * Sets a header on a retry header record.
 *
 * @param headers - Headers object to update.
 * @param key - Header name.
 * @param value - Header value.
 */
function setAxiosHeader(headers: AxiosHeaderRecord, key: string, value: string): void {
  headers[key] = value;
}

/**
 * Ensures an Axios `response.data` value stays within the control-plane body cap.
 * Axios buffers response bodies, so byte length can be checked without streaming.
 *
 * @param data - Axios `response.data` for a payment-required or retry response
 * @param maxBytes - Maximum allowed body size in bytes
 * @throws {@link ResponseBodyTooLargeError} when the buffered body exceeds `maxBytes`
 */
function assertAxiosResponseBodyWithinLimit(
  data: unknown,
  maxBytes: number = MAX_CONTROL_PLANE_RESPONSE_BYTES,
): void {
  if (data == null) {
    return;
  }

  let byteLength: number;
  if (typeof data === "string") {
    byteLength = new TextEncoder().encode(data).byteLength;
  } else if (data instanceof ArrayBuffer) {
    byteLength = data.byteLength;
  } else if (data instanceof Uint8Array) {
    byteLength = data.byteLength;
  } else if (typeof Blob !== "undefined" && data instanceof Blob) {
    byteLength = data.size;
  } else {
    byteLength = new TextEncoder().encode(JSON.stringify(data)).byteLength;
  }

  if (byteLength > maxBytes) {
    throw new ResponseBodyTooLargeError(maxBytes);
  }
}

type NodeStreamBody = {
  pipe: unknown;
  on?: (event: string, listener: (...args: never[]) => void) => unknown;
  resume?: () => unknown;
  destroy?: (error?: Error) => unknown;
  getHeaders?: () => Record<string, string> | undefined;
};

// Headers a FormData implementation returns that Axios copies under
// `formDataHeaderPolicy: 'content-only'`; mirrors Axios core/setFormDataHeaders.js.
const FORM_DATA_CONTENT_HEADERS = ["content-type", "content-length"];

/**
 * Returns whether a request body is a Node stream, which Axios consumes on send.
 * Matches Axios's own `utils.isStream` (an object with `pipe`) so no body Axios
 * would treat as a stream is left unbuffered.
 *
 * @param data - Axios request `data`
 * @returns True for objects with `pipe`, the shape Axios treats as a stream
 */
function isNodeStreamBody(data: unknown): data is NodeStreamBody {
  return (
    typeof data === "object" && data !== null && typeof (data as NodeStreamBody).pipe === "function"
  );
}

/**
 * Reads a Node stream request body into a Buffer before the first send, so the
 * same bytes can be replayed on the paid retry. Settles once, bounds memory with
 * `maxBodyLength` while reading instead of after the whole body is buffered,
 * rejects when the stream is destroyed without ending (which emits `close` but
 * neither `end` nor `error`), and aborts when `signal` or `cancelToken` fires.
 *
 * @param stream - Stream body from the request config
 * @param options - Read limits and cancellation hooks
 * @param options.maxBodyLength - Maximum bytes to buffer, or -1 for unlimited
 * @param options.signal - The request's abort signal, if any
 * @param options.cancelToken - The request's Axios cancel token, if any
 * @returns The streamed bytes
 */
function readNodeStreamBody(
  stream: NodeStreamBody,
  options: {
    maxBodyLength: number;
    signal?: GenericAbortSignal;
    cancelToken?: InternalAxiosRequestConfig["cancelToken"];
  },
): Promise<Buffer> {
  const { maxBodyLength, signal, cancelToken } = options;
  return new Promise((resolve, reject) => {
    if (typeof stream.on !== "function") {
      reject(
        new AxiosError(
          "Cannot buffer a stream request body without an event interface",
          AxiosError.ERR_NOT_SUPPORT,
        ),
      );
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let onAbort: (() => void) | undefined;
    let onCancel: ((cancel: unknown) => void) | undefined;

    const cleanup = () => {
      if (signal && onAbort && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      if (cancelToken && onCancel) {
        cancelToken.unsubscribe(onCancel);
      }
    };
    const settle = (run: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      run();
    };
    const fail = (error: Error) => settle(() => reject(error));
    const finish = (body: Buffer) => settle(() => resolve(body));
    const abort = (error: Error) => {
      stream.destroy?.();
      fail(error);
    };

    if (signal?.aborted) {
      abort(new CanceledError());
      return;
    }
    if (signal && typeof signal.addEventListener === "function") {
      onAbort = () => abort(new CanceledError());
      signal.addEventListener("abort", onAbort);
    }
    if (cancelToken) {
      onCancel = cancel => abort(cancel instanceof Error ? cancel : new CanceledError());
      cancelToken.subscribe(onCancel);
    }

    stream.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const part = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += part.length;
      if (maxBodyLength > -1 && total > maxBodyLength) {
        abort(
          new AxiosError(
            "Request body larger than maxBodyLength limit",
            AxiosError.ERR_BAD_REQUEST,
          ),
        );
        return;
      }
      chunks.push(part);
    });
    stream.on("end", () => finish(Buffer.concat(chunks)));
    stream.on("error", (error: Error) => fail(error));
    stream.on("close", () => fail(new CanceledError("Request stream has been aborted")));
    stream.resume?.();
  });
}

/**
 * Applies a FormData implementation's headers (the multipart boundary) to the
 * request, honoring `config.formDataHeaderPolicy` the way Axios's
 * core/setFormDataHeaders.js does. Replacing the stream body with a Buffer stops
 * the Axios http adapter from applying these itself, so the policy is enforced here.
 *
 * @param config - Outgoing Axios request config
 * @param formHeaders - Headers returned by the FormData implementation
 */
function setFormDataRequestHeaders(
  config: InternalAxiosRequestConfig,
  formHeaders: Record<string, string> | undefined,
): void {
  if (config.formDataHeaderPolicy !== "content-only") {
    if (formHeaders) {
      config.headers.set(formHeaders);
    }
    return;
  }
  Object.entries(formHeaders || {}).forEach(([key, value]) => {
    if (FORM_DATA_CONTENT_HEADERS.includes(key.toLowerCase())) {
      config.headers.set(key, value);
    }
  });
}

/**
 * Buffers a stream request body before the first send. Axios reuses `config.data` for
 * the paid retry, and a consumed stream would send that retry with an empty body.
 * A `form-data` body's headers (the multipart boundary) are applied the way the Axios
 * http adapter applies them, since the adapter only reads them from the form object.
 *
 * @param config - Outgoing Axios request config
 * @returns The config, with a stream body replaced by its bytes
 */
async function bufferStreamRequestBody(
  config: InternalAxiosRequestConfig,
): Promise<InternalAxiosRequestConfig> {
  const data = config.data;
  if (isNodeStreamBody(data)) {
    if (typeof data.getHeaders === "function") {
      setFormDataRequestHeaders(config, data.getHeaders());
    }
    config.data = await readNodeStreamBody(data, {
      maxBodyLength: typeof config.maxBodyLength === "number" ? config.maxBodyLength : -1,
      signal: config.signal,
      cancelToken: config.cancelToken,
    });
  }
  return config;
}

/**
 * Clones an Axios internal request config so a retry can treat HTTP 402 as a successful
 * response status for validation (so the interceptor can handle payment flow).
 *
 * @param config - Original Axios request configuration for the outgoing request.
 * @returns Request config with copied headers and validateStatus that returns true for 402.
 */
function createX402RetryConfig(config: InternalAxiosRequestConfig): X402RetryConfig {
  const originalValidateStatus = config.validateStatus;

  return {
    ...config,
    headers: cloneAxiosHeaders(config.headers) as InternalAxiosRequestConfig["headers"],
    validateStatus: status => {
      if (status === 402) {
        return true;
      }

      return originalValidateStatus
        ? originalValidateStatus(status)
        : status >= 200 && status < 300;
    },
  };
}

type PaidRequestOutcome = {
  response: AxiosResponse;
  /** The Axios rejection to rethrow once payment response hooks have run. */
  error?: AxiosError;
};

/**
 * Checks whether a rejection is an Axios error that carries an HTTP response.
 *
 * @param error - Value thrown by `axiosInstance.request`
 * @returns True when the error has a response whose headers and status can be read
 */
function isAxiosErrorWithResponse(
  error: unknown,
): error is AxiosError & { response: AxiosResponse } {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as AxiosError).isAxiosError === true &&
    (error as AxiosError).response !== undefined
  );
}

/**
 * Sends a paid request and returns its response even when Axios rejects it.
 *
 * Paid retries keep the caller's `validateStatus`, so HTTP errors such as 400 or 500
 * reject. The response is still needed to fire payment response hooks, so the
 * rejection is returned alongside it and rethrown by the caller afterwards.
 *
 * @param axiosInstance - Axios instance used to send the request
 * @param config - Request configuration carrying the payment headers
 * @returns The response, plus the Axios error when the status was rejected
 */
async function sendPaidRequest(
  axiosInstance: AxiosInstance,
  config: X402RetryConfig,
): Promise<PaidRequestOutcome> {
  try {
    return { response: await axiosInstance.request(config) };
  } catch (error) {
    if (isAxiosErrorWithResponse(error)) {
      return { response: error.response, error };
    }
    throw error;
  }
}

/**
 * Wraps an Axios instance with x402 payment handling.
 *
 * This function adds an interceptor to automatically handle 402 Payment Required responses
 * by creating and sending payment headers. It will:
 * 1. Intercept 402 responses
 * 2. Parse the payment requirements
 * 3. Create a payment header using the configured x402HTTPClient
 * 4. Retry the request with the payment header
 *
 * @param axiosInstance - The Axios instance to wrap
 * @param client - Configured x402Client instance for handling payments
 * @returns The wrapped Axios instance that handles 402 responses automatically
 *
 * @example
 * ```typescript
 * import axios from 'axios';
 * import { wrapAxiosWithPayment, x402Client } from '@x402/axios';
 * import { ExactEvmScheme } from '@x402/evm';
 * import { privateKeyToAccount } from 'viem/accounts';
 *
 * const account = privateKeyToAccount('0x...');
 * const client = new x402Client()
 *   .register('eip155:*', new ExactEvmScheme(account));
 *
 * const api = wrapAxiosWithPayment(axios.create(), client);
 *
 * // Make a request that may require payment
 * const response = await api.get('https://api.example.com/paid-endpoint');
 * ```
 *
 * @throws {Error} If no schemes are provided
 * @throws {Error} If the request configuration is missing
 * @throws {Error} If a payment has already been attempted for this request
 * @throws {Error} If there's an error creating the payment header
 */
export function wrapAxiosWithPayment(
  axiosInstance: AxiosInstance,
  client: x402Client | x402HTTPClient,
): AxiosInstance {
  const httpClient = client instanceof x402HTTPClient ? client : new x402HTTPClient(client);

  axiosInstance.interceptors.request.use(bufferStreamRequestBody);

  axiosInstance.interceptors.response.use(
    response => {
      if (response.status === 402) {
        assertAxiosResponseBodyWithinLimit(response.data);
      }
      return response;
    },
    async (error: AxiosError) => {
      if (!error.response || error.response.status !== 402) {
        return Promise.reject(error);
      }

      const originalConfig = error.config;
      if (!originalConfig || !originalConfig.headers) {
        return Promise.reject(new Error("Missing axios request configuration"));
      }

      // Check if this is already a retry to prevent infinite loops
      if ((originalConfig as X402RetryConfig).__is402Retry) {
        assertAxiosResponseBodyWithinLimit(error.response.data);
        return Promise.reject(error);
      }

      try {
        const response = error.response;
        assertAxiosResponseBodyWithinLimit(response.data);

        // Parse payment requirements from response
        let paymentRequired: PaymentRequired;
        try {
          // Create getHeader function for case-insensitive header lookup
          const getHeader = (name: string) => {
            const value = response.headers[name] ?? response.headers[name.toLowerCase()];
            return typeof value === "string" ? value : undefined;
          };

          // Try to get from headers first (v2), then from body (v1)
          const body = response.data as PaymentRequired | undefined;

          paymentRequired = httpClient.getPaymentRequiredResponse(getHeader, body);
        } catch (parseError) {
          return Promise.reject(
            new Error(
              `Failed to parse payment requirements: ${parseError instanceof Error ? parseError.message : "Unknown error"}`,
            ),
          );
        }

        // Run payment required hooks
        const requestUrl = resolveAxiosRequestUrl(originalConfig, axiosInstance, error.response);
        const hookHeaders = await httpClient.handlePaymentRequired(paymentRequired, requestUrl);
        if (hookHeaders) {
          const hookConfig = createX402RetryConfig(originalConfig);
          Object.entries(hookHeaders).forEach(([key, value]) => {
            setAxiosHeader(hookConfig.headers, key, value);
          });
          const hookResponse = await axiosInstance.request(hookConfig);
          if (hookResponse.status !== 402) {
            return hookResponse; // Hook succeeded
          }
          assertAxiosResponseBodyWithinLimit(hookResponse.data);
          // The hook's retry returned another 402 whose requirements may
          // differ from the first offer. Re-parse them so payment is created
          // from the latest 402, not the superseded one (#3582). The body-size
          // guard above already applies, so hookResponse.data is bounded.
          try {
            const getHookHeader = (name: string) => {
              const value = hookResponse.headers[name] ?? hookResponse.headers[name.toLowerCase()];
              return typeof value === "string" ? value : undefined;
            };
            const hookBody = hookResponse.data as PaymentRequired | undefined;
            paymentRequired = httpClient.getPaymentRequiredResponse(getHookHeader, hookBody);
          } catch (parseError) {
            return Promise.reject(
              Object.assign(
                new Error(
                  `Failed to parse payment requirements: ${parseError instanceof Error ? parseError.message : "Unknown error"}`,
                ),
                { cause: parseError },
              ),
            );
          }
        }

        // Create payment payload
        let paymentPayload;
        try {
          paymentPayload = await client.createPaymentPayload(paymentRequired);
        } catch (paymentError) {
          let detail = "Unknown error";
          if (paymentError instanceof Error) {
            detail = paymentError.message.trim()
              ? paymentError.message
              : paymentError.name.trim() || "Error";
          }
          return Promise.reject(new Error(`Failed to create payment payload: ${detail}`));
        }

        // Encode payment header
        const paymentHeaders = httpClient.encodePaymentSignatureHeader(paymentPayload);

        const paidConfig = createX402RetryConfig(originalConfig);
        paidConfig.__is402Retry = true;

        // Add payment headers to the request
        Object.entries(paymentHeaders).forEach(([key, value]) => {
          setAxiosHeader(paidConfig.headers, key, value);
        });

        // Retry the request with payment. HTTP error statuses are kept so the payment
        // response hooks below run before the rejection is rethrown.
        const paidOutcome = await sendPaidRequest(axiosInstance, paidConfig);
        const secondResponse = paidOutcome.response;
        if (secondResponse.status === 402) {
          assertAxiosResponseBodyWithinLimit(secondResponse.data);
        }

        // Fire payment response hooks and handle recovery
        const getResponseHeader = (name: string) => {
          const value = secondResponse.headers[name] ?? secondResponse.headers[name.toLowerCase()];
          return typeof value === "string" ? value : undefined;
        };
        const result = await httpClient.processPaymentResult(
          paymentPayload,
          getResponseHeader,
          secondResponse.status,
        );

        if (result.recovered) {
          // Retry once with a fresh payload after recovery.
          const freshPayload = await client.createPaymentPayload(paymentRequired);
          const retryHeaders = httpClient.encodePaymentSignatureHeader(freshPayload);
          const retryConfig = createX402RetryConfig(originalConfig);
          Object.entries(retryHeaders).forEach(([key, value]) => {
            setAxiosHeader(retryConfig.headers, key, value);
          });
          const retryOutcome = await sendPaidRequest(axiosInstance, retryConfig);
          const retryResponse = retryOutcome.response;
          if (retryResponse.status === 402) {
            assertAxiosResponseBodyWithinLimit(retryResponse.data);
          }
          // Process the final retry result without another recovery attempt.
          const getRetryHeader = (name: string) => {
            const value = retryResponse.headers[name] ?? retryResponse.headers[name.toLowerCase()];
            return typeof value === "string" ? value : undefined;
          };
          await httpClient.processPaymentResult(freshPayload, getRetryHeader, retryResponse.status);
          if (retryOutcome.error) {
            throw retryOutcome.error;
          }
          return retryResponse;
        }

        if (paidOutcome.error) {
          throw paidOutcome.error;
        }
        return secondResponse;
      } catch (retryError) {
        return Promise.reject(retryError);
      }
    },
  );

  return axiosInstance;
}

/**
 * Wraps an Axios instance with x402 payment handling using a configuration object.
 *
 * @param axiosInstance - The Axios instance to wrap
 * @param config - Configuration options including scheme registrations and selectors
 * @returns The wrapped Axios instance that handles 402 responses automatically
 *
 * @example
 * ```typescript
 * import axios from 'axios';
 * import { wrapAxiosWithPaymentFromConfig } from '@x402/axios';
 * import { ExactEvmScheme } from '@x402/evm';
 * import { privateKeyToAccount } from 'viem/accounts';
 *
 * const account = privateKeyToAccount('0x...');
 *
 * const api = wrapAxiosWithPaymentFromConfig(axios.create(), {
 *   schemes: [
 *     { network: 'eip155:*', client: new ExactEvmScheme(account) }
 *   ]
 * });
 *
 * const response = await api.get('https://api.example.com/paid-endpoint');
 * ```
 */
export function wrapAxiosWithPaymentFromConfig(
  axiosInstance: AxiosInstance,
  config: x402ClientConfig,
): AxiosInstance {
  const client = x402Client.fromConfig(config);
  return wrapAxiosWithPayment(axiosInstance, client);
}

// Re-export types and utilities for convenience
export { x402Client, x402HTTPClient } from "@x402/core/client";
export type {
  HTTPResourceResponse,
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
