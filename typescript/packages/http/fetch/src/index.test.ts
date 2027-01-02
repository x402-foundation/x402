import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  PaidResponseValidationError,
  wrapFetchWithPayment,
  wrapFetchWithPaymentFromConfig,
  type ValidatePaidResponseContext,
} from "./index";
import type { x402Client, x402HTTPClient, x402ClientConfig } from "@x402/core/client";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { ResponseBodyTooLargeError } from "@x402/core/http";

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

const createResponse = (
  status: number,
  data?: unknown,
  headers?: Record<string, string>,
): Response => {
  return new Response(data ? JSON.stringify(data) : null, {
    status,
    statusText: status === 402 ? "Payment Required" : "OK",
    headers: new Headers(headers),
  });
};

const createDefaultMockClient = async (): Promise<x402Client> => {
  const { x402Client: MockX402Client, x402HTTPClient: MockX402HTTPClient } = await import(
    "@x402/core/client"
  );

  const mockClient = new MockX402Client() as unknown as x402Client;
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
  (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>).mockResolvedValue(
    { recovered: false },
  );

  return mockClient;
};

describe("wrapFetchWithPayment()", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let mockClient: x402Client;
  let wrappedFetch: ReturnType<typeof wrapFetchWithPayment>;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockFetch = vi.fn();
    mockClient = await createDefaultMockClient();
    wrappedFetch = wrapFetchWithPayment(mockFetch, mockClient);
  });

  it("surfaces a parse error when the hook retry 402 cannot be parsed (#3582)", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(validPaymentRequired)
      .mockImplementationOnce(() => {
        throw new Error("bad requirements");
      });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-Alt-Auth": "token" });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "first" }),
      )
      .mockResolvedValueOnce(
        new Response("not-json", {
          status: 402,
          statusText: "Payment Required",
          headers: new Headers({ "PAYMENT-REQUIRED": "second" }),
        }),
      );

    const caught = await wrappedFetch("https://api.example.com", { method: "GET" }).catch(e => e);

    expect(caught.message).toContain("Failed to parse payment requirements");
    expect(caught.cause).toBeInstanceOf(Error);
    expect((caught.cause as Error).message).toBe("bad requirements");
  });

  it("uses the updated 402 requirements after an onPaymentRequired hook retry (#3582)", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");

    const updatedPaymentRequired: PaymentRequired = {
      ...validPaymentRequired,
      accepts: [{ ...validPaymentRequired.accepts[0], amount: "2000000" } as PaymentRequirements],
    };

    (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(validPaymentRequired)
      .mockImplementationOnce((getHeader: (name: string) => string | null) => {
        // The wrapper hands getPaymentRequiredResponse an accessor over the hook
        // retry's 402 headers; exercise it so the re-decode path is covered.
        expect(getHeader("PAYMENT-REQUIRED")).toBe("second");
        return updatedPaymentRequired;
      });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-Alt-Auth": "token" });

    const successResponse = createResponse(200, { data: "success" });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "first" }),
      )
      .mockResolvedValueOnce(
        createResponse(402, updatedPaymentRequired, { "PAYMENT-REQUIRED": "second" }),
      )
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(updatedPaymentRequired);
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalledWith(validPaymentRequired);
  });

  it.each([
    ["a header-only", ""],
    ["an invalid JSON", "not-json"],
  ])(
    "re-decodes %s hook retry 402 from its headers alone (#3582)",
    async (_label, hookBodyText) => {
      const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");

      const updatedPaymentRequired: PaymentRequired = {
        ...validPaymentRequired,
        accepts: [{ ...validPaymentRequired.accepts[0], amount: "3000000" } as PaymentRequirements],
      };

      (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce(validPaymentRequired)
        .mockImplementationOnce(
          (getHeader: (name: string) => string | null, body: PaymentRequired | undefined) => {
            expect(getHeader("PAYMENT-REQUIRED")).toBe("second");
            expect(body).toBeUndefined();
            return updatedPaymentRequired;
          },
        );
      (
        MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
      ).mockResolvedValue({ "X-Alt-Auth": "token" });

      const successResponse = createResponse(200, { data: "success" });
      mockFetch
        .mockResolvedValueOnce(
          createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "first" }),
        )
        .mockResolvedValueOnce(
          new Response(hookBodyText, {
            status: 402,
            statusText: "Payment Required",
            headers: new Headers({ "PAYMENT-REQUIRED": "second" }),
          }),
        )
        .mockResolvedValueOnce(successResponse);

      const result = await wrappedFetch("https://api.example.com", { method: "GET" });

      expect(result).toBe(successResponse);
      expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalledTimes(2);
      expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(updatedPaymentRequired);
    },
  );

  it("names an unknown error when a non-Error is thrown parsing the hook retry 402 (#3582)", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(validPaymentRequired)
      .mockImplementationOnce(() => {
        throw "String error"; // Non-Error thrown
      });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-Alt-Auth": "token" });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "first" }),
      )
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "second" }),
      );

    const caught = await wrappedFetch("https://api.example.com", { method: "GET" }).catch(e => e);

    expect(caught.message).toBe("Failed to parse payment requirements: Unknown error");
    expect(caught.cause).toBe("String error");
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("should return the original response for non-402 status codes", async () => {
    const successResponse = createResponse(200, { data: "success" });
    mockFetch.mockResolvedValue(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const request = mockFetch.mock.calls[0][0] as Request;
    expect(request.url).toBe("https://api.example.com/");
    expect(request.method).toBe("GET");
  });

  it("should handle 402 errors and retry with payment header", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(200, { data: "success" });

    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "encoded-header" }),
      )
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalled();
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(validPaymentRequired);
    expect(MockX402HTTPClient.prototype.encodePaymentSignatureHeader).toHaveBeenCalledWith(
      validPaymentPayload,
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Verify the retry request is a Request object with correct headers
    const retryCall = mockFetch.mock.calls[1];
    const retryRequest = retryCall[0] as Request;
    expect(retryRequest.headers.get("Content-Type")).toBe("application/json");
    expect(retryRequest.headers.get("PAYMENT-SIGNATURE")).toBe("encoded-payment-header");
    expect(retryRequest.headers.has("Access-Control-Expose-Headers")).toBe(false);
  });

  it("should not retry if already retried (PAYMENT-SIGNATURE header present)", async () => {
    mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

    await expect(
      wrappedFetch("https://api.example.com", {
        method: "GET",
        headers: { "PAYMENT-SIGNATURE": "already-present" },
      }),
    ).rejects.toThrow("Payment already attempted");
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("should not retry if already retried (X-PAYMENT header present)", async () => {
    mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

    await expect(
      wrappedFetch("https://api.example.com", {
        method: "GET",
        headers: { "X-PAYMENT": "already-present" },
      }),
    ).rejects.toThrow("Payment already attempted");
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("should allow optional fetch request config", async () => {
    const successResponse = createResponse(200, { data: "success" });

    mockFetch.mockResolvedValueOnce(createResponse(402, validPaymentRequired));
    mockFetch.mockResolvedValueOnce(successResponse);

    await expect(wrappedFetch("https://api.example.com")).resolves.toBe(successResponse);
  });

  it("should reject with descriptive error if payment requirements parsing fails", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw new Error("Invalid payment header format");
    });

    mockFetch.mockResolvedValue(createResponse(402, undefined));

    await expect(wrappedFetch("https://api.example.com", { method: "GET" })).rejects.toThrow(
      "Failed to parse payment requirements: Invalid payment header format",
    );
  });

  it("should reject with descriptive error if payment payload creation fails", async () => {
    const paymentError = new Error("Insufficient funds");
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue(paymentError);

    mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

    await expect(wrappedFetch("https://api.example.com", { method: "GET" })).rejects.toThrow(
      "Failed to create payment payload: Insufficient funds",
    );
  });

  it.each(["", "   "])(
    "should name the exception type when payment creation fails with a blank message (%j)",
    async blank => {
      const timeout = new Error(blank);
      timeout.name = "TimeoutError";
      (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue(timeout);

      mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

      const caught = await wrappedFetch("https://api.example.com", { method: "GET" }).catch(e => e);

      expect(caught).toBeInstanceOf(Error);
      expect(caught.message).toBe("Failed to create payment payload: TimeoutError");
      expect(caught.cause).toBe(timeout);
    },
  );

  it("should reject with generic error message for unknown parsing errors", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw "String error"; // Non-Error thrown
    });

    mockFetch.mockResolvedValue(createResponse(402, undefined));

    await expect(wrappedFetch("https://api.example.com", { method: "GET" })).rejects.toThrow(
      "Failed to parse payment requirements: Unknown error",
    );
  });

  it("should reject with generic error message for unknown payment creation errors", async () => {
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue("String error");

    mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

    await expect(wrappedFetch("https://api.example.com", { method: "GET" })).rejects.toThrow(
      "Failed to create payment payload: Unknown error",
    );
  });

  it("should preserve the original typed error as `cause` when payment payload creation fails (#2394)", async () => {
    // A structured, caller-defined error carrying fields beyond `message`.
    const original = Object.assign(new Error("guardrail blocked payment"), {
      name: "PolicyError",
      code: "SPEND_LIMIT_EXCEEDED",
    });
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue(original);

    mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

    const caught = await wrappedFetch("https://api.example.com", { method: "GET" }).catch(e => e);

    // The descriptive wrapper message is retained for existing callers...
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("Failed to create payment payload: guardrail blocked payment");
    // ...and the original error, with its structured fields, is reachable via `cause`.
    expect(caught.cause).toBe(original);
    expect((caught.cause as { code?: string }).code).toBe("SPEND_LIMIT_EXCEEDED");
  });

  it("should preserve a non-Error thrown value as `cause` when payment payload creation fails", async () => {
    (mockClient.createPaymentPayload as ReturnType<typeof vi.fn>).mockRejectedValue("String error");

    mockFetch.mockResolvedValue(createResponse(402, validPaymentRequired));

    const caught = await wrappedFetch("https://api.example.com", { method: "GET" }).catch(e => e);

    expect(caught.message).toBe("Failed to create payment payload: Unknown error");
    expect(caught.cause).toBe("String error");
  });

  it("should preserve the original error as `cause` when payment requirements parsing fails", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const original = new TypeError("Invalid payment header format");
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation(() => {
      throw original;
    });

    mockFetch.mockResolvedValue(createResponse(402, undefined));

    const caught = await wrappedFetch("https://api.example.com", { method: "GET" }).catch(e => e);

    expect(caught.message).toBe(
      "Failed to parse payment requirements: Invalid payment header format",
    );
    expect(caught.cause).toBe(original);
    expect(caught.cause).toBeInstanceOf(TypeError);
  });

  it("should handle v1 payment responses from body", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(200, { data: "success" });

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

    mockFetch.mockResolvedValueOnce(createResponse(402, v1PaymentRequired));
    mockFetch.mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.encodePaymentSignatureHeader).toHaveBeenCalledWith(
      v1PaymentPayload,
    );

    // Verify v1 payment header was set correctly
    const retryCall = mockFetch.mock.calls[1];
    const retryRequest = retryCall[0] as Request;
    expect(retryRequest.headers.get("X-PAYMENT")).toBe("v1-payment-header");
  });

  it("should propagate retry errors", async () => {
    const retryError = new Error("Network error on retry");

    mockFetch.mockResolvedValueOnce(createResponse(402, validPaymentRequired));
    mockFetch.mockRejectedValueOnce(retryError);

    await expect(wrappedFetch("https://api.example.com", { method: "GET" })).rejects.toBe(
      retryError,
    );
  });

  it("should not inject Access-Control-Expose-Headers into retry requests", async () => {
    const successResponse = createResponse(200, { data: "success" });

    mockFetch.mockResolvedValueOnce(createResponse(402, validPaymentRequired));
    mockFetch.mockResolvedValueOnce(successResponse);

    await wrappedFetch("https://api.example.com", { method: "GET" });

    const retryCall = mockFetch.mock.calls[1];
    const retryRequest = retryCall[0] as Request;
    expect(retryRequest.headers.has("Access-Control-Expose-Headers")).toBe(false);
  });

  it("should preserve Headers object during retry", async () => {
    const successResponse = createResponse(200, { data: "success" });

    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    // Use a Headers object instead of a plain object
    const originalHeaders = new Headers({
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Custom-Header": "custom-value",
    });

    await wrappedFetch("https://api.example.com", {
      method: "POST",
      headers: originalHeaders,
    });

    // Verify the retry request includes all original headers plus payment headers
    const retryCall = mockFetch.mock.calls[1];
    const retryRequest = retryCall[0] as Request;

    // Check payment headers were added
    expect(retryRequest.headers.get("PAYMENT-SIGNATURE")).toBe("encoded-payment-header");
    expect(retryRequest.headers.has("Access-Control-Expose-Headers")).toBe(false);

    // Check original headers were preserved (this would fail before the fix)
    expect(retryRequest.headers.get("Content-Type")).toBe("application/json");
    expect(retryRequest.headers.get("Accept")).toBe("application/json, text/event-stream");
    expect(retryRequest.headers.get("Custom-Header")).toBe("custom-value");
  });

  it("should pass a header getter that reads payment-required headers", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(200, { data: "success" });
    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockImplementation((getHeader: (name: string) => string | null) => {
      expect(getHeader("PAYMENT-REQUIRED")).toBe("encoded-from-header");
      expect(getHeader("X-Missing")).toBeNull();
      return validPaymentRequired;
    });

    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, undefined, { "PAYMENT-REQUIRED": "encoded-from-header" }),
      )
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalled();
  });

  it("should handle empty response body gracefully", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(200, { data: "success" });

    // Response with headers only, no body
    const headerOnlyResponse = new Response("", {
      status: 402,
      headers: new Headers({ "PAYMENT-REQUIRED": "encoded-header" }),
    });

    mockFetch.mockResolvedValueOnce(headerOnlyResponse);
    mockFetch.mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalled();
  });

  it("should handle invalid JSON in response body gracefully", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(200, { data: "success" });

    // Response with invalid JSON body
    const invalidJsonResponse = new Response("not valid json", {
      status: 402,
      headers: new Headers({ "PAYMENT-REQUIRED": "encoded-header" }),
    });

    mockFetch.mockResolvedValueOnce(invalidJsonResponse);
    mockFetch.mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(MockX402HTTPClient.prototype.getPaymentRequiredResponse).toHaveBeenCalled();
  });

  it("should accept x402HTTPClient directly", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");

    const httpClient = new MockX402HTTPClient(mockClient) as unknown as x402HTTPClient;
    const wrappedWithHttpClient = wrapFetchWithPayment(mockFetch, httpClient);

    const successResponse = createResponse(200, { data: "success" });
    mockFetch.mockResolvedValue(successResponse);

    const result = await wrappedWithHttpClient("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
  });

  it("should preserve request body on retry (fixes body consumption bug)", async () => {
    const successResponse = createResponse(200, { data: "success" });

    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    const bodyContent = JSON.stringify({ test: "data" });

    await wrappedFetch("https://api.example.com", {
      method: "POST",
      body: bodyContent,
      headers: { "Content-Type": "application/json" },
    });

    // Verify the retry request has the body preserved
    const retryCall = mockFetch.mock.calls[1];
    const retryRequest = retryCall[0] as Request;
    expect(retryRequest.method).toBe("POST");
    const retryBody = await retryRequest.text();
    expect(retryBody).toBe(bodyContent);
  });

  it("should preserve a Request body during payment recovery", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({ recovered: true });

    const bodyContent = JSON.stringify({ test: "recovery" });
    const observedBodies: string[] = [];
    const successResponse = createResponse(200, { data: "success" });

    mockFetch.mockImplementation(async (request: Request) => {
      observedBodies.push(await request.text());
      if (observedBodies.length < 3) {
        return createResponse(402, validPaymentRequired);
      }
      return successResponse;
    });

    const input = new Request("https://api.example.com", {
      method: "POST",
      body: bodyContent,
      headers: { "Content-Type": "application/json" },
    });

    const result = await wrappedFetch(input);

    expect(result).toBe(successResponse);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(observedBodies).toEqual([bodyContent, bodyContent, bodyContent]);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(2);

    const recoveryRequest = mockFetch.mock.calls[2][0] as Request;
    expect(recoveryRequest.headers.get("PAYMENT-SIGNATURE")).toBe("encoded-payment-header");
    expect(recoveryRequest.headers.has("Access-Control-Expose-Headers")).toBe(false);
  });

  it("should return immediately when hook retry succeeds with a non-402 status", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const hookResponse = createResponse(200, { data: "hook-success" });

    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-HOOK": "handled" });
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(hookResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(hookResponse);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
    const hookRequest = mockFetch.mock.calls[1][0] as Request;
    expect(hookRequest.headers.get("X-HOOK")).toBe("handled");
  });

  it("should fall through to paid retry when hook retry returns 402", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(200, { data: "success" });

    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-HOOK": "handled", "X-TRACE": "abc" });
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledWith(validPaymentRequired);
    const hookRequest = mockFetch.mock.calls[1][0] as Request;
    expect(hookRequest.headers.get("X-HOOK")).toBe("handled");
    expect(hookRequest.headers.get("X-TRACE")).toBe("abc");
    const paidRequest = mockFetch.mock.calls[2][0] as Request;
    expect(paidRequest.headers.get("PAYMENT-SIGNATURE")).toBe("encoded-payment-header");
  });

  it("should preserve headers from Request object input", async () => {
    const successResponse = createResponse(200, { data: "success" });

    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    // Pass a Request object with custom headers (not init)
    const request = new Request("https://api.example.com", {
      method: "GET",
      headers: { "Custom-Header": "custom-value", Authorization: "Bearer token" },
    });

    await wrappedFetch(request);

    // Verify the retry request has all headers preserved
    const retryCall = mockFetch.mock.calls[1];
    const retryRequest = retryCall[0] as Request;
    expect(retryRequest.headers.get("Custom-Header")).toBe("custom-value");
    expect(retryRequest.headers.get("Authorization")).toBe("Bearer token");
    expect(retryRequest.headers.get("PAYMENT-SIGNATURE")).toBe("encoded-payment-header");
  });

  it("rejects an oversized initial 402 response", async () => {
    const closed = { value: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        closed.value = true;
      },
    });
    mockFetch.mockResolvedValueOnce(
      new Response(stream, { status: 402, statusText: "Payment Required" }),
    );

    const error = await wrappedFetch("https://api.example.com/data", { method: "GET" }).catch(
      caught => caught as Error,
    );

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(closed.value).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized auth-retry 402 response", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({
      "SIGN-IN-WITH-X": "signed",
    });

    const closed = { value: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        closed.value = true;
      },
    });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "encoded-header" }),
      )
      .mockResolvedValueOnce(new Response(stream, { status: 402, statusText: "Payment Required" }));

    const error = await wrappedFetch("https://api.example.com/profile", { method: "GET" }).catch(
      caught => caught as Error,
    );

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(closed.value).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("returns a paid-retry 402 body the caller can read", async () => {
    const body = JSON.stringify({ reason: "payment rejected" });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "encoded-header" }),
      )
      .mockResolvedValueOnce(new Response(body, { status: 402, statusText: "Payment Required" }));

    const result = await wrappedFetch("https://api.example.com/data", { method: "GET" });

    expect(result.status).toBe(402);
    expect(await result.text()).toBe(body);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized paid-retry 402 response", async () => {
    const closed = { value: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        closed.value = true;
      },
    });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "encoded-header" }),
      )
      .mockResolvedValueOnce(new Response(stream, { status: 402, statusText: "Payment Required" }));

    const error = await wrappedFetch("https://api.example.com/data", { method: "GET" }).catch(
      caught => caught as Error,
    );

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(closed.value).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it("rejects an oversized recovery 402 response", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce({ recovered: true });

    const closed = { value: false };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024));
      },
      cancel() {
        closed.value = true;
      },
    });
    mockFetch
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "encoded-header" }),
      )
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-RESPONSE": "retry" }),
      )
      .mockResolvedValueOnce(new Response(stream, { status: 402, statusText: "Payment Required" }));

    const error = await wrappedFetch("https://api.example.com/data", { method: "GET" }).catch(
      caught => caught as Error,
    );

    expect(error).toBeInstanceOf(ResponseBodyTooLargeError);
    expect(closed.value).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("should pass payment-response headers to processPaymentResult", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const successResponse = createResponse(
      200,
      { data: "success" },
      { "payment-response": "settled" },
    );

    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);
    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockImplementation(
      async (
        _payload: PaymentPayload,
        getResponseHeader: (name: string) => string | null,
        status: number,
      ) => {
        expect(status).toBe(200);
        expect(getResponseHeader("PAYMENT-RESPONSE")).toBe("settled");
        expect(getResponseHeader("X-MISSING")).toBeNull();
        return { recovered: false };
      },
    );

    await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(1);
  });

  it("should pass recovery retry headers to the second processPaymentResult call", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const retryResponse = createResponse(
      200,
      { data: "success" },
      { "payment-response": "recovered" },
    );

    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(retryResponse);
    (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ recovered: true })
      .mockImplementationOnce(
        async (
          _payload: PaymentPayload,
          getRetryHeader: (name: string) => string | null,
          status: number,
        ) => {
          expect(status).toBe(200);
          expect(getRetryHeader("PAYMENT-RESPONSE")).toBe("recovered");
          expect(getRetryHeader("X-MISSING")).toBeNull();
          return { recovered: false };
        },
      );

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(retryResponse);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(2);
  });
});

describe("wrapFetchWithPaymentFromConfig()", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetAllMocks();

    mockFetch = vi.fn();

    const { x402Client: MockX402Client, x402HTTPClient: MockX402HTTPClient } = await import(
      "@x402/core/client"
    );
    (MockX402Client.fromConfig as ReturnType<typeof vi.fn>).mockReturnValue(new MockX402Client());

    (
      MockX402HTTPClient.prototype.getPaymentRequiredResponse as ReturnType<typeof vi.fn>
    ).mockReturnValue({
      x402Version: 2,
      resource: { url: "test", description: "test", mimeType: "text/plain" },
      accepts: [],
    });
    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue(null);
    (
      MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ recovered: false });
  });

  it("should create client from config and wrap fetch", async () => {
    const { x402Client: MockX402Client } = await import("@x402/core/client");

    const config: x402ClientConfig = {
      schemes: [],
    };

    const wrappedFetch = wrapFetchWithPaymentFromConfig(mockFetch, config);

    expect(MockX402Client.fromConfig).toHaveBeenCalledWith(config);
    expect(typeof wrappedFetch).toBe("function");
  });

  it("should return wrapped fetch function", async () => {
    const config: x402ClientConfig = {
      schemes: [],
    };

    const wrappedFetch = wrapFetchWithPaymentFromConfig(mockFetch, config);
    const successResponse = new Response(JSON.stringify({ data: "success" }), { status: 200 });
    mockFetch.mockResolvedValue(successResponse);

    const result = await wrappedFetch("https://api.example.com", { method: "GET" });

    expect(result).toBe(successResponse);
    expect(mockFetch).toHaveBeenCalled();
  });
});

describe("wrapFetchWithPayment() paid-response validation", () => {
  let mockFetch: ReturnType<typeof vi.fn>;
  let mockClient: x402Client;

  const wrapWithValidator = (
    validator?: (response: Response, context: ValidatePaidResponseContext) => void | Promise<void>,
  ) => wrapFetchWithPayment(mockFetch, mockClient, { validatePaidResponse: validator });

  const expectDetachedValidationCall = (
    validator: ReturnType<typeof vi.fn>,
    response: Response,
    recovered: boolean,
  ): void => {
    expect(validator).toHaveBeenCalledTimes(1);
    const [view, context] = validator.mock.calls[0] as [Response, ValidatePaidResponseContext];
    expect(view).not.toBe(response);
    expect(view.status).toBe(response.status);
    expect(context.recovered).toBe(recovered);
    expect(context.paymentRequired).toEqual(validPaymentRequired);
  };

  const setupRecoveryFlow = async (finalResponse: Response): Promise<void> => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ recovered: true })
      .mockResolvedValueOnce({ recovered: false });
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(
        createResponse(402, validPaymentRequired, { "PAYMENT-REQUIRED": "corrective" }),
      )
      .mockResolvedValueOnce(finalResponse);
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    mockFetch = vi.fn();
    mockClient = await createDefaultMockClient();
  });

  it("should not invoke a validator on a free initial 200", async () => {
    const validator = vi.fn();
    const wrappedFetch = wrapWithValidator(validator);
    const successResponse = createResponse(200, { ok: true });
    mockFetch.mockResolvedValue(successResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result).toBe(successResponse);
    expect(validator).not.toHaveBeenCalled();
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
  });

  it("should not invoke a validator on pre-payment hook success", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const validator = vi.fn();
    const wrappedFetch = wrapWithValidator(validator);
    const hookResponse = createResponse(200, { hooked: true });

    (
      MockX402HTTPClient.prototype.handlePaymentRequired as ReturnType<typeof vi.fn>
    ).mockResolvedValue({ "X-HOOK": "handled" });
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(hookResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result).toBe(hookResponse);
    expect(validator).not.toHaveBeenCalled();
    expect(mockClient.createPaymentPayload).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("should keep current behavior when the validator option is absent", async () => {
    const wrappedFetch = wrapFetchWithPayment(mockFetch, mockClient, {});
    const successResponse = createResponse(
      200,
      { report: { weather: "sunny" } },
      { "PAYMENT-RESPONSE": "settled-header" },
    );
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result).toBe(successResponse);
    expect(result.bodyUsed).toBe(false);
    await expect(result.json()).resolves.toEqual({ report: { weather: "sunny" } });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it("should return the original paid response with an unread body when the validator succeeds", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const validator = vi.fn().mockImplementation(async (view: Response) => {
      await expect(view.json()).resolves.toEqual({ report: { weather: "sunny" } });
    });
    const wrappedFetch = wrapWithValidator(validator);
    const successResponse = createResponse(
      200,
      { report: { weather: "sunny" } },
      { "PAYMENT-RESPONSE": "settled-header" },
    );
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result).toBe(successResponse);
    expect(result.bodyUsed).toBe(false);
    await expect(result.json()).resolves.toEqual({ report: { weather: "sunny" } });
    expectDetachedValidationCall(validator, successResponse, false);
    expect(
      (MockX402HTTPClient.prototype.processPaymentResult as ReturnType<typeof vi.fn>).mock
        .invocationCallOrder[0],
    ).toBeLessThan(validator.mock.invocationCallOrder[0]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it.each([
    { rejects: false, reads: false },
    { rejects: true, reads: false },
    { rejects: false, reads: true },
    { rejects: true, reads: true },
  ])(
    "should allow original stream cancellation (validator rejects: $rejects, partial read: $reads)",
    async ({ rejects, reads }) => {
      const cancelSource = vi.fn();
      const paidResponse = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
          },
          cancel: cancelSource,
        }),
      );
      const validationError = new Error("invalid streamed response");
      let validationView: Response | undefined;
      const validator = vi.fn(async (view: Response) => {
        validationView = view;
        if (reads) {
          const reader = view.body!.getReader();
          try {
            await reader.read();
          } finally {
            reader.releaseLock();
          }
        }
        if (rejects) {
          throw validationError;
        }
      });
      const wrappedFetch = wrapWithValidator(validator);
      mockFetch
        .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
        .mockResolvedValueOnce(paidResponse);
      let timeout: ReturnType<typeof setTimeout> | undefined;

      try {
        const result = wrappedFetch("https://api.example.com");
        if (rejects) {
          await expect(result).rejects.toMatchObject({
            name: "PaidResponseValidationError",
            response: paidResponse,
            cause: validationError,
          });
        } else {
          await expect(result).resolves.toBe(paidResponse);
        }
        expect(paidResponse.bodyUsed).toBe(false);
        await Promise.race([
          paidResponse.body!.cancel(),
          new Promise<void>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Original response cancellation did not settle")),
              1000,
            );
          }),
        ]);
        expect(cancelSource).toHaveBeenCalledTimes(1);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
      } finally {
        clearTimeout(timeout);
        const body = validationView?.body;
        if (body && !body.locked) {
          void body.cancel().catch(() => {});
        }
        await paidResponse.body!.cancel();
      }
    },
  );

  it("should not validate a terminal post-payment 402", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const validator = vi.fn();
    const wrappedFetch = wrapWithValidator(validator);
    const terminalResponse = createResponse(402, validPaymentRequired, {
      "PAYMENT-REQUIRED": "terminal-payment-required",
    });
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(terminalResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result.status).toBe(402);
    expect(result.headers.get("PAYMENT-REQUIRED")).toBe("terminal-payment-required");
    expect(validator).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
    expect(MockX402HTTPClient.prototype.processPaymentResult).toHaveBeenCalledTimes(1);
  });

  it("should preserve settlement evidence and not repay when the validator fails", async () => {
    const validator = vi.fn().mockImplementation(() => {
      throw new Error("missing report.weather");
    });
    const wrappedFetch = wrapWithValidator(validator);
    const successResponse = createResponse(
      200,
      { report: {} },
      { "PAYMENT-RESPONSE": "settled-header" },
    );
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    const error = await wrappedFetch("https://api.example.com").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaidResponseValidationError);
    expect(error).toMatchObject({
      name: "PaidResponseValidationError",
      message: "missing report.weather",
      response: successResponse,
      paymentRequired: validPaymentRequired,
      recovered: false,
      paymentResponseHeader: "settled-header",
    });
    expect((error as PaidResponseValidationError).cause).toBeInstanceOf(Error);
    expect((error as PaidResponseValidationError).response.bodyUsed).toBe(false);
    await expect((error as PaidResponseValidationError).response.json()).resolves.toEqual({
      report: {},
    });
    expect(validator).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it("should validate and preserve absent PAYMENT-RESPONSE evidence when validation fails", async () => {
    const validator = vi.fn().mockImplementation(() => {
      throw new Error("invalid body");
    });
    const wrappedFetch = wrapWithValidator(validator);
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(createResponse(200, { report: {} }));

    const error = await wrappedFetch("https://api.example.com").catch((caught: unknown) => caught);

    expect(error).toMatchObject({
      name: "PaidResponseValidationError",
      message: "invalid body",
      recovered: false,
    });
    expect((error as PaidResponseValidationError).paymentResponseHeader).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it.each([
    { recovered: false, rejects: false },
    { recovered: false, rejects: true },
    { recovered: true, rejects: false },
    { recovered: true, rejects: true },
  ])(
    "should validate a plain-text 500 without a receipt (recovered: $recovered, rejects: $rejects)",
    async ({ recovered, rejects }) => {
      const failureResponse = new Response("upstream failed", { status: 500 });
      const validationError = new Error("server response rejected");
      const validator = vi.fn(() => {
        if (rejects) {
          throw validationError;
        }
      });
      const wrappedFetch = wrapWithValidator(validator);
      if (recovered) {
        await setupRecoveryFlow(failureResponse);
      } else {
        mockFetch
          .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
          .mockResolvedValueOnce(failureResponse);
      }

      const result = wrappedFetch("https://api.example.com");
      if (rejects) {
        await expect(result).rejects.toMatchObject({
          name: "PaidResponseValidationError",
          response: failureResponse,
          cause: validationError,
          recovered,
          paymentResponseHeader: undefined,
        });
      } else {
        await expect(result).resolves.toBe(failureResponse);
      }
      expectDetachedValidationCall(validator, failureResponse, recovered);
      expect(failureResponse.bodyUsed).toBe(false);
      await expect(failureResponse.text()).resolves.toBe("upstream failed");
      expect(mockFetch).toHaveBeenCalledTimes(recovered ? 3 : 2);
      expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(recovered ? 2 : 1);
    },
  );

  it("should return a recovered paid body when the validator succeeds", async () => {
    const { x402HTTPClient: MockX402HTTPClient } = await import("@x402/core/client");
    const validator = vi.fn();
    const wrappedFetch = wrapWithValidator(validator);
    const recoveredResponse = createResponse(
      200,
      { report: { weather: "cloudy" } },
      { "PAYMENT-RESPONSE": "recovered-settled" },
    );
    await setupRecoveryFlow(recoveredResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result).toBe(recoveredResponse);
    expectDetachedValidationCall(validator, recoveredResponse, true);
    const processPaymentResult = MockX402HTTPClient.prototype.processPaymentResult as ReturnType<
      typeof vi.fn
    >;
    expect(processPaymentResult).toHaveBeenCalledTimes(2);
    expect(processPaymentResult.mock.invocationCallOrder[1]).toBeLessThan(
      validator.mock.invocationCallOrder[0],
    );
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(2);
  });

  it("should validate a recovery paid success exactly once and not repay on failure", async () => {
    // Rejects asynchronously with a non-Error to cover the awaited path and the message fallback.
    const validator = vi.fn().mockRejectedValue("invalid recovered body");
    const wrappedFetch = wrapWithValidator(validator);
    const recoveredResponse = createResponse(
      200,
      { report: {} },
      { "X-PAYMENT-RESPONSE": "recovered-settled" },
    );
    await setupRecoveryFlow(recoveredResponse);

    const error = await wrappedFetch("https://api.example.com").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaidResponseValidationError);
    expect(error).toMatchObject({
      message: "Paid response validation failed",
      response: recoveredResponse,
      paymentRequired: validPaymentRequired,
      recovered: true,
      paymentResponseHeader: "recovered-settled",
    });
    expect(validator).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(2);
  });

  it("should not validate a terminal 402 after one bounded recovery", async () => {
    const validator = vi.fn();
    const wrappedFetch = wrapWithValidator(validator);
    const terminalResponse = createResponse(402, validPaymentRequired, {
      "PAYMENT-REQUIRED": "terminal-payment-required",
    });
    await setupRecoveryFlow(terminalResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result.status).toBe(402);
    expect(result.headers.get("PAYMENT-REQUIRED")).toBe("terminal-payment-required");
    expect(validator).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(2);
  });

  it("should fail closed when the paid response cannot be cloned", async () => {
    const validator = vi.fn();
    const wrappedFetch = wrapWithValidator(validator);
    const consumedResponse = createResponse(
      200,
      { report: { weather: "sunny" } },
      { "PAYMENT-RESPONSE": "settled-header" },
    );
    await consumedResponse.text();
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(consumedResponse);

    const error = await wrappedFetch("https://api.example.com").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PaidResponseValidationError);
    expect(error).toMatchObject({
      name: "PaidResponseValidationError",
      message: "Paid response cannot be detached for validation",
      response: consumedResponse,
      paymentRequired: validPaymentRequired,
      recovered: false,
      paymentResponseHeader: "settled-header",
    });
    expect((error as PaidResponseValidationError).cause).toBeInstanceOf(Error);
    expect(validator).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });

  it("should pass validatePaidResponse through wrapFetchWithPaymentFromConfig", async () => {
    const { x402Client: MockX402Client } = await import("@x402/core/client");
    const validator = vi.fn();
    (MockX402Client.fromConfig as ReturnType<typeof vi.fn>).mockReturnValue(mockClient);
    const wrappedFetch = wrapFetchWithPaymentFromConfig(
      mockFetch,
      { schemes: [] },
      { validatePaidResponse: validator },
    );
    const successResponse = createResponse(
      200,
      { ok: true },
      { "PAYMENT-RESPONSE": "from-config-settled" },
    );
    mockFetch
      .mockResolvedValueOnce(createResponse(402, validPaymentRequired))
      .mockResolvedValueOnce(successResponse);

    const result = await wrappedFetch("https://api.example.com");

    expect(result).toBe(successResponse);
    expect(validator).toHaveBeenCalledTimes(1);
    expect(mockClient.createPaymentPayload).toHaveBeenCalledTimes(1);
  });
});
