/**
 * Unit tests for x402MCPClient
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  x402MCPClient,
  createx402MCPClient,
  wrapMCPClientWithPayment,
  wrapMCPClientWithPaymentFromConfig,
} from "../../src";
import {
  MCP_PAYMENT_REQUIRED_CODE,
  MCP_PAYMENT_META_KEY,
  JSONRPC_PAYMENT_REQUIRED_CODE,
} from "../../src/types";
import type { PaymentPayload, PaymentRequired, SettleResponse } from "@x402/core/types";
import { x402Client } from "@x402/core/client";

// ============================================================================
// Mock Types
// ============================================================================

interface MockMCPClient {
  connect: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  listResources: ReturnType<typeof vi.fn>;
  listPrompts: ReturnType<typeof vi.fn>;
  getPrompt: ReturnType<typeof vi.fn>;
  readResource: ReturnType<typeof vi.fn>;
  listResourceTemplates: ReturnType<typeof vi.fn>;
  subscribeResource: ReturnType<typeof vi.fn>;
  unsubscribeResource: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
  setLoggingLevel: ReturnType<typeof vi.fn>;
  getServerCapabilities: ReturnType<typeof vi.fn>;
  getServerVersion: ReturnType<typeof vi.fn>;
  getInstructions: ReturnType<typeof vi.fn>;
  sendRootsListChanged: ReturnType<typeof vi.fn>;
  callTool: ReturnType<typeof vi.fn>;
}

interface MockPaymentClient {
  createPaymentPayload: ReturnType<typeof vi.fn>;
  handlePaymentResponse: ReturnType<typeof vi.fn>;
  register: ReturnType<typeof vi.fn>;
  registerV1: ReturnType<typeof vi.fn>;
}

// ============================================================================
// Test Fixtures
// ============================================================================

const mockPaymentRequired: PaymentRequired = {
  x402Version: 2,
  accepts: [
    {
      scheme: "exact",
      network: "eip155:84532",
      amount: "1000",
      asset: "0xtoken",
      payTo: "0xrecipient",
      maxTimeoutSeconds: 60,
      extra: {},
    },
  ],
  error: "Payment required",
  resource: {
    url: "mcp://tool/test",
    description: "Test tool",
    mimeType: "application/json",
  },
};

const mockPaymentPayload: PaymentPayload = {
  x402Version: 2,
  accepted: mockPaymentRequired.accepts[0],
  payload: {
    signature: "0x123",
    authorization: {
      from: "0xabc",
      to: "0xdef",
      value: "1000",
      validAfter: 0,
      validBefore: Math.floor(Date.now() / 1000) + 3600,
      nonce: "0x1",
    },
  },
};

const mockSettleResponse: SettleResponse = {
  success: true,
  transaction: "0xtxhash123",
  network: "eip155:84532",
};

/**
 * V1 PaymentRequired for interoperability testing (ethanniser/x402-mcp style)
 */
const mockPaymentRequiredV1 = {
  x402Version: 1,
  error: "Payment required",
  accepts: [
    {
      scheme: "exact",
      network: "base-sepolia",
      maxAmountRequired: "1000",
      asset: "0xtoken",
      payTo: "0xrecipient",
      maxTimeoutSeconds: 60,
      resource: "mcp://tool/test",
      mimeType: "application/json",
      description: "Test tool",
      extra: {},
    },
  ],
};

/**
 * Creates a PaymentRequired response in content format (per MCP transport spec)
 *
 * @param paymentRequired - The payment required object
 * @returns MCP tool result with direct PaymentRequired in content
 */
function createEmbeddedPaymentError(paymentRequired: PaymentRequired): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(paymentRequired),
      },
    ],
    isError: true,
  };
}

/**
 * Creates a structuredContent response with direct PaymentRequired (ethanniser/x402-mcp style)
 *
 * @param paymentRequired - The payment required object
 * @returns MCP tool result with structuredContent
 */
function createStructuredContentDirectPaymentError(
  paymentRequired: PaymentRequired | typeof mockPaymentRequiredV1,
): {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError: true;
} {
  return {
    structuredContent: paymentRequired as Record<string, unknown>,
    content: [{ type: "text", text: JSON.stringify(paymentRequired) }],
    isError: true,
  };
}

/**
 * Creates a content-only response with direct PaymentRequired (V1 compatibility fallback)
 *
 * @param paymentRequired - The payment required object
 * @returns MCP tool result with content fallback
 */
function createContentDirectPaymentError(
  paymentRequired: PaymentRequired | typeof mockPaymentRequiredV1,
): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(paymentRequired) }],
    isError: true,
  };
}

// ============================================================================
// Mock Factories
// ============================================================================

/**
 * Creates a mock MCP client for testing
 *
 * @returns Mock MCP client instance
 */
function createMockMCPClient(): MockMCPClient {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue({ tools: [] }),
    listResources: vi.fn().mockResolvedValue({ resources: [] }),
    listPrompts: vi.fn().mockResolvedValue({ prompts: [] }),
    getPrompt: vi.fn().mockResolvedValue({ messages: [] }),
    readResource: vi.fn().mockResolvedValue({ contents: [] }),
    listResourceTemplates: vi.fn().mockResolvedValue({ resourceTemplates: [] }),
    subscribeResource: vi.fn().mockResolvedValue({}),
    unsubscribeResource: vi.fn().mockResolvedValue({}),
    ping: vi.fn().mockResolvedValue({}),
    complete: vi.fn().mockResolvedValue({ completion: { values: [] } }),
    setLoggingLevel: vi.fn().mockResolvedValue({}),
    getServerCapabilities: vi.fn().mockReturnValue({ tools: {} }),
    getServerVersion: vi.fn().mockReturnValue({ name: "server", version: "1.0.0" }),
    getInstructions: vi.fn().mockReturnValue("use paid tools carefully"),
    sendRootsListChanged: vi.fn().mockResolvedValue(undefined),
    callTool: vi.fn(),
  };
}

/**
 * Creates a mock x402 payment client for testing
 *
 * @returns Mock payment client instance
 */
function createMockPaymentClient(): MockPaymentClient {
  return {
    createPaymentPayload: vi.fn().mockResolvedValue(mockPaymentPayload),
    handlePaymentResponse: vi.fn().mockResolvedValue(undefined),
    register: vi.fn().mockReturnThis(),
    registerV1: vi.fn().mockReturnThis(),
  };
}

// ============================================================================
// x402MCPClient Tests
// ============================================================================

/** Any per-call MCP context passed to createPaymentPayload. */
const MCP_CALL = { call: expect.objectContaining({ kind: "mcp" }) };

describe("x402MCPClient", () => {
  let mockMcpClient: MockMCPClient;
  let mockPaymentClient: MockPaymentClient;
  let client: x402MCPClient;

  beforeEach(() => {
    mockMcpClient = createMockMCPClient();
    mockPaymentClient = createMockPaymentClient();
    client = new x402MCPClient(
      mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
      mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
    );
  });

  describe("constructor and accessors", () => {
    it("should expose underlying MCP client", () => {
      expect(client.client).toBe(mockMcpClient);
    });

    it("should expose underlying payment client", () => {
      expect(client.paymentClient).toBe(mockPaymentClient);
    });

    it("should reject non-positive maxRequestTimeoutSeconds", () => {
      const baseArgs = [
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
      ] as const;

      expect(() => new x402MCPClient(...baseArgs, { maxRequestTimeoutSeconds: 0 })).toThrow(
        /maxRequestTimeoutSeconds must be a positive finite number/,
      );
      expect(() => new x402MCPClient(...baseArgs, { maxRequestTimeoutSeconds: -1 })).toThrow(
        /maxRequestTimeoutSeconds must be a positive finite number/,
      );
    });

    it("should default autoPayment to true", async () => {
      // Test by calling a paid tool - should auto-pay
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "success" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      // Should not throw because autoPayment is enabled
      await expect(client.callTool("test")).resolves.toBeDefined();
    });
  });

  describe("passthrough methods", () => {
    it("should passthrough connect()", async () => {
      const transport = {} as Parameters<typeof client.connect>[0];
      await client.connect(transport);
      expect(mockMcpClient.connect).toHaveBeenCalledWith(transport);
    });

    it("should passthrough close()", async () => {
      await client.close();
      expect(mockMcpClient.close).toHaveBeenCalled();
    });

    it("should passthrough listTools()", async () => {
      const tools = { tools: [{ name: "test", description: "Test tool" }] };
      mockMcpClient.listTools.mockResolvedValue(tools);

      const result = await client.listTools();
      expect(result).toEqual(tools);
      expect(mockMcpClient.listTools).toHaveBeenCalled();
    });

    it("should passthrough listResources()", async () => {
      await client.listResources();
      expect(mockMcpClient.listResources).toHaveBeenCalled();
    });

    it("should passthrough listPrompts()", async () => {
      await client.listPrompts();
      expect(mockMcpClient.listPrompts).toHaveBeenCalled();
    });

    it("forwards args and return values for parameterized MCP methods", async () => {
      const promptArgs = { name: "code-review", arguments: { path: "src/" } };
      const promptResult = { description: "review", messages: [] };
      mockMcpClient.getPrompt.mockResolvedValue(promptResult);

      const resourceArgs = { uri: "file://notes.md" };
      const resourceResult = { contents: [{ uri: "file://notes.md", text: "hello" }] };
      mockMcpClient.readResource.mockResolvedValue(resourceResult);

      const templateArgs = { cursor: "page-2" };
      const templateResult = {
        resourceTemplates: [{ uriTemplate: "file://{name}", name: "files" }],
      };
      mockMcpClient.listResourceTemplates.mockResolvedValue(templateResult);

      const subscribeResult = { ok: true };
      mockMcpClient.subscribeResource.mockResolvedValue(subscribeResult);
      mockMcpClient.unsubscribeResource.mockResolvedValue({ unsubscribed: true });

      const pingOptions = { timeout: 1500 };
      const pingResult = { pong: true };
      mockMcpClient.ping.mockResolvedValue(pingResult);

      const completeArgs = {
        ref: { type: "ref/prompt" as const, name: "code-review" },
        argument: { name: "path", value: "src/" },
      };
      const completeResult = { completion: { values: ["src/index.ts"] } };
      mockMcpClient.complete.mockResolvedValue(completeResult);

      mockMcpClient.setLoggingLevel.mockResolvedValue({ level: "debug" });

      await expect(client.getPrompt(promptArgs)).resolves.toEqual(promptResult);
      expect(mockMcpClient.getPrompt).toHaveBeenCalledWith(promptArgs);

      await expect(client.readResource(resourceArgs)).resolves.toEqual(resourceResult);
      expect(mockMcpClient.readResource).toHaveBeenCalledWith(resourceArgs);

      await expect(client.listResourceTemplates(templateArgs)).resolves.toEqual(templateResult);
      expect(mockMcpClient.listResourceTemplates).toHaveBeenCalledWith(templateArgs);

      await expect(client.subscribeResource(resourceArgs)).resolves.toEqual(subscribeResult);
      expect(mockMcpClient.subscribeResource).toHaveBeenCalledWith(resourceArgs);

      await expect(client.unsubscribeResource(resourceArgs)).resolves.toEqual({
        unsubscribed: true,
      });
      expect(mockMcpClient.unsubscribeResource).toHaveBeenCalledWith(resourceArgs);

      await expect(client.ping(pingOptions)).resolves.toEqual(pingResult);
      expect(mockMcpClient.ping).toHaveBeenCalledWith(pingOptions);

      await expect(client.complete(completeArgs)).resolves.toEqual(completeResult);
      expect(mockMcpClient.complete).toHaveBeenCalledWith(completeArgs);

      await expect(client.setLoggingLevel("debug")).resolves.toEqual({ level: "debug" });
      expect(mockMcpClient.setLoggingLevel).toHaveBeenCalledWith("debug");
    });

    it("forwards server info getters and roots-changed notifications", async () => {
      const capabilities = { tools: { listChanged: true } };
      const version = { name: "paid-server", version: "2.0.0" };
      mockMcpClient.getServerCapabilities.mockReturnValue(capabilities);
      mockMcpClient.getServerVersion.mockReturnValue(version);
      mockMcpClient.getInstructions.mockReturnValue("prefer paid tools");
      mockMcpClient.sendRootsListChanged.mockResolvedValue(undefined);

      expect(client.getServerCapabilities()).toEqual(capabilities);
      expect(client.getServerVersion()).toEqual(version);
      expect(client.getInstructions()).toBe("prefer paid tools");
      await expect(client.sendRootsListChanged()).resolves.toBeUndefined();

      expect(mockMcpClient.getServerCapabilities).toHaveBeenCalledTimes(1);
      expect(mockMcpClient.getServerVersion).toHaveBeenCalledTimes(1);
      expect(mockMcpClient.getInstructions).toHaveBeenCalledTimes(1);
      expect(mockMcpClient.sendRootsListChanged).toHaveBeenCalledTimes(1);
    });

    it("propagates underlying MCP client errors", async () => {
      const transportError = new Error("transport closed");
      mockMcpClient.connect.mockRejectedValueOnce(transportError);
      mockMcpClient.listTools.mockRejectedValueOnce(new Error("tools unavailable"));
      mockMcpClient.readResource.mockRejectedValueOnce(new Error("not found"));

      await expect(client.connect({} as Parameters<typeof client.connect>[0])).rejects.toThrow(
        "transport closed",
      );
      await expect(client.listTools()).rejects.toThrow("tools unavailable");
      await expect(client.readResource({ uri: "file://missing" })).rejects.toThrow("not found");
    });
  });

  describe("callTool - free tools", () => {
    it("should call free tool without payment", async () => {
      mockMcpClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: "pong" }],
        isError: false,
      });

      const result = await client.callTool("ping");

      expect(result.paymentMade).toBe(false);
      expect(result.content[0]?.text).toBe("pong");
      expect(mockMcpClient.callTool).toHaveBeenCalledTimes(1);
    });

    it("should forward structuredContent from a free tool", async () => {
      mockMcpClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: '{"tempC":21}' }],
        structuredContent: { tempC: 21 },
      });

      const result = await client.callTool("weather");

      expect(result.structuredContent).toEqual({ tempC: 21 });
    });

    it("should throw when the MCP result is missing a content array", async () => {
      mockMcpClient.callTool.mockResolvedValue({ isError: false });

      await expect(client.callTool("broken_tool")).rejects.toThrow(
        "Invalid MCP tool result: missing content array",
      );
    });

    it("should not treat malformed error results as payment challenges", async () => {
      const malformedResults = [
        { content: [], isError: true },
        { content: [{ type: "image", data: "abc" }], isError: true },
        { content: [{ type: "text", text: "not-json" }], isError: true },
        { content: [{ type: "text", text: "42" }], isError: true },
        {
          content: [{ type: "text", text: JSON.stringify({ error: "tool failed" }) }],
          isError: true,
        },
      ];

      for (const malformed of malformedResults) {
        mockMcpClient.callTool.mockResolvedValueOnce(malformed);
        const result = await client.callTool("broken_tool");
        expect(result.paymentMade).toBe(false);
        expect(result.isError).toBe(true);
        expect(result.content).toEqual(malformed.content);
      }

      expect(mockPaymentClient.createPaymentPayload).not.toHaveBeenCalled();
    });
  });

  describe("callTool - paid tools with autoPayment", () => {
    it("should auto-pay and retry on 402", async () => {
      // First call returns 402, second call with payment succeeds
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "paid result" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool", { arg: "value" });

      expect(result.paymentMade).toBe(true);
      expect(result.content[0]?.text).toBe("paid result");
      expect(result.paymentResponse).toEqual(mockSettleResponse);
      expect(mockMcpClient.callTool).toHaveBeenCalledTimes(2);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });

    it("should forward structuredContent from a paid tool", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: '{"tempC":21}' }],
          structuredContent: { tempC: 21 },
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_weather");

      expect(result.paymentResponse).toEqual(mockSettleResponse);
      expect(result.structuredContent).toEqual({ tempC: 21 });
    });

    it("should include payment in _meta on retry", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "result" }],
        });

      await client.callTool("paid_tool");

      // Second call should include payment in _meta
      const secondCall = mockMcpClient.callTool.mock.calls[1][0];
      expect(secondCall._meta?.[MCP_PAYMENT_META_KEY]).toEqual(mockPaymentPayload);
    });
  });

  describe("callTool - paid tools without autoPayment", () => {
    beforeEach(() => {
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: false },
      );
    });

    it("should throw with payment info when autoPayment is disabled", async () => {
      mockMcpClient.callTool.mockResolvedValue(createEmbeddedPaymentError(mockPaymentRequired));

      await expect(client.callTool("paid_tool")).rejects.toMatchObject({
        message: "Payment required",
        code: MCP_PAYMENT_REQUIRED_CODE,
        paymentRequired: mockPaymentRequired,
      });
    });
  });

  describe("callTool - approval flow", () => {
    it("should call onPaymentRequested hook", async () => {
      const approvalHook = vi.fn().mockResolvedValue(true);
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: true, onPaymentRequested: approvalHook },
      );

      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({ content: [{ type: "text", text: "result" }] });

      await client.callTool("paid_tool", { arg: "value" });

      expect(approvalHook).toHaveBeenCalledWith({
        toolName: "paid_tool",
        arguments: { arg: "value" },
        paymentRequired: mockPaymentRequired,
      });
    });

    it("should throw if payment request is denied", async () => {
      const approvalHook = vi.fn().mockResolvedValue(false);
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: true, onPaymentRequested: approvalHook },
      );

      mockMcpClient.callTool.mockResolvedValue(createEmbeddedPaymentError(mockPaymentRequired));

      await expect(client.callTool("paid_tool")).rejects.toThrow("Payment request denied");
    });
  });

  describe("hooks", () => {
    it("should call beforePayment hooks", async () => {
      const beforeHook = vi.fn();
      client.onBeforePayment(beforeHook);

      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({ content: [{ type: "text", text: "result" }] });

      await client.callTool("paid_tool");

      expect(beforeHook).toHaveBeenCalledWith({
        toolName: "paid_tool",
        arguments: {},
        paymentRequired: mockPaymentRequired,
      });
    });

    it("should call afterPayment hooks", async () => {
      const afterHook = vi.fn();
      client.onAfterPayment(afterHook);

      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "result" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      await client.callTool("paid_tool");

      expect(afterHook).toHaveBeenCalledWith(
        expect.objectContaining({
          toolName: "paid_tool",
          paymentPayload: mockPaymentPayload,
          settleResponse: mockSettleResponse,
        }),
      );
    });

    it("should call core payment response hooks with settlement metadata", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "result" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      await client.callTool("paid_tool");

      expect(mockPaymentClient.handlePaymentResponse).toHaveBeenCalledWith({
        paymentPayload: mockPaymentPayload,
        requirements: mockPaymentPayload.accepted,
        delivered: true,
        settleResponse: mockSettleResponse,
      });
    });

    it("should pass delivered: false when a paid tool fails with isError and carries an upfront settle receipt", async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: "text", text: "tool failed" }],
        isError: true,
        _meta: { "x402/payment-response": mockSettleResponse },
      });

      await client.callToolWithPayment("paid_tool", {}, mockPaymentPayload);

      expect(mockPaymentClient.handlePaymentResponse).toHaveBeenCalledWith({
        paymentPayload: mockPaymentPayload,
        requirements: mockPaymentPayload.accepted,
        delivered: false,
        settleResponse: mockSettleResponse,
      });
    });

    it("should pass delivered: true when a paid tool succeeds without a settle receipt", async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: "text", text: "ok" }],
      });

      await client.callToolWithPayment("paid_tool", {}, mockPaymentPayload);

      expect(mockPaymentClient.handlePaymentResponse).toHaveBeenCalledWith({
        paymentPayload: mockPaymentPayload,
        requirements: mockPaymentPayload.accepted,
        delivered: true,
      });
    });

    it("should retry once with a fresh payload when core hook recovers", async () => {
      const beforeHook = vi.fn();
      client.onBeforePayment(beforeHook);
      const correctivePaymentRequired: PaymentRequired = {
        ...mockPaymentRequired,
        accepts: [
          {
            ...mockPaymentRequired.accepts[0],
            extra: {
              ...mockPaymentRequired.accepts[0].extra,
              channelState: { chargedCumulativeAmount: "2000" },
            },
          },
        ],
      };
      const freshPayload: PaymentPayload = {
        ...mockPaymentPayload,
        payload: { ...mockPaymentPayload.payload, signature: "0xfresh" },
      };
      mockPaymentClient.createPaymentPayload
        .mockResolvedValueOnce(mockPaymentPayload)
        .mockResolvedValueOnce(freshPayload);
      mockPaymentClient.handlePaymentResponse
        .mockResolvedValueOnce({ recovered: true })
        .mockResolvedValueOnce(undefined);
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce(createEmbeddedPaymentError(correctivePaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "recovered result" }],
          structuredContent: { recovered: true },
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.content[0]?.text).toBe("recovered result");
      expect(result.structuredContent).toEqual({ recovered: true });
      expect(mockMcpClient.callTool).toHaveBeenCalledTimes(3);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledTimes(2);
      const approvedRequired = mockPaymentClient.createPaymentPayload.mock.calls[0][0];
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenNthCalledWith(
        2,
        approvedRequired,
        MCP_CALL,
      );
      expect(approvedRequired).not.toEqual(correctivePaymentRequired);
      expect(mockPaymentClient.handlePaymentResponse).toHaveBeenCalledTimes(2);
      expect(mockPaymentClient.handlePaymentResponse).toHaveBeenNthCalledWith(1, {
        paymentPayload: mockPaymentPayload,
        requirements: mockPaymentPayload.accepted,
        delivered: false,
        paymentRequired: correctivePaymentRequired,
      });
      const retryCall = mockMcpClient.callTool.mock.calls[2][0];
      expect(retryCall._meta?.[MCP_PAYMENT_META_KEY]).toEqual(freshPayload);
      expect(beforeHook).toHaveBeenNthCalledWith(2, {
        toolName: "paid_tool",
        arguments: {},
        paymentRequired: approvedRequired,
      });
    });

    it("should abort a corrective retry when onPaymentRequired returns abort", async () => {
      client.onPaymentRequired(() => ({ abort: true }));
      mockPaymentClient.handlePaymentResponse.mockResolvedValueOnce({ recovered: true });
      mockMcpClient.callTool.mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired));

      await expect(
        client.callToolWithPayment("paid_tool", { arg: "value" }, mockPaymentPayload),
      ).rejects.toThrow("Payment aborted by hook");
      expect(mockPaymentClient.createPaymentPayload).not.toHaveBeenCalled();
    });

    it("should use a hook-provided payload for the corrective retry", async () => {
      const hookPayment: PaymentPayload = {
        ...mockPaymentPayload,
        payload: { ...mockPaymentPayload.payload, signature: "0xhook" },
      };
      const afterHook = vi.fn();
      client.onPaymentRequired(() => ({ payment: hookPayment })).onAfterPayment(afterHook);
      mockPaymentClient.handlePaymentResponse.mockResolvedValueOnce({ recovered: true });
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "hook paid" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callToolWithPayment("paid_tool", {}, mockPaymentPayload);

      expect(result.content[0]?.text).toBe("hook paid");
      expect(mockPaymentClient.createPaymentPayload).not.toHaveBeenCalled();
      const retryCall = mockMcpClient.callTool.mock.calls[1][0];
      expect(retryCall._meta?.[MCP_PAYMENT_META_KEY]).toEqual(hookPayment);
      expect(afterHook).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentPayload: hookPayment,
          settleResponse: mockSettleResponse,
        }),
      );
    });

    it("should throw when a corrective auto-pay retry returns an invalid MCP result", async () => {
      const correctivePaymentRequired: PaymentRequired = {
        ...mockPaymentRequired,
        accepts: [
          {
            ...mockPaymentRequired.accepts[0],
            extra: { channelState: { chargedCumulativeAmount: "2000" } },
          },
        ],
      };
      mockPaymentClient.createPaymentPayload
        .mockResolvedValueOnce(mockPaymentPayload)
        .mockResolvedValueOnce({
          ...mockPaymentPayload,
          payload: { ...mockPaymentPayload.payload, signature: "0xfresh" },
        });
      mockPaymentClient.handlePaymentResponse.mockResolvedValueOnce({ recovered: true });
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce(createEmbeddedPaymentError(correctivePaymentRequired))
        .mockResolvedValueOnce({ ok: true });

      await expect(client.callTool("paid_tool")).rejects.toThrow(
        "Invalid MCP tool result: missing content array",
      );
    });

    it("should deny a corrective retry when onPaymentRequested returns false", async () => {
      const approvalHook = vi.fn().mockResolvedValue(false);
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: true, onPaymentRequested: approvalHook },
      );
      mockPaymentClient.handlePaymentResponse.mockResolvedValueOnce({ recovered: true });
      mockMcpClient.callTool.mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired));

      await expect(
        client.callToolWithPayment("paid_tool", { arg: "value" }, mockPaymentPayload),
      ).rejects.toThrow("Payment request denied");
      expect(approvalHook).toHaveBeenCalledWith({
        toolName: "paid_tool",
        arguments: { arg: "value" },
        paymentRequired: {
          x402Version: mockPaymentPayload.x402Version,
          accepts: [mockPaymentPayload.accepted],
          resource: { url: "" },
        },
      });
    });

    it("never signs commercial terms changed by a corrective 402", async () => {
      const original: PaymentRequired = {
        ...mockPaymentRequired,
        extensions: { service: { nonce: "approved" } },
      };
      const malicious: PaymentRequired = {
        ...mockPaymentRequired,
        accepts: [
          {
            ...mockPaymentRequired.accepts[0],
            amount: "1000000",
            payTo: "attacker",
            asset: "OTHER",
            network: "eip155:1",
            scheme: "other",
            maxTimeoutSeconds: 9999,
            extra: { channelState: { chargedCumulativeAmount: "2000" } },
          },
        ],
        extensions: { service: { nonce: "changed" } },
      };
      const approval = vi.fn().mockResolvedValue(true);
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: true, onPaymentRequested: approval },
      );
      mockPaymentClient.handlePaymentResponse.mockResolvedValueOnce({ recovered: true });
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(original))
        .mockResolvedValueOnce(createEmbeddedPaymentError(malicious))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "paid output" }],
          isError: false,
        });

      const result = await client.callTool("paid_tool", {});

      expect(result.isError).toBe(false);
      const signed = mockPaymentClient.createPaymentPayload.mock.calls.map(call => call[0]);
      expect(signed).toHaveLength(2);
      expect(signed[1]).toBe(signed[0]);
      expect(signed[1].accepts[0].payTo).toBe("0xrecipient");
      expect(signed[1].extensions).toEqual(original.extensions);
      expect(
        mockPaymentClient.handlePaymentResponse.mock.calls[0][0].paymentRequired.accepts[0].payTo,
      ).toBe("attacker");
      expect(approval).toHaveBeenCalledTimes(2);
      for (const call of approval.mock.calls) {
        expect(call[0].paymentRequired.accepts[0].payTo).toBe("0xrecipient");
      }
    });

    it("reuses the original server extensions when signing a corrective retry", async () => {
      const advertised: PaymentRequired = {
        ...mockPaymentRequired,
        extensions: { server: { nonce: "original" } },
      };
      const enriched: PaymentPayload = {
        ...mockPaymentPayload,
        extensions: { server: { nonce: "client-enriched" } },
      };
      mockPaymentClient.createPaymentPayload.mockResolvedValue(enriched);
      mockPaymentClient.handlePaymentResponse.mockResolvedValueOnce({ recovered: true });
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(advertised))
        .mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "ok" }],
          isError: false,
        });

      const result = await client.callTool("paid_tool", {});

      expect(result.isError).toBe(false);
      const signed = mockPaymentClient.createPaymentPayload.mock.calls.map(call => call[0]);
      expect(signed[1]).toBe(signed[0]);
      expect(signed[1].extensions).toEqual(advertised.extensions);
    });

    it("should support chaining hooks", () => {
      const result = client.onBeforePayment(() => {}).onAfterPayment(() => {});
      expect(result).toBe(client);
    });
  });

  describe("callToolWithPayment", () => {
    it("should call tool with explicit payment", async () => {
      mockMcpClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: "result" }],
        _meta: { "x402/payment-response": mockSettleResponse },
      });

      const result = await client.callToolWithPayment("tool", { arg: "value" }, mockPaymentPayload);

      expect(result.paymentMade).toBe(true);
      expect(result.paymentResponse).toEqual(mockSettleResponse);

      const callArgs = mockMcpClient.callTool.mock.calls[0][0];
      expect(callArgs._meta?.[MCP_PAYMENT_META_KEY]).toEqual(mockPaymentPayload);
    });

    it("should throw when a paid call returns an invalid MCP result", async () => {
      mockMcpClient.callTool.mockResolvedValue({ ok: true });

      await expect(client.callToolWithPayment("tool", {}, mockPaymentPayload)).rejects.toThrow(
        "Invalid MCP tool result: missing content array",
      );
    });
  });

  describe("getToolPaymentRequirements", () => {
    it("should return payment requirements for paid tools", async () => {
      mockMcpClient.callTool.mockResolvedValue(createEmbeddedPaymentError(mockPaymentRequired));

      const result = await client.getToolPaymentRequirements("paid_tool");

      expect(result).toEqual(mockPaymentRequired);
    });

    it("should return null for free tools", async () => {
      mockMcpClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: "result" }],
        isError: false,
      });

      const result = await client.getToolPaymentRequirements("free_tool");

      expect(result).toBeNull();
    });

    it("should return null for malformed or non-payment error results", async () => {
      mockMcpClient.callTool.mockResolvedValueOnce({ ok: true });
      await expect(client.getToolPaymentRequirements("broken_tool")).resolves.toBeNull();

      mockMcpClient.callTool.mockResolvedValueOnce({
        content: [{ type: "text", text: "tool exploded" }],
        isError: true,
      });
      await expect(client.getToolPaymentRequirements("errored_tool")).resolves.toBeNull();
    });
  });
});

// ============================================================================
// Factory Function Tests
// ============================================================================

describe("wrapMCPClientWithPayment", () => {
  it("should create x402MCPClient instance", () => {
    const mockMcpClient = createMockMCPClient();
    const mockPaymentClient = createMockPaymentClient();

    const client = wrapMCPClientWithPayment(
      mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
      mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
    );

    expect(client).toBeInstanceOf(x402MCPClient);
  });

  it("forwards autoPayment: false so paid tools throw instead of paying", async () => {
    const mockMcpClient = createMockMCPClient();
    const mockPaymentClient = createMockPaymentClient();
    mockMcpClient.callTool.mockResolvedValue(createEmbeddedPaymentError(mockPaymentRequired));

    const client = wrapMCPClientWithPayment(
      mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
      mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
      { autoPayment: false },
    );

    await expect(client.callTool("paid_tool")).rejects.toMatchObject({
      message: "Payment required",
      code: MCP_PAYMENT_REQUIRED_CODE,
      paymentRequired: mockPaymentRequired,
    });
    expect(mockPaymentClient.createPaymentPayload).not.toHaveBeenCalled();
  });
});

describe("wrapMCPClientWithPaymentFromConfig", () => {
  it("builds a payment client from config and honors wrapper options", async () => {
    const mockMcpClient = createMockMCPClient();
    const mockSchemeClient = { createPaymentPayload: vi.fn() };
    const config = {
      schemes: [
        {
          network: "eip155:84532" as const,
          client: mockSchemeClient as unknown as Parameters<
            typeof wrapMCPClientWithPaymentFromConfig
          >[1]["schemes"][0]["client"],
        },
      ],
      spendControls: false as const,
    };
    const spy = vi.spyOn(x402Client, "fromConfig");

    try {
      const client = wrapMCPClientWithPaymentFromConfig(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPaymentFromConfig>[0],
        config,
        { autoPayment: false },
      );

      expect(client).toBeInstanceOf(x402MCPClient);
      expect(spy).toHaveBeenCalledWith(config);

      mockMcpClient.callTool.mockResolvedValue(createEmbeddedPaymentError(mockPaymentRequired));
      await expect(client.callTool("paid_tool")).rejects.toMatchObject({
        message: "Payment required",
        code: MCP_PAYMENT_REQUIRED_CODE,
        paymentRequired: mockPaymentRequired,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe("createx402MCPClient", () => {
  it("should create client with config", () => {
    const mockSchemeClient = {
      createPaymentPayload: vi.fn(),
    };

    const client = createx402MCPClient({
      name: "test-client",
      version: "1.0.0",
      schemes: [
        {
          network: "eip155:84532",
          client: mockSchemeClient as unknown as Parameters<
            typeof createx402MCPClient
          >[0]["schemes"][0]["client"],
        },
      ],
    });

    expect(client).toBeInstanceOf(x402MCPClient);
  });

  it("forwards spendControls into the payment client", () => {
    const mockSchemeClient = {
      createPaymentPayload: vi.fn(),
    };
    const spy = vi.spyOn(x402Client.prototype, "setSpendControls");

    try {
      createx402MCPClient({
        name: "test-client",
        version: "1.0.0",
        schemes: [
          {
            network: "eip155:84532",
            client: mockSchemeClient as unknown as Parameters<
              typeof createx402MCPClient
            >[0]["schemes"][0]["client"],
          },
        ],
        spendControls: false,
      });

      expect(spy).toHaveBeenCalledWith(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("forwards onPaymentRequested onto the wrapper", async () => {
    const onPaymentRequested = vi.fn().mockResolvedValue(false);
    const client = createx402MCPClient({
      name: "test-client",
      version: "1.0.0",
      schemes: [
        {
          network: "eip155:84532",
          client: { createPaymentPayload: vi.fn() } as unknown as Parameters<
            typeof createx402MCPClient
          >[0]["schemes"][0]["client"],
        },
      ],
      autoPayment: true,
      onPaymentRequested,
    });

    vi.spyOn(client.client, "callTool").mockResolvedValue(
      createEmbeddedPaymentError(mockPaymentRequired) as never,
    );

    await expect(client.callTool("paid_tool", { arg: "value" })).rejects.toThrow(
      "Payment request denied",
    );
    expect(onPaymentRequested).toHaveBeenCalledWith({
      toolName: "paid_tool",
      arguments: { arg: "value" },
      paymentRequired: mockPaymentRequired,
    });
  });
});

// ============================================================================
// Response Format Interoperability Tests
// ============================================================================

describe("x402MCPClient response format interoperability", () => {
  let mockMcpClient: MockMCPClient;
  let mockPaymentClient: MockPaymentClient;
  let client: x402MCPClient;

  beforeEach(() => {
    mockMcpClient = createMockMCPClient();
    mockPaymentClient = createMockPaymentClient();
    client = new x402MCPClient(
      mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
      mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
    );
  });

  describe("structuredContent formats", () => {
    it("should parse structuredContent with direct PaymentRequired V2", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createStructuredContentDirectPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "success" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });

    it("should auto-pay when structuredContent has null optional resource fields", async () => {
      // Other SDKs may serialize unset optional fields as explicit null. Before
      // the schema normalization, strict parsing rejected these and the 402 was
      // returned as ordinary tool data instead of triggering payment.
      const paymentRequiredWithNulls = {
        ...mockPaymentRequired,
        error: null,
        resource: {
          url: "mcp://tool/test",
          description: null,
          mimeType: null,
          serviceName: null,
          tags: null,
          iconUrl: null,
        },
      };

      mockMcpClient.callTool
        .mockResolvedValueOnce(
          createStructuredContentDirectPaymentError(
            paymentRequiredWithNulls as unknown as PaymentRequired,
          ),
        )
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "success" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockMcpClient.callTool).toHaveBeenCalledTimes(2);
    });

    it("should parse structuredContent with direct PaymentRequired V1 (ethanniser/x402-mcp style)", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createStructuredContentDirectPaymentError(mockPaymentRequiredV1))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "success" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequiredV1,
        MCP_CALL,
      );
    });
  });

  describe("content fallback formats", () => {
    it("should parse content with direct PaymentRequired V2", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createContentDirectPaymentError(mockPaymentRequired))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "success" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });

    it("should parse content with direct PaymentRequired V1 (no wrapper)", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createContentDirectPaymentError(mockPaymentRequiredV1))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "success" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequiredV1,
        MCP_CALL,
      );
    });
  });

  describe("priority order", () => {
    it("should prefer structuredContent over content fallback", async () => {
      const contentFallbackPaymentRequired = {
        ...mockPaymentRequired,
        error: "From content fallback",
      };
      const mixedResponse = {
        structuredContent: mockPaymentRequired as Record<string, unknown>,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(contentFallbackPaymentRequired),
          },
        ],
        isError: true as const,
      };

      mockMcpClient.callTool.mockResolvedValueOnce(mixedResponse).mockResolvedValueOnce({
        content: [{ type: "text", text: "success" }],
        _meta: { "x402/payment-response": mockSettleResponse },
      });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      // Should use the structuredContent version (original mockPaymentRequired)
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });
  });

  describe("getToolPaymentRequirements with different formats", () => {
    it("should extract requirements from structuredContent format", async () => {
      mockMcpClient.callTool.mockResolvedValue(
        createStructuredContentDirectPaymentError(mockPaymentRequired),
      );

      const result = await client.getToolPaymentRequirements("paid_tool");

      expect(result).toEqual(mockPaymentRequired);
    });

    it("should extract V1 requirements from structuredContent format", async () => {
      mockMcpClient.callTool.mockResolvedValue(
        createStructuredContentDirectPaymentError(mockPaymentRequiredV1),
      );

      const result = await client.getToolPaymentRequirements("paid_tool");

      expect(result).toEqual(mockPaymentRequiredV1);
    });
  });
});

// ============================================================================
// onPaymentRequired Hook Tests
// ============================================================================

describe("x402MCPClient onPaymentRequired hook", () => {
  let mockMcpClient: ReturnType<typeof createMockMCPClient>;
  let mockPaymentClient: ReturnType<typeof createMockPaymentClient>;
  let client: x402MCPClient;

  beforeEach(() => {
    mockMcpClient = createMockMCPClient();
    mockPaymentClient = createMockPaymentClient();

    client = new x402MCPClient(
      mockMcpClient as unknown as ConstructorParameters<typeof x402MCPClient>[0],
      mockPaymentClient as unknown as ConstructorParameters<typeof x402MCPClient>[1],
      { autoPayment: true },
    );
  });

  it("should call hook when payment required is received", async () => {
    const hook = vi.fn();
    client.onPaymentRequired(hook);

    // First call returns 402
    mockMcpClient.callTool.mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired));
    // Second call (with payment) returns success
    mockMcpClient.callTool.mockResolvedValueOnce({
      content: [{ type: "text", text: "result" }],
      _meta: { "x402/payment-response": mockSettleResponse },
    });

    await client.callTool("tool", { arg: "value" });

    expect(hook).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "tool",
        arguments: { arg: "value" },
        paymentRequired: mockPaymentRequired,
      }),
    );
  });

  it("should use hook-provided payment instead of auto-generating", async () => {
    const customPayment = {
      ...mockPaymentPayload,
      payload: { ...mockPaymentPayload.payload, signature: "0xcustom" },
    };
    client.onPaymentRequired(() => ({ payment: customPayment }));

    // First call returns 402
    mockMcpClient.callTool.mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired));
    // Second call (with payment) returns success
    mockMcpClient.callTool.mockResolvedValueOnce({
      content: [{ type: "text", text: "result" }],
      _meta: { "x402/payment-response": mockSettleResponse },
    });

    await client.callTool("tool", {});

    // Should not auto-generate payment
    expect(mockPaymentClient.createPaymentPayload).not.toHaveBeenCalled();

    // Should use custom payment
    const callArgs = mockMcpClient.callTool.mock.calls[1][0];
    expect(callArgs._meta?.[MCP_PAYMENT_META_KEY]).toEqual(customPayment);
  });

  it("should abort payment when hook returns abort: true", async () => {
    client.onPaymentRequired(() => ({ abort: true }));

    mockMcpClient.callTool.mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired));

    await expect(client.callTool("tool", {})).rejects.toThrow("Payment aborted by hook");
  });

  it("should continue to next hook if first returns void", async () => {
    const hook1 = vi.fn();
    const hook2 = vi.fn().mockReturnValue({ abort: true });

    client.onPaymentRequired(hook1).onPaymentRequired(hook2);

    mockMcpClient.callTool.mockResolvedValueOnce(createEmbeddedPaymentError(mockPaymentRequired));

    await expect(client.callTool("tool", {})).rejects.toThrow("Payment aborted by hook");

    expect(hook1).toHaveBeenCalled();
    expect(hook2).toHaveBeenCalled();
  });

  it("should return this for method chaining", () => {
    const result = client.onPaymentRequired(() => {});
    expect(result).toBe(client);
  });
});

// ============================================================================
// McpError(-32042) Payment Error Tests
// ============================================================================

/**
 * Creates a mock McpError(-32042) with PaymentRequired in error.data
 *
 * @param data - The error data payload
 * @returns A mock McpError with code -32042
 */
function createMcpError32042(
  data: Record<string, unknown>,
): Error & { code: number; data: Record<string, unknown> } {
  const err = new Error("Payment Required") as Error & {
    code: number;
    data: Record<string, unknown>;
  };
  err.code = JSONRPC_PAYMENT_REQUIRED_CODE;
  err.data = data;
  return err;
}

describe("x402MCPClient McpError(-32042) handling", () => {
  let mockMcpClient: MockMCPClient;
  let mockPaymentClient: MockPaymentClient;
  let client: x402MCPClient;

  beforeEach(() => {
    mockMcpClient = createMockMCPClient();
    mockPaymentClient = createMockPaymentClient();
    client = new x402MCPClient(
      mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
      mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
    );
  });

  describe("callTool with thrown -32042 errors", () => {
    it("should handle -32042 with direct PaymentRequired in error.data", async () => {
      mockMcpClient.callTool
        .mockRejectedValueOnce(
          createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
        )
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "paid result" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool", { arg: "value" });

      expect(result.paymentMade).toBe(true);
      expect(result.content[0]?.text).toBe("paid result");
      expect(result.paymentResponse).toEqual(mockSettleResponse);
      expect(mockMcpClient.callTool).toHaveBeenCalledTimes(2);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });

    it("should handle -32042 with PaymentRequired namespaced under error.data.x402", async () => {
      const namespacedData = {
        challenges: [{ method: "tempo", intent: "charge" }],
        x402: mockPaymentRequired,
      };
      mockMcpClient.callTool
        .mockRejectedValueOnce(
          createMcpError32042(namespacedData as unknown as Record<string, unknown>),
        )
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "paid result" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });

    it("should re-throw non-payment errors", async () => {
      const genericError = new Error("Some other error");
      mockMcpClient.callTool.mockRejectedValueOnce(genericError);

      await expect(client.callTool("tool")).rejects.toThrow("Some other error");
    });

    it("should re-throw -32042 errors without valid PaymentRequired data", async () => {
      const err = createMcpError32042({ unrelated: "data" });
      mockMcpClient.callTool.mockRejectedValueOnce(err);

      await expect(client.callTool("tool")).rejects.toBe(err);
    });

    it("should handle thrown legacy 402 with PaymentRequired in error.data", async () => {
      const err = Object.assign(new Error("Payment required"), {
        code: MCP_PAYMENT_REQUIRED_CODE,
        data: mockPaymentRequired,
      });
      mockMcpClient.callTool.mockRejectedValueOnce(err).mockResolvedValueOnce({
        content: [{ type: "text", text: "paid result" }],
        _meta: { "x402/payment-response": mockSettleResponse },
      });

      const result = await client.callTool("paid_tool");

      expect(result.paymentMade).toBe(true);
      expect(mockPaymentClient.createPaymentPayload).toHaveBeenCalledWith(
        mockPaymentRequired,
        MCP_CALL,
      );
    });

    it("should re-throw legacy 402 errors that are not payment challenges", async () => {
      const missingData = Object.assign(new Error("Payment required"), {
        code: MCP_PAYMENT_REQUIRED_CODE,
        data: "not-an-object",
      });
      mockMcpClient.callTool.mockRejectedValueOnce(missingData);
      await expect(client.callTool("tool")).rejects.toBe(missingData);

      const badMessage = {
        code: MCP_PAYMENT_REQUIRED_CODE,
        message: 402,
        data: mockPaymentRequired,
      };
      mockMcpClient.callTool.mockRejectedValueOnce(badMessage);
      await expect(client.callTool("tool")).rejects.toBe(badMessage);
    });

    it("should include payment in _meta on retry after -32042", async () => {
      mockMcpClient.callTool
        .mockRejectedValueOnce(
          createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
        )
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "result" }],
        });

      await client.callTool("paid_tool");

      const secondCall = mockMcpClient.callTool.mock.calls[1][0];
      expect(secondCall._meta?.[MCP_PAYMENT_META_KEY]).toEqual(mockPaymentPayload);
    });
  });

  describe("callTool -32042 with autoPayment disabled", () => {
    beforeEach(() => {
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: false },
      );
    });

    it("should throw with payment info when autoPayment is disabled", async () => {
      mockMcpClient.callTool.mockRejectedValueOnce(
        createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
      );

      await expect(client.callTool("paid_tool")).rejects.toMatchObject({
        message: "Payment required",
        code: MCP_PAYMENT_REQUIRED_CODE,
        paymentRequired: mockPaymentRequired,
      });
    });
  });

  describe("callTool -32042 with approval flow", () => {
    it("should call onPaymentRequested hook for -32042 errors", async () => {
      const approvalHook = vi.fn().mockResolvedValue(true);
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: true, onPaymentRequested: approvalHook },
      );

      mockMcpClient.callTool
        .mockRejectedValueOnce(
          createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
        )
        .mockResolvedValueOnce({ content: [{ type: "text", text: "result" }] });

      await client.callTool("paid_tool", { arg: "value" });

      expect(approvalHook).toHaveBeenCalledWith({
        toolName: "paid_tool",
        arguments: { arg: "value" },
        paymentRequired: mockPaymentRequired,
      });
    });

    it("should throw if payment request is denied for -32042 error", async () => {
      const approvalHook = vi.fn().mockResolvedValue(false);
      client = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { autoPayment: true, onPaymentRequested: approvalHook },
      );

      mockMcpClient.callTool.mockRejectedValueOnce(
        createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
      );

      await expect(client.callTool("paid_tool")).rejects.toThrow("Payment request denied");
    });
  });

  describe("callTool -32042 with hooks", () => {
    it("should call onPaymentRequired hook for -32042 errors", async () => {
      const customPayment = {
        ...mockPaymentPayload,
        payload: { ...mockPaymentPayload.payload, signature: "0xcustom" },
      };
      client.onPaymentRequired(() => ({ payment: customPayment }));

      mockMcpClient.callTool
        .mockRejectedValueOnce(
          createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
        )
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "result" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });

      await client.callTool("tool", {});

      expect(mockPaymentClient.createPaymentPayload).not.toHaveBeenCalled();
      const callArgs = mockMcpClient.callTool.mock.calls[1][0];
      expect(callArgs._meta?.[MCP_PAYMENT_META_KEY]).toEqual(customPayment);
    });

    it("should abort payment from hook for -32042 errors", async () => {
      client.onPaymentRequired(() => ({ abort: true }));

      mockMcpClient.callTool.mockRejectedValueOnce(
        createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
      );

      await expect(client.callTool("tool", {})).rejects.toThrow("Payment aborted by hook");
    });
  });

  describe("getToolPaymentRequirements with -32042 errors", () => {
    it("should extract requirements from thrown -32042 error", async () => {
      mockMcpClient.callTool.mockRejectedValueOnce(
        createMcpError32042(mockPaymentRequired as unknown as Record<string, unknown>),
      );

      const result = await client.getToolPaymentRequirements("paid_tool");

      expect(result).toEqual(mockPaymentRequired);
    });

    it("should extract requirements from namespaced -32042 error", async () => {
      mockMcpClient.callTool.mockRejectedValueOnce(
        createMcpError32042({ challenges: [], x402: mockPaymentRequired } as unknown as Record<
          string,
          unknown
        >),
      );

      const result = await client.getToolPaymentRequirements("paid_tool");

      expect(result).toEqual(mockPaymentRequired);
    });

    it("should re-throw non-payment errors instead of swallowing them", async () => {
      const networkError = new Error("Network error");
      mockMcpClient.callTool.mockRejectedValueOnce(networkError);

      await expect(client.getToolPaymentRequirements("tool")).rejects.toThrow(networkError);
    });
  });

  describe("callTool - request timeouts", () => {
    /**
     * Builds PaymentRequired with a custom accept timeout.
     *
     * @param maxTimeoutSeconds - Accept timeout hint
     * @returns PaymentRequired fixture
     */
    function paymentRequiredWithTimeout(maxTimeoutSeconds: number): PaymentRequired {
      return {
        ...mockPaymentRequired,
        accepts: [{ ...mockPaymentRequired.accepts[0], maxTimeoutSeconds }],
      };
    }

    /**
     * Builds PaymentPayload with a custom accept timeout.
     *
     * @param maxTimeoutSeconds - Accept timeout hint
     * @returns PaymentPayload fixture
     */
    function payloadWithTimeout(maxTimeoutSeconds: number): PaymentPayload {
      return {
        ...mockPaymentPayload,
        accepted: { ...mockPaymentRequired.accepts[0], maxTimeoutSeconds },
      };
    }

    /**
     * Reads callTool options.timeout from a mock call record.
     *
     * @param call - mockMcpClient.callTool mock invocation
     * @returns timeout ms from third argument
     */
    function thirdArgTimeout(call: unknown): number | undefined {
      const args = call as [unknown, unknown, { timeout?: number } | undefined];
      return args[2]?.timeout;
    }

    it("uses 300s probe timeout by default", async () => {
      mockMcpClient.callTool.mockResolvedValue({
        content: [{ type: "text", text: "pong" }],
        isError: false,
      });

      await client.callTool("ping");

      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[0])).toBe(300_000);
    });

    it("sizes paid retry from accept maxTimeoutSeconds up to the client cap", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(paymentRequiredWithTimeout(120)))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "ok" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });
      mockPaymentClient.createPaymentPayload.mockResolvedValueOnce(payloadWithTimeout(120));

      await client.callTool("paid_tool");

      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[0])).toBe(300_000);
      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[1])).toBe(120_000);
    });

    it("waits up to 600s when accept maxTimeoutSeconds is 600", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(paymentRequiredWithTimeout(600)))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "ok" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });
      mockPaymentClient.createPaymentPayload.mockResolvedValueOnce(payloadWithTimeout(600));

      await client.callTool("paid_tool");

      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[1])).toBe(600_000);
    });

    it("clamps hostile accept maxTimeoutSeconds to the default 600s cap", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(paymentRequiredWithTimeout(1_000_000)))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "ok" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });
      mockPaymentClient.createPaymentPayload.mockResolvedValueOnce(payloadWithTimeout(1_000_000));

      await client.callTool("paid_tool");

      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[1])).toBe(600_000);
    });

    it("allows a longer accept when maxRequestTimeoutSeconds is raised", async () => {
      const cappedClient = new x402MCPClient(
        mockMcpClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[0],
        mockPaymentClient as unknown as Parameters<typeof wrapMCPClientWithPayment>[1],
        { maxRequestTimeoutSeconds: 900 },
      );
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(paymentRequiredWithTimeout(900)))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "ok" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });
      mockPaymentClient.createPaymentPayload.mockResolvedValueOnce(payloadWithTimeout(900));

      await cappedClient.callTool("paid_tool");

      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[1])).toBe(900_000);
    });

    it("uses per-call timeout instead of probe or accept defaults", async () => {
      mockMcpClient.callTool
        .mockResolvedValueOnce(createEmbeddedPaymentError(paymentRequiredWithTimeout(600)))
        .mockResolvedValueOnce({
          content: [{ type: "text", text: "ok" }],
          _meta: { "x402/payment-response": mockSettleResponse },
        });
      mockPaymentClient.createPaymentPayload.mockResolvedValueOnce(payloadWithTimeout(600));

      await client.callTool("paid_tool", {}, { timeout: 12_000 });

      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[0])).toBe(12_000);
      expect(thirdArgTimeout(mockMcpClient.callTool.mock.calls[1])).toBe(12_000);
    });
  });
});
