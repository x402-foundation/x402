import { describe, it, expect } from "vitest";
import { x402Client, PaymentCreationAbortedError } from "../../../src/client/x402Client";
import { MockSchemeNetworkClient } from "../../mocks";
import { buildPaymentRequired, buildPaymentRequirements } from "../../mocks";
import { Network, PaymentRequirementUnsupportedError } from "../../../src/types";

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
    new PaymentRequirementUnsupportedError("feePayer is required in paymentRequirements.extra"),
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
    const alsoFailing = new MockSchemeNetworkClient(
      "exact",
      new PaymentRequirementUnsupportedError("missing EIP-712 domain"),
    );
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

  describe("fails closed on anything but a typed preflight rejection", () => {
    /**
     * A client with the retry on, a first scheme that fails with `firstError` and a working second scheme.
     *
     * @param firstError - What the first scheme client throws (undefined: it succeeds)
     * @returns The client, both scheme clients and the PaymentRequired response
     */
    function enabled(firstError?: Error) {
      const first = new MockSchemeNetworkClient("exact", firstError);
      const second = new MockSchemeNetworkClient("exact");
      const paymentRequired = buildPaymentRequired({
        accepts: [
          buildPaymentRequirements({ scheme: "exact", network: SOLANA, amount: "100" }),
          buildPaymentRequirements({ scheme: "exact", network: BASE, amount: "100" }),
        ],
      });
      const client = new x402Client()
        .register(SOLANA, first)
        .register(BASE, second)
        .setRetryNextRequirementOnCreationFailure(true);
      return { client, first, second, paymentRequired };
    }

    it("does not try another requirement when a beforePaymentCreation hook throws", async () => {
      const { client, first, second, paymentRequired } = enabled();
      client.onBeforePaymentCreation(async () => {
        throw new Error("approval backend unavailable");
      });

      await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
        "approval backend unavailable",
      );
      expect(first.createPaymentPayloadCalls).toHaveLength(0);
      expect(second.createPaymentPayloadCalls).toHaveLength(0);
    });

    it("does not try another requirement when a hook throws a PaymentRequirementUnsupportedError", async () => {
      const { client, second, paymentRequired } = enabled();
      client.onBeforePaymentCreation(async () => {
        throw new PaymentRequirementUnsupportedError("thrown by a hook, not by the scheme");
      });

      await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
        "thrown by a hook, not by the scheme",
      );
      expect(second.createPaymentPayloadCalls).toHaveLength(0);
    });

    it("does not try another requirement when an afterPaymentCreation hook throws after the first payload exists", async () => {
      const { client, first, second, paymentRequired } = enabled();
      client.onAfterPaymentCreation(async () => {
        throw new Error("audit log write failed");
      });

      await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
        "audit log write failed",
      );
      expect(first.createPaymentPayloadCalls).toHaveLength(1);
      expect(second.createPaymentPayloadCalls).toHaveLength(0);
    });

    it("does not try another requirement when the scheme throws an untyped error (unknown outcome)", async () => {
      const { client, first, second, paymentRequired } = enabled(
        new Error("RPC timeout after the transaction was signed"),
      );

      await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
        "RPC timeout after the transaction was signed",
      );
      expect(first.createPaymentPayloadCalls).toHaveLength(1);
      expect(second.createPaymentPayloadCalls).toHaveLength(0);
    });

    it("does not try another requirement when a failure hook throws", async () => {
      const { client, second, paymentRequired } = enabled(
        new PaymentRequirementUnsupportedError("feePayer is required in paymentRequirements.extra"),
      );
      client.onPaymentCreationFailure(async () => {
        throw new Error("failure hook crashed");
      });

      await expect(client.createPaymentPayload(paymentRequired)).rejects.toThrow(
        "failure hook crashed",
      );
      expect(second.createPaymentPayloadCalls).toHaveLength(0);
    });
  });
});
