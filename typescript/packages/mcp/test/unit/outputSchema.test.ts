import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { x402Client } from "@x402/core/client";
import type { PaymentRequired, SchemeNetworkClient } from "@x402/core/types";
import { x402MCPClient } from "../../src";
import { MCP_PAYMENT_META_KEY } from "../../src/types";

const NETWORK = "eip155:84532" as const;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

const paymentRequired: PaymentRequired = {
  x402Version: 2,
  resource: { url: "mcp://tool/get_weather" },
  accepts: [
    {
      scheme: "exact",
      network: NETWORK,
      amount: "1000",
      asset: ASSET,
      payTo: "0x1234567890123456789012345678901234567890",
      maxTimeoutSeconds: 60,
      extra: {},
    },
  ],
};

const scheme: SchemeNetworkClient = {
  scheme: "exact",
  findDefaultAsset: () => ({ asset: ASSET, decimals: 6, symbol: "USDC" }),
  createPaymentPayload: async x402Version => ({ x402Version, payload: { signature: "0x" } }),
};

/**
 * Builds the tool error that carries a 402 on the MCP transport.
 *
 * @param body - Payment required response to send
 * @returns Tool result with the response in structuredContent and content
 */
function paymentRequiredResult(body: PaymentRequired): CallToolResult {
  return {
    isError: true,
    structuredContent: { ...body },
    content: [{ type: "text", text: JSON.stringify(body) }],
  };
}

/**
 * Connects a client that has listed the tools to a paid tool with an outputSchema.
 *
 * @param paidResult - Result the tool returns once a payment is attached
 * @returns Connected x402 MCP client
 */
async function connect(paidResult: CallToolResult): Promise<x402MCPClient> {
  const server = new Server({ name: "server", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "get_weather",
        inputSchema: { type: "object" },
        outputSchema: {
          type: "object",
          properties: { temperature: { type: "number" } },
          required: ["temperature"],
        },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) =>
    params._meta?.[MCP_PAYMENT_META_KEY] ? paidResult : paymentRequiredResult(paymentRequired),
  );

  const client = new x402MCPClient(
    new Client({ name: "client", version: "1.0.0" }),
    new x402Client().register(NETWORK, scheme),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  await client.listTools();
  return client;
}

describe("paid tools with an outputSchema", () => {
  const weather: CallToolResult = {
    content: [{ type: "text", text: "20" }],
    structuredContent: { temperature: 20 },
  };

  it("pays after the tools have been listed", async () => {
    const client = await connect(weather);

    const result = await client.callTool("get_weather");

    expect(result.paymentMade).toBe(true);
    expect(result.structuredContent).toEqual({ temperature: 20 });
  });

  it("returns the payment requirements", async () => {
    const client = await connect(weather);

    expect(await client.getToolPaymentRequirements("get_weather")).toEqual(paymentRequired);
  });

  it("returns a failed settlement and runs the after-payment hooks", async () => {
    const failure = { ...paymentRequired, error: "Payment settlement failed" };
    const client = await connect(paymentRequiredResult(failure));
    const afterPayment = vi.fn();
    client.onAfterPayment(afterPayment);

    const result = await client.callTool("get_weather");

    expect(result.paymentMade).toBe(true);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(failure);
    expect(afterPayment).toHaveBeenCalledOnce();
  });

  it("still rejects a successful result that does not match the schema", async () => {
    const client = await connect({ content: [], structuredContent: { temperature: "hot" } });

    await expect(client.callTool("get_weather")).rejects.toThrow(
      "does not match the tool's output schema",
    );
  });
});
