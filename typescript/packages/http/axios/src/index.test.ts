import axios, {
  AxiosError,
  AxiosHeaders,
  AxiosInstance,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from "axios";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { wrapAxiosWithPayment, wrapAxiosWithPaymentFromConfig } from "./index";
import type { x402Client, x402ClientConfig } from "@x402/core/client";
import { MAX_CONTROL_PLANE_RESPONSE_BYTES, ResponseBodyTooLargeError } from "@x402/core/http";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";

// Mock the @x402/core/client module
vi.mock("@x402/core/client", () => {
  const MockX402HTTPClient = vi.fn();
  MockX402HTTPClient.prototype.getPaymentRequiredResponse = vi.fn();
  MockX402HTTPClient.prototype.encodePaymentSignatureHeader = vi.fn();
  MockX402HTTPClient.prototype.handlePaymentRequired = vi.fn();
  MockX402HTTPClient.prototype.processPaymentResult = vi.fn();

  const MockX402Client = vi.fn() as ReturnType<typeof vi.fn> & {
    fromConfig: ReturnType<typeof vi.fn>;
  };
  MockX402Client.prototype.createPaymentPayload = vi.fn();
  MockX402Client.fromConfig = vi.fn();

  return {
    x402HTTPClient: MockX402HTTPClient,
    x402Client: MockX402Client,
  };
});

describe("wrapAxiosWithPayment()", () => {
  let mockAxiosClient: AxiosInstance;
  let mockClient: x402Client;
  let interceptor: (error: AxiosError) => Promise<AxiosResponse>;

  const validPaymentRequired: PaymentRequired = {
    x402Version: 2,
    resource: {
      url: "https://api.example.com/resource",
      description: "Test payment",
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:84532" as const,
        amount: "1000000",
        asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        payTo: "0x1234567890123456789012345678901234567890",
        maxTimeoutSeconds: 300,
        extra: {},
      } as PaymentRequirements,
    ],
  };

  const validPaymentPayload: PaymentPayload = {
    x402Version: 2,
    resource: validPaymentRequired.resource,
    accepted: validPaymentRequired.accepts[0],
    payload: { signature: "0xmocksignature" },
  };

  const createErrorConfig = (isRetry = false): InternalAxiosRequestConfig =>
    ({
      headers: new AxiosHeaders(),
      url: "https://api.example.com",
      method: "GET",
      ...(isRetry ? { __is402Retry: true } : {}),
    }) as InternalAxiosRequestConfig;

  const createAxiosError = (
    status: number,
    config?: InternalAxiosRequestConfig,
    data?: PaymentRequired | Uint8Array | string,
    headers?: Record<string, string>,
  ): AxiosError => {
    return new AxiosError(
      "Error",
      "ERROR",
      config,
      {},
      {
        status,
        statusText: status === 402 ? "Payment Required" : "Not Found",
        data,
        headers: headers || {},
        config: config || createErrorConfig(),
      },
    );
  };

  const createAxiosResponse = (
    status: number,
    data?: unknown,
    headers?: Record<string, string>,
  ): AxiosResponse =>
    ({
      status,
      statusText: status === 402 ? "Payment Required" : "OK",
      data,
      headers: headers || {},
      config: createErrorConfig(),
    }) as AxiosResponse;

  beforeEach(async () => {
    vi.resetAllMocks();

    // Mock axios client
    mockAxiosClient = {
      interceptors: {
        request: {
          use: vi.fn(),
        },
        response: {
          use: vi.fn(),
        },
      },
      request: vi.fn(),
      getUri: axios.getUri,
    } as unknown as AxiosInstance;

    // Create mock client
    const { x402Client: MockX402Client, x402HTTPClient: MockX402HTTPClient } = await import(
      "@x402/core/client"
    );

    mockClient = new MockX402Client() as unknown as x402Client;

    // Setup default mock implementations
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockResolvedValue(
      validPaymentPayload,
    );

    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockReturnValue(validPaymentRequired);
    (
      MockX402HTTPClient.prototype.encodePaymentSignatureHeader as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      "PAYMENT-SIGNATURE": "encoded-payment-header",
    });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);
    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ recovered: false });

    // Set up the interceptor
    wrapAxiosWithPayment(mockAxiosClient, mockClient);
    interceptor = (mockAxiosClient.interceptors.response.use as ReturnType<typeof vi.fn>).mock
      .calls[0][1];
  });

  it("uses the updated 402 requirements after an onPaymentRequired hook retry (#3582)", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");

    const updatedPaymentRequired: PaymentRequired = {
      ...validPaymentRequired,
      accepts: [{ ...validPaymentRequired.accepts[0], amount: "2000000" } as PaymentRequirements],
    };

    (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(validPaymentRequired)
      .mockReturnValueOnce(updatedPaymentRequired);
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-Alt-Auth": "token" });

    const successResponse = { data: "success" } as AxiosResponse;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        status: 402,
        headers: { "PAYMENT-REQUIRED": "second" },
        data: updatedPaymentRequired,
      } as unknown as AxiosResponse)
      .mockResolvedValueOnce(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired, {
      "PAYMENT-REQUIRED": "first",
    });

    const result = await interceptor(error);

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(updatedPaymentRequired);
  });

  it("reads the hook retry 402 through the case-insensitive header getter (#3582)", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");

    const updatedPaymentRequired: PaymentRequired = {
      ...validPaymentRequired,
      accepts: [{ ...validPaymentRequired.accepts[0], amount: "2000000" } as PaymentRequirements],
    };
    const lookups: Record<string, string | undefined> = {};

    (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(validPaymentRequired)
      .mockImplementationOnce((getHeader: (name: string) => string | undefined) => {
        lookups["exact"] = getHeader("x-offer");
        lookups["fallback"] = getHeader("X-OFFER");
        lookups["nonString"] = getHeader("X-COUNT");
        lookups["absent"] = getHeader("X-MISSING");
        return updatedPaymentRequired;
      });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-Alt-Auth": "token" });

    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        status: 402,
        headers: { "x-offer": "base64-offer", "X-COUNT": 3 },
        data: updatedPaymentRequired,
      } as unknown as AxiosResponse)
      .mockResolvedValueOnce({ data: "success" } as AxiosResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired, {
      "PAYMENT-REQUIRED": "first",
    });

    await interceptor(error);

    expect(lookups).toEqual({
      exact: "base64-offer",
      fallback: "base64-offer",
      nonString: undefined,
      absent: undefined,
    });
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(updatedPaymentRequired);
  });

  it("rejects when the hook retry 402 requirements cannot be parsed (#3582)", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");

    (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(validPaymentRequired)
      .mockImplementationOnce(() => {
        throw new Error("invalid payment required header");
      });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-Alt-Auth": "token" });

    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 402,
      headers: {},
      data: undefined,
    } as unknown as AxiosResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired, {
      "PAYMENT-REQUIRED": "first",
    });

    const caught = await interceptor(error).catch(e => e);

    expect(caught.message).toBe(
      "Failed to parse payment requirements: invalid payment required header",
    );
    expect(caught.cause).toBeInstanceOf(Error);
    expect((caught.cause as Error).message).toBe("invalid payment required header");
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("should return the axios client instance", () => {
    const result = wrapAxiosWithPayment(mockAxiosClient, mockClient);
    expect(result).toBe(mockAxiosClient);
  });

  it("should set up response interceptor", () => {
    expect(mockAxiosClient.interceptors.response.use).toHaveBeenCalled();
  });

  it("should pass through successful responses", async () => {
    const successHandler = (mockAxiosClient.interceptors.response.use as ReturnType<typeof vi.fn>)
      .mock.calls[0][0];
    const response = { status: 200, data: "success" } as AxiosResponse;
    expect(successHandler(response)).toBe(response);
  });

  it("should not handle non-402 errors", async () => {
    const error = createAxiosError(404);
    await expect(interceptor(error)).rejects.toBe(error);
  });

  it("should not handle errors without response", async () => {
    const error = new AxiosError("Network Error", "ECONNREFUSED");
    await expect(interceptor(error)).rejects.toBe(error);
  });

  it("should handle 402 errors and retry with payment header", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = { data: "success" } as AxiosResponse;

    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired, {
      "PAYMENT-REQUIRED": "encoded-payment-required",
    });

    const result = await interceptor(error);

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalled();
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(validPaymentRequired);
    expect(MockX402HTTPClient.prototype.encodePaymentSignatureHeader).toHaveBeenCalledWith(
      validPaymentPayload,
    );
    expect(mockAxiosClient.request).toHaveBeenCalled();

    // Verify the retry config has payment headers and retry flag
    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.__is402Retry).toBe(true);
  });

  it("keeps a Cookie array so Axios can join it with semicolons on the paid retry", async () => {
    const successResponse = { data: "success" } as AxiosResponse;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const config = createErrorConfig();
    config.headers.set("Cookie", ["session=demo", "locale=zh"]);
    config.headers.set("X-Trace", "keep-me");

    await interceptor(createAxiosError(402, config, validPaymentRequired));

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.headers.Cookie).toEqual(["session=demo", "locale=zh"]);
    expect(retryConfig.headers["X-Trace"]).toBe("keep-me");
    expect(retryConfig.headers["PAYMENT-SIGNATURE"]).toBe("encoded-payment-header");
  });

  it("keeps empty Cookie array elements so the paid retry matches native join", async () => {
    const successResponse = { data: "success" } as AxiosResponse;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const config = createErrorConfig();
    config.headers.set("Cookie", ["", "locale=zh"]);

    await interceptor(createAxiosError(402, config, validPaymentRequired));

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.headers.Cookie).toEqual(["", "locale=zh"]);
  });

  it("keeps an empty Cookie array so it still overrides an instance default", async () => {
    const successResponse = { data: "success" } as AxiosResponse;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const config = createErrorConfig();
    config.headers.set("Cookie", []);

    await interceptor(createAxiosError(402, config, validPaymentRequired));

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.headers.Cookie).toEqual([]);
  });

  it("should not retry if already retried", async () => {
    const error = createAxiosError(402, createErrorConfig(true), validPaymentRequired);
    await expect(interceptor(error)).rejects.toBe(error);
  });

  it("should reject if missing request config", async () => {
    const error = createAxiosError(402, undefined, validPaymentRequired);
    await expect(interceptor(error)).rejects.toThrow("Missing axios request configuration");
  });

  it("should reject if missing headers in config", async () => {
    const configWithoutHeaders = {
      url: "https://api.example.com",
      method: "GET",
    } as InternalAxiosRequestConfig;

    const error = createAxiosError(402, configWithoutHeaders, validPaymentRequired);
    await expect(interceptor(error)).rejects.toThrow("Missing axios request configuration");
  });

  it("should reject with descriptive error if payment requirements parsing fails", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw new Error("Invalid payment header format");
    });

    const error = createAxiosError(402, createErrorConfig(), undefined);
    await expect(interceptor(error)).rejects.toThrow(
      "Failed to parse payment requirements: Invalid payment header format",
    );
  });

  it("should reject with descriptive error if payment payload creation fails", async () => {
    const paymentError = new Error("Insufficient funds");
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue(paymentError);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    await expect(interceptor(error)).rejects.toThrow(
      "Failed to create payment payload: Insufficient funds",
    );
  });

  it.each(["", "   "])(
    "should name the exception type when payment creation fails with a blank message (%j)",
    async blank => {
      const timeout = new Error(blank);
      timeout.name = "TimeoutError";
      (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue(timeout);

      const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
      const caught = await interceptor(error).catch(rejection => rejection);

      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toBe("Failed to create payment payload: TimeoutError");
    },
  );

  it("should reject with generic error message for unknown parsing errors", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw "String error"; // Non-Error thrown
    });

    const error = createAxiosError(402, createErrorConfig(), undefined);
    await expect(interceptor(error)).rejects.toThrow(
      "Failed to parse payment requirements: Unknown error",
    );
  });

  it("should reject with generic error message for unknown payment creation errors", async () => {
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue("String error");

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    await expect(interceptor(error)).rejects.toThrow(
      "Failed to create payment payload: Unknown error",
    );
  });

  it("should handle v1 payment responses from body", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = { data: "success" } as AxiosResponse;

    const v1PaymentRequired: PaymentRequired = {
      ...validPaymentRequired,
      x402Version: 1,
    };

    const v1PaymentPayload: PaymentPayload = {
      ...validPaymentPayload,
      x402Version: 1,
    };

    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockReturnValue(v1PaymentRequired);
    (
      MockX402HTTPClient.prototype.encodePaymentSignatureHeader as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      "X-PAYMENT": "v1-payment-header",
    });
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockResolvedValue(
      v1PaymentPayload,
    );
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, createErrorConfig(), v1PaymentRequired);

    const result = await interceptor(error);

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.encodePaymentSignatureHeader).toHaveBeenCalledWith(
      v1PaymentPayload,
    );
  });

  it("should propagate retry errors", async () => {
    const retryError = new Error("Retry failed");
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockRejectedValue(retryError);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);

    await expect(interceptor(error)).rejects.toBe(retryError);
  });

  it("should not inject Access-Control-Expose-Headers into retry requests", async () => {
    const successResponse = { data: "success" } as AxiosResponse;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);

    await interceptor(error);

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.headers["Access-Control-Expose-Headers"]).toBeUndefined();
  });

  it("should clone retry headers into a serializable record", async () => {
    /**
     * Minimal axios-like headers object with a Map-backed set and JSON serialization.
     */
    class CallerAxiosHeaders {
      private readonly values = new Map<string, string>();

      /**
       * Stores a header name/value pair.
       *
       * @param key - Header name
       * @param value - Header value
       */
      set(key: string, value: string): void {
        this.values.set(key, value);
      }

      /**
       * Returns headers as a plain object for JSON-style cloning.
       *
       * @returns Header entries as a string record
       */
      toJSON(): Record<string, string> {
        return Object.fromEntries(this.values);
      }
    }

    const successResponse = { data: "success" } as AxiosResponse;
    const config = createErrorConfig();
    const callerHeaders = new CallerAxiosHeaders();
    callerHeaders.set("Accept", "application/json");
    config.headers = callerHeaders as unknown as InternalAxiosRequestConfig["headers"];
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, config, validPaymentRequired);
    await interceptor(error);

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.headers).not.toBeInstanceOf(CallerAxiosHeaders);
    expect(retryConfig.headers).not.toBe(callerHeaders);
    expect(retryConfig.headers).toEqual(
      expect.objectContaining({
        Accept: "application/json",
        "PAYMENT-SIGNATURE": "encoded-payment-header",
      }),
    );
    expect(Object.values(retryConfig.headers).some(value => typeof value === "function")).toBe(
      false,
    );
  });

  it("should recover from a corrective 402 paid retry with one fresh payload retry", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const correctiveResponse = createAxiosResponse(402, validPaymentRequired, {
      "PAYMENT-REQUIRED": "corrective-payment-required",
    });
    const successResponse = createAxiosResponse(
      200,
      { data: "success" },
      {
        "PAYMENT-RESPONSE": "settled",
      },
    );
    const freshPaymentPayload: PaymentPayload = {
      ...validPaymentPayload,
      payload: { signature: "0xfreshsignature" },
    };

    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(validPaymentPayload)
      .mockResolvedValueOnce(freshPaymentPayload);
    (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ recovered: true })
      .mockResolvedValueOnce({ recovered: false });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(correctiveResponse)
      .mockResolvedValueOnce(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    const result = await interceptor(error);

    expect(result).toBe(successResponse);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(2);
    for (const [config] of (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls) {
      expect(config.headers["Access-Control-Expose-Headers"]).toBeUndefined();
      expect(config.headers["PAYMENT-SIGNATURE"]).toBeDefined();
    }
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(2);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(2);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenNthCalledWith(
      1,
      validPaymentPayload,
      expect.any(Function),
      402,
    );
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenNthCalledWith(
      2,
      freshPaymentPayload,
      expect.any(Function),
      200,
    );
  });

  it("should return a corrective 402 paid retry when recovery does not run", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const correctiveResponse = createAxiosResponse(402, validPaymentRequired, {
      "PAYMENT-REQUIRED": "corrective-payment-required",
    });

    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(correctiveResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    const result = await interceptor(error);

    expect(result).toBe(correctiveResponse);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(1);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(1);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledWith(
      validPaymentPayload,
      expect.any(Function),
      402,
    );
  });

  it("should preserve caller validateStatus for non-402 retry statuses", async () => {
    const successResponse = createAxiosResponse(200, { data: "success" });
    const config = createErrorConfig();
    config.validateStatus = status => status === 409;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, config, validPaymentRequired);
    await interceptor(error);

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.validateStatus(402)).toBe(true);
    expect(retryConfig.validateStatus(409)).toBe(true);
    expect(retryConfig.validateStatus(200)).toBe(false);
    expect(retryConfig.validateStatus(500)).toBe(false);
  });

  it("should fall through to paid retry when hook retry returns 402", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const hookResponse = createAxiosResponse(402, validPaymentRequired, {
      "PAYMENT-REQUIRED": "hook-payment-required",
    });
    const successResponse = createAxiosResponse(200, { data: "success" });

    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-HOOK": "handled" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(hookResponse)
      .mockResolvedValueOnce(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    const result = await interceptor(error);

    expect(result).toBe(successResponse);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(2);
    const hookConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const paidConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(hookConfig.validateStatus(402)).toBe(true);
    expect(hookConfig.headers["X-HOOK"]).toBe("handled");
    expect(paidConfig.headers["PAYMENT-SIGNATURE"]).toBe("encoded-payment-header");
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(validPaymentRequired);
  });

  it("rejects an oversized initial 402 response", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const oversizedBody = new Uint8Array(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1);

    const error = await interceptor(
      createAxiosError(402, createErrorConfig(), oversizedBody),
    ).catch(caught => caught as Error);

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(mockAxiosClient.request).not.toHaveBeenCalled();
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).not.toHaveBeenCalled();
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("rejects an oversized auth-retry 402 response", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const oversizedBody = "x".repeat(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1);

    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-HOOK": "handled" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      createAxiosResponse(402, oversizedBody),
    );

    const error = await interceptor(
      createAxiosError(402, createErrorConfig(), validPaymentRequired),
    ).catch(caught => caught as Error);

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(1);
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("rejects an oversized paid-retry 402 response", async () => {
    const oversizedBody = "x".repeat(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1);
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      createAxiosResponse(402, oversizedBody),
    );

    const error = await interceptor(
      createAxiosError(402, createErrorConfig(), validPaymentRequired),
    ).catch(caught => caught as Error);

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(1);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized recovery 402 response", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const oversizedBody = "x".repeat(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1);

    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({ recovered: true });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(createAxiosResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(createAxiosResponse(402, oversizedBody));

    const error = await interceptor(
      createAxiosError(402, createErrorConfig(), validPaymentRequired),
    ).catch(caught => caught as Error);

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(2);
  });

  it("rejects an oversized already-retried 402 error", async () => {
    const oversizedBody = "x".repeat(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1);
    const error = await interceptor(
      createAxiosError(402, createErrorConfig(true), oversizedBody),
    ).catch(caught => caught as Error);

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(mockAxiosClient.request).not.toHaveBeenCalled();
  });

  it("caps a 402 on the success interceptor", async () => {
    const successHandler = (mockAxiosClient.interceptors.response.use as ReturnType<typeof vi.fn>)
      .mock.calls[0][0];
    const oversizedBody = "x".repeat(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1);

    expect(() => successHandler(createAxiosResponse(402, oversizedBody))).toThrow(
      ResponseBodyTooLargeError,
    );
  });

  it("should return immediately when hook retry succeeds with a non-402 status", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const hookResponse = createAxiosResponse(200, { data: "hook-success" });

    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-HOOK": "handled" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(hookResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    const result = await interceptor(error);

    expect(result).toBe(hookResponse);
    expect(mockAxiosClient.request).toHaveBeenCalledTimes(1);
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
    const hookConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(hookConfig.headers["X-HOOK"]).toBe("handled");
  });

  it("should prefer the browser redirect URL when resolving the payment request URL", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    if (error.response) {
      error.response.request = { responseURL: "https://cdn.example.com/final" };
    }

    await interceptor(error);

    expect(MockX402HTTPClient.prototype.handlePaymentRequired).toHaveBeenCalledWith(
      validPaymentRequired,
      "https://cdn.example.com/final",
    );
  });

  it("should prefer the Node redirect URL when resolving the payment request URL", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    if (error.response) {
      error.response.request = { res: { responseUrl: "https://cdn.example.com/node-final" } };
    }

    await interceptor(error);

    expect(MockX402HTTPClient.prototype.handlePaymentRequired).toHaveBeenCalledWith(
      validPaymentRequired,
      "https://cdn.example.com/node-final",
    );
  });

  it("should resolve a relative url against baseURL", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const config = createErrorConfig();
    config.baseURL = "https://api.example.com/v1/";
    config.url = "paid";
    const error = createAxiosError(402, config, validPaymentRequired);

    await interceptor(error);

    expect(MockX402HTTPClient.prototype.handlePaymentRequired).toHaveBeenCalledWith(
      validPaymentRequired,
      "https://api.example.com/v1/paid",
    );
  });

  it("should fall back to url or baseURL when URL resolution fails", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const config = createErrorConfig();
    config.baseURL = "not-a-valid-base";
    config.url = "/paid";
    const error = createAxiosError(402, config, validPaymentRequired);

    await interceptor(error);

    expect(MockX402HTTPClient.prototype.handlePaymentRequired).toHaveBeenCalledWith(
      validPaymentRequired,
      "/paid",
    );
  });

  it("should fall back to baseURL when relative url is empty and resolution fails", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const config = createErrorConfig();
    config.baseURL = "not-a-valid-base";
    config.url = "";
    const error = createAxiosError(402, config, validPaymentRequired);

    await interceptor(error);

    expect(MockX402HTTPClient.prototype.handlePaymentRequired).toHaveBeenCalledWith(
      validPaymentRequired,
      "not-a-valid-base",
    );
  });

  it("should clone plain object headers that do not implement toJSON", async () => {
    const successResponse = createAxiosResponse(200, { data: "success" });
    const config = createErrorConfig();
    config.headers = {
      Accept: "application/json",
      skip: undefined,
      drop: null,
      compute: () => "nope",
    } as unknown as InternalAxiosRequestConfig["headers"];
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, config, validPaymentRequired);
    await interceptor(error);

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.headers).toEqual(
      expect.objectContaining({
        Accept: "application/json",
        "PAYMENT-SIGNATURE": "encoded-payment-header",
      }),
    );
    expect(retryConfig.headers.skip).toBeUndefined();
    expect(retryConfig.headers.drop).toBeUndefined();
    expect(retryConfig.headers.compute).toBeUndefined();
  });

  it("should treat 200-299 as success and reject others when no validateStatus is set", async () => {
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    await interceptor(error);

    const retryConfig = (mockAxiosClient.request as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(retryConfig.validateStatus(200)).toBe(true);
    expect(retryConfig.validateStatus(299)).toBe(true);
    expect(retryConfig.validateStatus(300)).toBe(false);
    expect(retryConfig.validateStatus(402)).toBe(true);
    expect(retryConfig.validateStatus(500)).toBe(false);
  });

  it("should look up payment-required headers case-insensitively and ignore non-strings", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(200, { data: "success" });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation((getHeader: (name: string) => string | undefined) => {
      expect(getHeader("PAYMENT-REQUIRED")).toBe("encoded-from-lower");
      expect(getHeader("X-COUNT")).toBeUndefined();
      return validPaymentRequired;
    });

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired, {
      "payment-required": "encoded-from-lower",
    });
    if (error.response) {
      (error.response.headers as Record<string, unknown>)["x-count"] = 2;
    }

    await interceptor(error);

    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalled();
  });

  it("should look up payment-response headers case-insensitively and ignore non-strings", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createAxiosResponse(
      200,
      { data: "success" },
      {
        "payment-response": "settled",
      },
    );
    (successResponse.headers as Record<string, unknown>)["x-count"] = 2;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockResolvedValue(successResponse);
    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockImplementation(
      async (
        _payload: PaymentPayload,
        getResponseHeader: (name: string) => string | undefined,
        status: number,
      ) => {
        expect(status).toBe(200);
        expect(getResponseHeader("PAYMENT-RESPONSE")).toBe("settled");
        expect(getResponseHeader("X-COUNT")).toBeUndefined();
        return { recovered: false };
      },
    );

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    await interceptor(error);

    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalled();
  });

  it("should look up recovery retry headers case-insensitively and ignore non-strings", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const correctiveResponse = createAxiosResponse(402, validPaymentRequired);
    const retryResponse = createAxiosResponse(
      200,
      { data: "success" },
      {
        "payment-response": "recovered",
      },
    );
    (retryResponse.headers as Record<string, unknown>)["x-count"] = 2;
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(correctiveResponse)
      .mockResolvedValueOnce(retryResponse);
    (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ recovered: true })
      .mockImplementationOnce(
        async (
          _payload: PaymentPayload,
          getRetryHeader: (name: string) => string | undefined,
          status: number,
        ) => {
          expect(status).toBe(200);
          expect(getRetryHeader("PAYMENT-RESPONSE")).toBe("recovered");
          expect(getRetryHeader("X-COUNT")).toBeUndefined();
          return { recovered: false };
        },
      );

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    const result = await interceptor(error);

    expect(result).toBe(retryResponse);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(2);
  });
  it.each([400, 500])(
    "should fire payment response hooks when the paid retry is rejected with HTTP %i",
    async status => {
      const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
      const paidError = createAxiosError(status, createErrorConfig(true), undefined, {
        "payment-response": "settled",
      });
      (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockRejectedValue(paidError);
      (
        MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
      ).mockImplementation(
        async (_payload: PaymentPayload, getHeader: (name: string) => string | undefined) => {
          expect(getHeader("PAYMENT-RESPONSE")).toBe("settled");
          return { recovered: false };
        },
      );

      const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);

      await expect(interceptor(error)).rejects.toBe(paidError);
      expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(1);
      expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledWith(
        validPaymentPayload,
        expect.any(Function),
        status,
      );
    },
  );

  it("should not fire payment response hooks when the paid retry fails without a response", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const networkError = new AxiosError("Network Error", "ERR_NETWORK", createErrorConfig(true));
    (mockAxiosClient.request as ReturnType<typeof vi.fn>).mockRejectedValue(networkError);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);

    await expect(interceptor(error)).rejects.toBe(networkError);
    expect(MockX402HTTPClient.prototype.processPaymentResult).not.toHaveBeenCalled();
  });

  it("should recover after a paid retry rejected with an HTTP error", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const paidError = createAxiosError(500, createErrorConfig(true));
    const successResponse = createAxiosResponse(200, { data: "success" });
    const freshPaymentPayload: PaymentPayload = {
      ...validPaymentPayload,
      payload: { signature: "0xfreshsignature" },
    };

    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(validPaymentPayload)
      .mockResolvedValueOnce(freshPaymentPayload);
    (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ recovered: true })
      .mockResolvedValueOnce({ recovered: false });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(paidError)
      .mockResolvedValueOnce(successResponse);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);
    const result = await interceptor(error);

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenNthCalledWith(
      1,
      validPaymentPayload,
      expect.any(Function),
      500,
    );
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenNthCalledWith(
      2,
      freshPaymentPayload,
      expect.any(Function),
      200,
    );
  });

  it("should fire hooks and rethrow when the recovery retry is rejected with an HTTP error", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const paidError = createAxiosError(500, createErrorConfig(true));
    const retryError = createAxiosError(400, createErrorConfig());

    (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ recovered: true })
      .mockResolvedValueOnce({ recovered: false });
    (mockAxiosClient.request as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(paidError)
      .mockRejectedValueOnce(retryError);

    const error = createAxiosError(402, createErrorConfig(), validPaymentRequired);

    await expect(interceptor(error)).rejects.toBe(retryError);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(2);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenLastCalledWith(
      validPaymentPayload,
      expect.any(Function),
      400,
    );
  });
});

describe("wrapAxiosWithPaymentFromConfig()", () => {
  let mockAxiosClient: AxiosInstance;

  beforeEach(async () => {
    vi.resetAllMocks();

    mockAxiosClient = {
      interceptors: {
        request: {
          use: vi.fn(),
        },
        response: {
          use: vi.fn(),
        },
      },
      request: vi.fn(),
    } as unknown as AxiosInstance;

    const { x402Client: MockX402Client } = await import("@x402/core/client");
    (MockX402Client.fromConfig as ReturnType<typeof vi.fn>).mockReturnValue(new MockX402Client());
  });

  it("should create client from config and wrap axios", async () => {
    const { x402Client: MockX402Client } = await import("@x402/core/client");

    const config: x402ClientConfig = {
      schemes: [],
    };

    const result = wrapAxiosWithPaymentFromConfig(mockAxiosClient, config);

    expect(MockX402Client.fromConfig).toHaveBeenCalledWith(config);
    expect(result).toBe(mockAxiosClient);
    expect(mockAxiosClient.interceptors.response.use).toHaveBeenCalled();
  });

  it("should return the axios client instance", () => {
    const config: x402ClientConfig = {
      schemes: [],
    };

    const result = wrapAxiosWithPaymentFromConfig(mockAxiosClient, config);
    expect(result).toBe(mockAxiosClient);
  });
});
