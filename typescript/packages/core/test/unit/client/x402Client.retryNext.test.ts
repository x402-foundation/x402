import { describe, it, expect } from "vitest";
import { x402Client, PaymentCreationAbortedError } from "../../../src/client/x402Client";
import { MockSchemeNetworkClient } from "../../mocks";
import { buildPaymentRequired, buildPaymentRequirements } from "../../mocks";
import { Network } from "../../../src/types";

const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" as Network;
const BASE = "eip155:8453" as Network;

/**
 * A 402 whose first accept cannot be built by its scheme client and whose second can.
 *
 * @returns Clients and the PaymentRequired response
 */
function setup() {
  const failing = new MockSchemeNetworkClient(
    "exact",
    new Error("feePayer is required in paymentRequirements.extra"),
  );
  const working = new MockSchemeNetworkClient("exact");
  const paymentRequired = buildPaymentRequired({
    accepts: [
      buildPaymentRequirements({ scheme: "exact", network: SOLANA, amount: "100" }),
      buildPaymentRequirements({ scheme: "exact", network: BASE, amount: "100" }),
    ],
  });
  return { failing, working, paymentRequired };
}

describe("x402Client retryNextRequirementOnCreationFailure", () => {
  it("is off by default: the first build error is thrown unchanged and no other requirement is tried", async () => {
    const { failing, working, paymentRequired } = setup();
    const client = new x402Client().register(SOLANA, failing).register(BASE, working);

    await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
      "feePayer is required in paymentRequirements.extra",
    );
    expect(failing.createPaymentPayloadCalls).toHaveLength(1);
    expect(working.createPaymentPayloadCalls).toHaveLength(0);
  });

  it("when enabled, builds the next eligible requirement after a build failure", async () => {
    const { failing, working, paymentRequired } = setup();
    const client = x402Client.fromConfig({
      schemes: [
        { network: SOLANA, client: failing },
        { network: BASE, client: working },
      ],
      retryNextRequirementOnCreationFailure: true,
    });

    const payload = await client.createPaymentPayload(paymentRequired);

    expect(payload.accepted.network).toBe(BASE);
    expect(failing.createPaymentPayloadCalls).toHaveLength(1);
    expect(working.createPaymentPayloadCalls).toHaveLength(1);
  });

  it("runs the failure hooks for each failed attempt, and a hook recovery still wins", async () => {
    const { failing, working, paymentRequired } = setup();
    const client = new x402Client()
      .register(SOLANA, failing)
      .register(BASE, working)
      .setRetryNextRequirementOnCreationFailure(true);
    const seen: string[] = [];
    client.onPaymentCreationFailure(async ctx => {
      seen.push(ctx.selectedRequirements.network);
    });

    await client.createPaymentPayload(paymentRequired);
    expect(seen).toEqual([SOLANA]);

    const recovered = { x402Version: 2, payload: { recovered: true } } as never;
    const client2 = new x402Client()
      .register(SOLANA, failing)
      .register(BASE, working)
      .setRetryNextRequirementOnCreationFailure(true)
      .onPaymentCreationFailure(async () => ({ recovered: true, payload: recovered }));
    working.createPaymentPayloadCalls = [];
    expect(await client2.createPaymentPayload(paymentRequired)).toBe(recovered);
    expect(working.createPaymentPayloadCalls).toHaveLength(0);
  });

  it("never retries after a beforePaymentCreation abort", async () => {
    const { failing, working, paymentRequired } = setup();
    const client = new x402Client()
      .register(SOLANA, failing)
      .register(BASE, working)
      .setRetryNextRequirementOnCreationFailure(true)
      .onBeforePaymentCreation(async () => ({ abort: true, reason: "user said no" }));

    await expect(client.createPaymentPayload(paymentRequired)).rejects.toBeInstanceOf(
      PaymentCreationAbortedError,
    );
    expect(failing.createPaymentPayloadCalls).toHaveLength(0);
    expect(working.createPaymentPayloadCalls).toHaveLength(0);
  });

  it("only tries requirements that passed policies, and lists every attempt when all fail", async () => {
    const { failing, paymentRequired } = setup();
    const alsoFailing = new MockSchemeNetworkClient("exact", new Error("missing EIP-712 domain"));
    const client = new x402Client()
      .register(SOLANA, failing)
      .register(BASE, alsoFailing)
      .setRetryNextRequirementOnCreationFailure(true);

    await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
      /every eligible requirement: exact\/solana:.*feePayer.*; exact\/eip155:8453: missing EIP-712 domain/,
    );

    const solanaOnly = new x402Client()
      .register(SOLANA, failing)
      .register(BASE, alsoFailing)
      .setRetryNextRequirementOnCreationFailure(true)
      .registerPolicy((_v, reqs) => reqs.filter(r => r.network === SOLANA));
    alsoFailing.createPaymentPayloadCalls = [];
    await expect(solanaOnly.createPaymentPayload(paymentRequired)).rejects.toThrow(
      /every eligible requirement/,
    );
    expect(alsoFailing.createPaymentPayloadCalls).toHaveLength(0);
  });
});
