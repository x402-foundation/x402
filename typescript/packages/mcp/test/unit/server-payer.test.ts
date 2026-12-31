/**
 * Unit tests for the payer that createPaymentWrapper passes to hooks and tool handlers
 */
import { describe, it, expect, vi } from "vitest";
import { x402ResourceServer, type FacilitatorClient } from "@x402/core/server";
import type {
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkServer,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { createPaymentWrapper, type PaymentWrapperConfig } from "../../src/server";
import { MCP_PAYMENT_META_KEY } from "../../src/types";

const network = "eip155:84532";

const requirements: PaymentRequirements = {
  scheme: "exact",
  network,
  amount: "1000",
  asset: "0xtoken",
  payTo: "0xrecipient",
  maxTimeoutSeconds: 60,
  extra: {},
};

const toolResult = { content: [{ type: "text" as const, text: "success" }] };

/**
 * Creates the MCP request context of a tool call paid by the given address
 *
 * @param from - Address that signed the payment
 * @returns Request context carrying the payment
 */
function paidBy(from: string): { _meta: Record<string, PaymentPayload> } {
  return {
    _meta: {
      [MCP_PAYMENT_META_KEY]: {
        x402Version: 2,
        accepted: requirements,
        payload: { authorization: { from } },
      },
    },
  };
}

/**
 * Creates a resource server backed by a facilitator with the given responses
 *
 * @param flow - Payment flow of the scheme
 * @param verify - Facilitator verify response for a payment
 * @param settle - Facilitator settle response fields for a payment
 * @returns Initialized resource server
 */
async function createServer(
  flow: "authorization" | "upfront",
  verify: (payload: PaymentPayload) => VerifyResponse,
  settle: (payload: PaymentPayload) => Partial<SettleResponse> = () => ({}),
): Promise<x402ResourceServer> {
  const facilitator: FacilitatorClient = {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network }],
      extensions: [],
      signers: {},
    }),
    verify: async payload => verify(payload),
    settle: async payload => ({ success: true, transaction: "0xtx", network, ...settle(payload) }),
  };
  const scheme: SchemeNetworkServer = {
    scheme: "exact",
    defaultAssetTransferMethod: "default",
    paymentFlows: { default: { supported: [flow], default: flow } },
    parsePrice: async () => ({ amount: "1000", asset: "0xtoken" }),
    enhancePaymentRequirements: async accepted => accepted,
  };
  const server = new x402ResourceServer(facilitator).register(network, scheme);
  await server.initialize();
  return server;
}

const signer = (payload: PaymentPayload) =>
  (payload.payload.authorization as { from: string }).from;

describe("createPaymentWrapper payer", () => {
  it.each([
    {
      name: "verify response",
      flow: "authorization" as const,
      verify: (payload: PaymentPayload) => ({ isValid: true, payer: signer(payload) }),
      settle: undefined,
      expected: "0xalice",
    },
    {
      name: "before-handler settlement of a flow without verify",
      flow: "upfront" as const,
      verify: () => ({ isValid: true }),
      settle: (payload: PaymentPayload) => ({ payer: signer(payload) }),
      expected: "0xalice",
    },
    {
      name: "facilitator that reports none",
      flow: "authorization" as const,
      verify: () => ({ isValid: true }),
      settle: undefined,
      expected: undefined,
    },
  ])("reaches every hook and the handler: $name", async ({ flow, verify, settle, expected }) => {
    const seen: Record<string, string | undefined> = {};
    const paid = createPaymentWrapper(await createServer(flow, verify, settle), {
      accepts: [requirements],
      hooks: {
        onBeforeExecution: ({ payer }) => {
          seen.before = payer;
        },
        onAfterExecution: ({ payer }) => {
          seen.after = payer;
        },
        onAfterSettlement: ({ payer }) => {
          seen.settlement = payer;
        },
      },
    });

    await paid((_args, { payer }) => {
      seen.handler = payer;
      return toolResult;
    })({}, paidBy("0xalice"));

    expect(seen).toEqual({
      before: expected,
      handler: expected,
      after: expected,
      settlement: expected,
    });
  });

  it.each([
    { name: "falls back to the settlement", verified: undefined, expected: "0xbob" },
    { name: "keeps the verified payer", verified: "0xalice", expected: "0xalice" },
  ])("after the handler, onAfterSettlement $name", async ({ verified, expected }) => {
    const server = await createServer(
      "authorization",
      () => ({ isValid: true, payer: verified }),
      () => ({ payer: "0xbob" }),
    );
    const onAfterExecution = vi.fn();
    const onAfterSettlement = vi.fn();
    const paid = createPaymentWrapper(server, {
      accepts: [requirements],
      hooks: { onAfterExecution, onAfterSettlement },
    });

    await paid(() => toolResult)({}, paidBy("0xalice"));

    expect(onAfterExecution.mock.calls[0][0].payer).toBe(verified);
    expect(onAfterSettlement.mock.calls[0][0].payer).toBe(expected);
  });

  it("reaches onAfterSettlement when the handler is skipped", async () => {
    const server = await createServer("authorization", payload => ({
      isValid: true,
      payer: signer(payload),
    }));
    server.onAfterVerify(async () => ({ skipHandler: true, response: { body: "refunded" } }));
    const onAfterSettlement = vi.fn();
    const handler = vi.fn();
    const paid = createPaymentWrapper(server, {
      accepts: [requirements],
      hooks: { onAfterSettlement },
    });

    await paid(handler)({}, paidBy("0xalice"));

    expect(handler).not.toHaveBeenCalled();
    expect(onAfterSettlement).toHaveBeenCalledWith(expect.objectContaining({ payer: "0xalice" }));
  });

  it("lets a hook limit calls per payer", async () => {
    const calls = new Map<string | undefined, number>();
    const hooks: PaymentWrapperConfig["hooks"] = {
      onBeforeExecution: ({ payer }) => {
        calls.set(payer, (calls.get(payer) ?? 0) + 1);
        return calls.get(payer)! <= 1;
      },
    };
    const server = await createServer("authorization", payload => ({
      isValid: true,
      payer: signer(payload),
    }));
    const tool = createPaymentWrapper(server, { accepts: [requirements], hooks })(() => toolResult);

    expect((await tool({}, paidBy("0xalice"))).isError).toBeUndefined();
    expect((await tool({}, paidBy("0xbob"))).isError).toBeUndefined();
    expect((await tool({}, paidBy("0xalice"))).isError).toBe(true);
  });
});
