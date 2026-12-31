import { describe, expect, it, vi } from "vitest";
import { x402Client } from "../../../src/client/x402Client";
import {
  PAYMENT_STREAM_HEADER,
  PAYMENT_STREAM_VERSION,
  PaymentStreamAbortError,
  SSE_EVENT_PAYMENT_REQUIRED,
  SSE_EVENT_PAYMENT_RESPONSE,
  SSE_EVENT_STREAM_END,
  SSE_KEEPALIVE_FRAME,
  createSSEStreamHeaders,
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  formatSSEEvent,
  isStreamingPaymentRequired,
  parseSSEStream,
  x402HTTPClient,
} from "../../../src/http";
import type {
  HTTPAdapter,
  HTTPProcessResult,
  PaymentStreamLimits,
  SSEEvent,
} from "../../../src/http";
import { x402HTTPResourceServer } from "../../../src/http/x402HTTPResourceServer";
import {
  InMemoryStreamRegistry,
  PaymentStreamController,
  STREAMING_NOT_SUPPORTED_ERROR,
  x402ResourceServer,
} from "../../../src/server";
import type { StreamEndEvent, StreamFrame, StreamFrameSink } from "../../../src/server";
import type { Network, PaymentRequired } from "../../../src/types";
import type { PaymentFlowName } from "../../../src/types/mechanisms";
import type { PaymentPayload, PaymentRequirements } from "../../../src/types/payments";
import {
  MockFacilitatorClient,
  MockSchemeNetworkClient,
  MockSchemeNetworkServer,
  buildPaymentPayload,
  buildPaymentRequirements,
  buildSettleResponse,
  buildSupportedResponse,
  buildVerifyResponse,
} from "../../mocks";

const network = "eip155:8453" as Network;
const PAYER = "0x857b06519E91e3A54538791bDbb0E22373e36b66";
const STREAM_ID = "ms_9f3c7e2a81b44d0e9c6f1a2b3c4d5e6f";
const encoder = new TextEncoder();

/**
 * Byte stream yielding each string as one chunk.
 *
 * @param chunks - Text chunks
 * @yields Encoded chunks
 */
async function* bytes(...chunks: Array<string | Uint8Array>): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    yield typeof chunk === "string" ? encoder.encode(chunk) : chunk;
  }
}

/**
 * Collects every item of an async iterable.
 *
 * @param iterable - Iterable
 * @returns Items
 */
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

const control = (event: string, payload: unknown): string =>
  formatSSEEvent(event, JSON.stringify(payload), { allowControlEvent: true });

describe("SSE framing", () => {
  it("formats multi-line data without an id field", () => {
    expect(formatSSEEvent("delta", "a\nb\r\nc")).toBe(
      "event: delta\ndata: a\ndata: b\ndata: c\n\n",
    );
    expect(control(SSE_EVENT_STREAM_END, { ok: true })).not.toContain("id:");
  });

  it("rejects reserved and invalid event names", () => {
    expect(() => formatSSEEvent("x402-payment-required", "{}")).toThrow(TypeError);
    expect(() => formatSSEEvent("", "x")).toThrow(TypeError);
    expect(() => formatSSEEvent("a\nb", "x")).toThrow(TypeError);
  });

  it("builds SSE headers with PAYMENT-RESPONSE only for a settled open", () => {
    const headers = createSSEStreamHeaders();
    expect(headers).toEqual({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    const settled = createSSEStreamHeaders({
      phase: "before-handler",
      flow: "upfront",
      result: buildSettleResponse({ extensionResponses: { internal: 1 } }),
      requirements: buildPaymentRequirements(),
    });
    const receipt = decodePaymentResponseHeader(settled["PAYMENT-RESPONSE"]);
    expect(receipt.success).toBe(true);
    expect(receipt).not.toHaveProperty("extensionResponses");
  });

  it("detects metered streaming from extra.stream, never mimeType", () => {
    const sseOnly: PaymentRequired = {
      x402Version: 2,
      resource: { url: "u", description: "", mimeType: "text/event-stream" },
      accepts: [buildPaymentRequirements()],
    };
    expect(isStreamingPaymentRequired(sseOnly)).toBe(false);
    expect(
      isStreamingPaymentRequired({
        ...sseOnly,
        resource: { ...sseOnly.resource, mimeType: "" },
        accepts: [buildPaymentRequirements({ extra: { stream: { chunk: 1 } } })],
      }),
    ).toBe(true);
  });
});

describe("parseSSEStream", () => {
  it("parses LF, CR, and CRLF line endings split across chunks", async () => {
    const frames = await collect(
      parseSSEStream(
        bytes("\uFEFFevent: a\r", "\ndata: 1\r\n", "\r\n", "data: 2\r", "\r", "data:3\n\n"),
      ),
    );
    expect(frames).toEqual([
      { kind: "application", event: { event: "a", data: "1" } },
      { kind: "application", event: { event: "message", data: "2" } },
      { kind: "application", event: { event: "message", data: "3" } },
    ]);
  });

  it("joins multi-line data, skips comments, keeps ids, and discards an incomplete event", async () => {
    const frames = await collect(
      parseSSEStream(
        bytes(
          ": comment\n",
          SSE_KEEPALIVE_FRAME,
          "id: 7\nretry: 10\nunknown\ndata\ndata: x\ndata:  y\n\n",
          "id: bad\0\n\n",
          "data: z\n\n",
          "event: lost\ndata: never",
        ),
      ),
    );
    expect(frames).toEqual([
      { kind: "application", event: { event: "message", data: "\nx\n y", id: "7" } },
      { kind: "application", event: { event: "message", data: "z", id: "7" } },
    ]);
  });

  it("decodes multi-byte characters split across chunks", async () => {
    const encoded = encoder.encode("data: é\n\n");
    const frames = await collect(parseSSEStream(bytes(encoded.slice(0, 7), encoded.slice(7))));
    expect(frames).toEqual([{ kind: "application", event: { event: "message", data: "é" } }]);
  });

  it("classifies control messages and unknown x402 events", async () => {
    const summary: StreamEndEvent = {
      chunksPurchased: 1,
      unitsDelivered: 3,
      totalCharged: "30",
      reason: "complete",
    };
    const receipt = { chunk: 1, unitsCharged: 3, settlementResponse: buildSettleResponse() };
    const offer = { x402Version: 2, resource: { url: "u" }, accepts: [buildPaymentRequirements()] };
    const frames = await collect(
      parseSSEStream(
        bytes(
          control(SSE_EVENT_PAYMENT_REQUIRED, offer),
          control(SSE_EVENT_PAYMENT_RESPONSE, receipt),
          control("x402-future", { anything: true }),
          control(SSE_EVENT_STREAM_END, summary),
        ),
      ),
    );
    expect(frames.map(frame => frame.kind)).toEqual([
      "payment_required",
      "payment_response",
      "unknown_control",
      "stream_end",
    ]);
    expect(frames[3]).toEqual({ kind: "stream_end", summary });
  });

  it.each([
    [SSE_EVENT_PAYMENT_REQUIRED, "not json"],
    [SSE_EVENT_PAYMENT_REQUIRED, JSON.stringify({ x402Version: 2, accepts: [1] })],
    [SSE_EVENT_PAYMENT_RESPONSE, JSON.stringify({ chunk: -1, unitsCharged: 0 })],
    [SSE_EVENT_STREAM_END, JSON.stringify({ chunksPurchased: 1 })],
  ])("rejects a malformed %s payload", async (event, data) => {
    const frames = parseSSEStream(bytes(formatSSEEvent(event, data, { allowControlEvent: true })));
    await expect(collect(frames)).rejects.toMatchObject({ reason: "malformed_control" });
  });
});

type ClientHarness = {
  httpClient: x402HTTPClient;
  schemeClient: MockSchemeNetworkClient;
  hookCalls: Array<{
    paymentPayload: PaymentPayload;
    requirements: PaymentRequirements;
    success?: boolean;
    paymentRequired?: PaymentRequired;
  }>;
  initialPayload: PaymentPayload;
  initialRequirements?: PaymentRequirements;
  requirements: PaymentRequirements;
};

/**
 * Creates an HTTP client with one registered scheme and a recording payment-response hook.
 *
 * @returns Client harness
 */
function createClientHarness(): ClientHarness {
  const schemeClient = new MockSchemeNetworkClient("exact");
  const client = new x402Client().register(network, schemeClient);
  const hookCalls: ClientHarness["hookCalls"] = [];
  client.onPaymentResponse(async context => {
    hookCalls.push({
      paymentPayload: context.paymentPayload,
      requirements: context.requirements,
      success: context.settleResponse?.success,
      paymentRequired: context.paymentRequired,
    });
  });
  const requirements = buildPaymentRequirements({
    scheme: "exact",
    network,
    amount: "1000",
    asset: "0xUSDC",
    payTo: "0xPayTo",
    extra: { stream: { chunk: 1, unitsPerChunk: 100 } },
  });
  return {
    httpClient: new x402HTTPClient(client),
    schemeClient,
    hookCalls,
    initialPayload: buildPaymentPayload({ accepted: requirements }),
    requirements,
  };
}

/**
 * Builds a refill offer pinned to the harness terms.
 *
 * @param harness - Client harness
 * @param chunk - Chunk offered
 * @param overrides - Requirement field changes
 * @returns SSE frame
 */
function offerFrame(
  harness: ClientHarness,
  chunk: number,
  overrides: Partial<PaymentRequirements> = {},
): string {
  const extra = { ...harness.requirements.extra };
  delete extra.stream;
  const offer: PaymentRequired = {
    x402Version: 2,
    resource: { url: "https://api.example.com/chat", description: "", mimeType: "" },
    accepts: [
      {
        ...harness.requirements,
        extra: { ...extra, stream: { id: STREAM_ID, chunk } },
        ...overrides,
      },
    ],
  };
  return control(SSE_EVENT_PAYMENT_REQUIRED, offer);
}

const receiptFrame = (chunk: number, success = true): string =>
  control(SSE_EVENT_PAYMENT_RESPONSE, {
    chunk,
    unitsCharged: 100,
    settlementResponse: buildSettleResponse({ success }),
  });

const endFrame = (summary: Partial<StreamEndEvent> = {}): string =>
  control(SSE_EVENT_STREAM_END, {
    chunksPurchased: 2,
    unitsDelivered: 101,
    totalCharged: "2000",
    reason: "complete",
    ...summary,
  });

/**
 * Runs x402HTTPClient.consumePaymentStream over scripted frames.
 *
 * @param harness - Client harness
 * @param frames - SSE frames
 * @param options - Spend limits
 * @param sendRefill - Refill sender
 * @returns Yielded events, sent refills, and summary
 */
async function consume(
  harness: ClientHarness,
  frames: string[],
  options?: PaymentStreamLimits,
  sendRefill: (payload: PaymentPayload) => Promise<unknown> = async () => undefined,
) {
  const refills: PaymentPayload[] = [];
  let summary: StreamEndEvent | undefined;
  const events: SSEEvent[] = [];
  const run = async () => {
    for await (const event of harness.httpClient.consumePaymentStream({
      byteStream: bytes(...frames),
      initialPayload: harness.initialPayload,
      initialRequirements: harness.initialRequirements,
      options,
      sendRefill: payload => {
        refills.push(payload);
        return sendRefill(payload);
      },
      onSummary: value => {
        summary = value;
      },
    })) {
      events.push(event);
    }
  };
  return { run, events, refills, getSummary: () => summary };
}

describe("x402HTTPClient.consumePaymentStream", () => {
  it("pays refills, routes receipts to payment hooks, and reports the summary", async () => {
    const harness = createClientHarness();
    const result = await consume(harness, [
      formatSSEEvent("message", "hello"),
      receiptFrame(1),
      offerFrame(harness, 2),
      control("x402-future", {}),
      formatSSEEvent("message", "world"),
      receiptFrame(2),
      receiptFrame(9),
      endFrame(),
      formatSSEEvent("message", "after end"),
    ]);

    await result.run();

    expect(result.events.map(event => event.data)).toEqual(["hello", "world"]);
    expect(result.refills).toHaveLength(1);
    expect(result.refills[0].accepted.extra.stream).toEqual({ id: STREAM_ID, chunk: 2 });
    expect(harness.hookCalls.map(call => call.paymentPayload)).toEqual([
      harness.initialPayload,
      result.refills[0],
    ]);
    expect(result.getSummary()).toMatchObject({ reason: "complete", totalCharged: "2000" });
  });

  it("passes each v2 receipt's settle response and accepted requirements to payment hooks", async () => {
    const harness = createClientHarness();
    const result = await consume(harness, [receiptFrame(1, false), endFrame()]);

    await result.run();

    expect(harness.hookCalls).toEqual([
      {
        paymentPayload: harness.initialPayload,
        requirements: harness.requirements,
        success: false,
      },
    ]);
  });

  it("does not fire payment hooks for receipts of a v1 payload", async () => {
    const harness = createClientHarness();
    harness.initialPayload = { ...harness.initialPayload, x402Version: 1 };
    const result = await consume(harness, [receiptFrame(1), endFrame()]);

    await result.run();

    expect(harness.hookCalls).toHaveLength(0);
    expect(result.getSummary()?.reason).toBe("complete");
  });

  it("ignores refill transport errors and ends without a summary when the stream is cut", async () => {
    const harness = createClientHarness();
    const result = await consume(harness, [offerFrame(harness, 2)], undefined, async () => {
      throw new Error("network down");
    });

    await result.run();

    expect(result.refills).toHaveLength(1);
    expect(result.getSummary()).toBeUndefined();
  });

  it("leaves re-offers and termination to stream frames after a non-204 or failed refill", async () => {
    const harness = createClientHarness();
    const responses = [
      async () => ({ status: 402 }),
      async () => {
        throw new Error("reset");
      },
    ];
    const result = await consume(
      harness,
      [
        offerFrame(harness, 2),
        formatSSEEvent("message", "still open"),
        offerFrame(harness, 2),
        endFrame({
          chunksPurchased: 1,
          unitsDelivered: 100,
          totalCharged: "1000",
          reason: "payment_failed",
        }),
      ],
      undefined,
      () => responses.shift()!(),
    );

    await result.run();

    expect(result.refills.map(payload => payload.accepted.extra.stream)).toEqual([
      { id: STREAM_ID, chunk: 2 },
      { id: STREAM_ID, chunk: 2 },
    ]);
    expect(result.events.map(event => event.data)).toEqual(["still open"]);
    expect(harness.hookCalls.filter(call => call.success !== undefined)).toHaveLength(0);
    expect(harness.hookCalls).toHaveLength(3);
    expect(harness.hookCalls[0]).toMatchObject({
      paymentPayload: result.refills[0],
      paymentRequired: { x402Version: 2 },
    });
    expect(result.getSummary()).toMatchObject({ reason: "payment_failed", chunksPurchased: 1 });
  });

  it("fires onPaymentResponse with a same-chunk re-offer before signing the retry", async () => {
    const harness = createClientHarness();
    const order: string[] = [];
    const baseCreate = harness.schemeClient.createPaymentPayload.bind(harness.schemeClient);
    let attempt = 0;
    harness.schemeClient.createPaymentPayload = async (version, requirements) => {
      attempt += 1;
      order.push(`sign:${attempt}`);
      return baseCreate(version, requirements);
    };
    harness.httpClient.client.onPaymentResponse(async context => {
      if (context.paymentRequired) {
        order.push("reoffer_hook");
      }
    });
    const result = await consume(harness, [
      receiptFrame(1),
      offerFrame(harness, 2),
      offerFrame(harness, 2),
      receiptFrame(2),
      endFrame(),
    ]);

    await result.run();

    expect(order).toEqual(["sign:1", "reoffer_hook", "sign:2"]);
    expect(
      harness.hookCalls.map(call => ({
        chunk: (call.requirements.extra.stream as { chunk: number }).chunk,
        hasSettle: call.success !== undefined,
        hasOffer: call.paymentRequired !== undefined,
      })),
    ).toEqual([
      { chunk: 1, hasSettle: true, hasOffer: false },
      { chunk: 2, hasSettle: false, hasOffer: true },
      { chunk: 2, hasSettle: true, hasOffer: false },
    ]);
  });

  it("reports unreceipted payments as unresolved when the stream disconnects before payment-response", async () => {
    const harness = createClientHarness();
    const result = await consume(harness, [receiptFrame(1), offerFrame(harness, 2)]);

    await result.run();

    expect(harness.hookCalls).toHaveLength(2);
    expect(harness.hookCalls[0]).toMatchObject({
      paymentPayload: harness.initialPayload,
      success: true,
    });
    expect(harness.hookCalls[1]).toMatchObject({
      paymentPayload: result.refills[0],
      success: undefined,
      paymentRequired: undefined,
    });
  });

  it("reports unreceipted payments without masking a stream error", async () => {
    const harness = createClientHarness();
    const encoder = new TextEncoder();
    const streamError = new Error("connection reset");
    async function* failingBytes(): AsyncGenerator<Uint8Array> {
      yield encoder.encode(receiptFrame(1));
      yield encoder.encode(offerFrame(harness, 2));
      throw streamError;
    }
    harness.httpClient.client.onPaymentResponse(async context => {
      if (!context.settleResponse && !context.paymentRequired) {
        throw new Error("hook failed");
      }
    });

    const consumeFailing = async () => {
      for await (const event of harness.httpClient.consumePaymentStream({
        byteStream: failingBytes(),
        initialPayload: harness.initialPayload,
        sendRefill: async () => ({ status: 204 }),
      })) {
        expect(event).toBeDefined();
      }
    };

    await expect(consumeFailing()).rejects.toThrow("connection reset");
    expect(harness.hookCalls).toHaveLength(2);
    expect(harness.hookCalls[1]).toMatchObject({
      success: undefined,
      paymentRequired: undefined,
    });
  });

  it("delivers both lock and final receipts for escrow chunks", async () => {
    const harness = createClientHarness();
    harness.requirements = {
      ...harness.requirements,
      extra: { ...harness.requirements.extra, paymentFlow: "escrow" },
    };
    harness.initialPayload = buildPaymentPayload({ accepted: harness.requirements });

    const result = await consume(harness, [
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 1,
        unitsCharged: 0,
        settlementResponse: buildSettleResponse({ network, success: true }),
      }),
      formatSSEEvent("message", "chunk1"),
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 1,
        unitsCharged: 100,
        settlementResponse: buildSettleResponse({ network, success: true }),
      }),
      offerFrame(harness, 2),
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 2,
        unitsCharged: 0,
        settlementResponse: buildSettleResponse({ network, success: true }),
      }),
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 2,
        unitsCharged: 1,
        settlementResponse: buildSettleResponse({ network, success: false }),
      }),
      endFrame({
        chunksPurchased: 1,
        unitsDelivered: 100,
        totalCharged: "1000",
        reason: "payment_failed",
      }),
    ]);

    await result.run();

    expect(harness.hookCalls).toHaveLength(4);
    expect(harness.hookCalls.map(call => [call.paymentPayload, call.success])).toEqual([
      [harness.initialPayload, true],
      [harness.initialPayload, true],
      [result.refills[0], true],
      [result.refills[0], false],
    ]);
  });

  it("reports an escrow chunk as unresolved if the stream disconnects after the lock receipt", async () => {
    const harness = createClientHarness();
    harness.requirements = {
      ...harness.requirements,
      extra: { ...harness.requirements.extra, paymentFlow: "escrow" },
    };
    harness.initialPayload = buildPaymentPayload({ accepted: harness.requirements });

    const result = await consume(harness, [
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 1,
        unitsCharged: 0,
        settlementResponse: buildSettleResponse({ network, success: true }),
      }),
      formatSSEEvent("message", "partial"),
    ]);

    await result.run();

    expect(harness.hookCalls).toHaveLength(2);
    expect(harness.hookCalls[0]).toMatchObject({
      paymentPayload: harness.initialPayload,
      success: true,
    });
    expect(harness.hookCalls[1]).toMatchObject({
      paymentPayload: harness.initialPayload,
      success: undefined,
      paymentRequired: undefined,
    });
  });

  it("does not report a locked escrow chunk as unresolved on clean complete stream-end", async () => {
    const harness = createClientHarness();
    harness.requirements = {
      ...harness.requirements,
      extra: { ...harness.requirements.extra, paymentFlow: "escrow" },
    };
    harness.initialPayload = buildPaymentPayload({ accepted: harness.requirements });

    const result = await consume(harness, [
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 1,
        unitsCharged: 0,
        settlementResponse: buildSettleResponse({ network, success: true }),
      }),
      endFrame({ chunksPurchased: 0, unitsDelivered: 0, totalCharged: "0", reason: "complete" }),
    ]);

    await result.run();

    expect(harness.hookCalls).toHaveLength(1);
    expect(harness.hookCalls[0]).toMatchObject({
      paymentPayload: harness.initialPayload,
      success: true,
    });
  });

  it("pins refill terms to initialRequirements over the payload's accepted option", async () => {
    const harness = createClientHarness();
    harness.initialPayload = buildPaymentPayload({
      accepted: { ...harness.requirements, amount: "1" },
    });
    harness.initialRequirements = harness.requirements;
    const result = await consume(harness, [offerFrame(harness, 2), endFrame()]);

    await result.run();

    expect(result.refills).toHaveLength(1);
    expect(result.getSummary()?.reason).toBe("complete");
  });

  it("allows one re-offer per chunk and aborts on a third offer", async () => {
    const harness = createClientHarness();
    const result = await consume(harness, [
      offerFrame(harness, 2),
      offerFrame(harness, 2),
      offerFrame(harness, 2),
    ]);

    await expect(result.run()).rejects.toMatchObject({ reason: "too_many_attempts" });
    expect(result.refills).toHaveLength(2);
  });

  it.each([
    ["scheme", { scheme: "other" }],
    ["network", { network: "eip155:1" as Network }],
    ["amount", { amount: "999" }],
    ["payTo", { payTo: "0xEvil" }],
    ["asset", { asset: "0xOther" }],
    ["paymentFlow", { extra: { paymentFlow: "upfront", stream: { id: STREAM_ID, chunk: 2 } } }],
    [
      "assetTransferMethod",
      { extra: { assetTransferMethod: "permit2", stream: { id: STREAM_ID, chunk: 2 } } },
    ],
  ])("aborts when a refill offer changes %s", async (_, overrides) => {
    const harness = createClientHarness();
    const result = await consume(harness, [offerFrame(harness, 2, overrides)]);

    const error = await result.run().catch(caught => caught);
    expect(error).toBeInstanceOf(PaymentStreamAbortError);
    expect(error.reason).toBe("pinned_terms_changed");
    expect(result.refills).toHaveLength(0);
  });

  it.each([
    ["a skipped chunk", (h: ClientHarness) => [offerFrame(h, 3)]],
    [
      "an open offer",
      (h: ClientHarness) => [offerFrame(h, 2, { extra: { stream: { chunk: 1 } } })],
    ],
    [
      "a changed stream id",
      (h: ClientHarness) => [
        offerFrame(h, 2),
        offerFrame(h, 3, {
          extra: { stream: { id: "ms_000000000000000000000000000other", chunk: 3 } },
        }),
      ],
    ],
    [
      "a stream id shorter than 22 characters",
      (h: ClientHarness) => [offerFrame(h, 2, { extra: { stream: { id: "ms_short", chunk: 2 } } })],
    ],
    [
      "a stream id with invalid characters",
      (h: ClientHarness) => [
        offerFrame(h, 2, {
          extra: { stream: { id: "ms_invalid$char_1234567890", chunk: 2 } },
        }),
      ],
    ],
    [
      "an empty accepts list",
      () => [
        control(SSE_EVENT_PAYMENT_REQUIRED, {
          x402Version: 2,
          resource: { url: "u" },
          accepts: [],
        }),
      ],
    ],
  ])("aborts on %s", async (_, frames) => {
    const harness = createClientHarness();
    const result = await consume(harness, frames(harness));

    await expect(result.run()).rejects.toMatchObject({ reason: "invalid_offer" });
  });

  it("enforces maxChunks before signing", async () => {
    const harness = createClientHarness();
    const result = await consume(harness, [offerFrame(harness, 2)], { maxChunks: 1 });

    await expect(result.run()).rejects.toMatchObject({ reason: "max_chunks" });
    expect(harness.schemeClient.createPaymentPayloadCalls).toHaveLength(0);
  });

  it.each([
    ["1999", "max_total"],
    ["$0.001999", "max_total"],
    [0.001999, "max_total"],
    ["2000", undefined],
    ["0.002 MOCK", undefined],
  ] as Array<[string | number, string | undefined]>)(
    "enforces maxTotal %s",
    async (maxTotal, reason) => {
      const harness = createClientHarness();
      const result = await consume(harness, [offerFrame(harness, 2), endFrame()], { maxTotal });

      if (reason) {
        await expect(result.run()).rejects.toMatchObject({ reason });
      } else {
        await result.run();
        expect(result.refills).toHaveLength(1);
      }
    },
  );

  it("rejects a money maxTotal it cannot convert", async () => {
    const harness = createClientHarness();
    const mismatched = await consume(harness, [], { maxTotal: "0.002 USDT" });
    await expect(mismatched.run()).rejects.toThrow("cannot be converted");

    harness.schemeClient.clearFindDefaultAsset();
    const unknown = await consume(harness, [], { maxTotal: "$1" });
    await expect(unknown.run()).rejects.toThrow("cannot be converted");

    const unregistered = await consume(
      { ...harness, httpClient: new x402HTTPClient(new x402Client()) },
      [],
      { maxTotal: "$1" },
    );
    await expect(unregistered.run()).rejects.toThrow("cannot be converted");
  });

  it("skips signing a refill offer when stream-end is already buffered in the same chunk", async () => {
    const harness = createClientHarness();

    const combined =
      formatSSEEvent("delta", "hello") +
      control(SSE_EVENT_PAYMENT_RESPONSE, {
        chunk: 1,
        unitsCharged: 1,
        settlementResponse: buildSettleResponse({ success: true, network }),
      }) +
      offerFrame(harness, 2) +
      formatSSEEvent("delta", " world") +
      endFrame({ chunksPurchased: 1, unitsDelivered: 2, totalCharged: "1000" });

    const result = await consume(harness, [combined]);
    await result.run();

    expect(result.events.map(e => e.data)).toEqual(["hello", " world"]);
    expect(result.refills).toHaveLength(0);
    expect(harness.hookCalls).toHaveLength(1);
    expect(harness.hookCalls[0]).toMatchObject({ success: true });
    expect(result.getSummary()).toMatchObject({ chunksPurchased: 1, reason: "complete" });
  });
});

class MockHTTPAdapter implements HTTPAdapter {
  constructor(
    private readonly headers: Record<string, string> = {},
    private readonly method = "POST",
    private readonly path = "/chat",
    private readonly caseSensitive = false,
  ) {}

  getHeader(name: string): string | undefined {
    return this.caseSensitive ? this.headers[name] : this.headers[name.toLowerCase()];
  }

  getMethod(): string {
    return this.method;
  }

  getPath(): string {
    return this.path;
  }

  getUrl(): string {
    return `https://api.example.com${this.path}`;
  }

  getAcceptHeader(): string {
    return "text/event-stream";
  }

  getUserAgent(): string {
    return "Vitest";
  }
}

class RecordingSink implements StreamFrameSink {
  readonly frames: StreamFrame[] = [];

  writeEvent(event: string, data: string): void {
    this.frames.push({ event, data });
  }

  close(): void {}
}

/**
 * Creates an HTTP resource server with streaming and non-streaming routes.
 *
 * @param flow - Payment flow the registered scheme declares
 * @returns Server pieces
 */
async function createHttpServer(flow: PaymentFlowName = "authorization") {
  const facilitator = new MockFacilitatorClient(
    buildSupportedResponse({ kinds: [{ x402Version: 2, scheme: "exact", network }] }),
    buildVerifyResponse({ payer: PAYER }),
    buildSettleResponse({ network, payer: PAYER }),
  );
  const resourceServer = new x402ResourceServer(facilitator);
  const scheme = Object.assign(new MockSchemeNetworkServer("exact"), {
    paymentFlows: { default: { supported: [flow], default: flow } },
  });
  resourceServer.register(network, scheme);
  await resourceServer.initialize();
  const accepts = { scheme: "exact", payTo: "0xPayTo", price: "$1.00", network };
  const httpServer = new x402HTTPResourceServer(resourceServer, {
    "POST /chat": { accepts, stream: { unit: "token", unitsPerChunk: 2, maxChunks: 5 } },
    "GET /feed": { accepts, stream: { unitsPerChunk: 1 } },
    "GET /events": { accepts, mimeType: "text/event-stream" },
  });
  return { facilitator, resourceServer, httpServer };
}

/**
 * Runs processHTTPRequest for an adapter.
 *
 * @param httpServer - HTTP server
 * @param adapter - Request adapter
 * @returns Process result
 */
function process(httpServer: x402HTTPResourceServer, adapter: MockHTTPAdapter) {
  return httpServer.processHTTPRequest({
    adapter,
    path: adapter.getPath(),
    method: adapter.getMethod(),
  });
}

/**
 * Fetches the unpaid 402 for a route.
 *
 * @param httpServer - HTTP server
 * @param method - HTTP method
 * @param path - Path
 * @returns Decoded PaymentRequired
 */
async function unpaidOffer(
  httpServer: x402HTTPResourceServer,
  method = "POST",
  path = "/chat",
): Promise<PaymentRequired> {
  const result = await process(httpServer, new MockHTTPAdapter({}, method, path));
  if (result.type !== "payment-error") {
    throw new Error(`expected 402, got ${result.type}`);
  }
  return decodePaymentRequiredHeader(result.response.headers["PAYMENT-REQUIRED"]);
}

/**
 * Payment headers for paying an offer's first option.
 *
 * @param offer - Offer
 * @param extra - Extra headers
 * @returns Lowercase header map
 */
function paidHeaders(offer: PaymentRequired, extra: Record<string, string> = {}) {
  const payload = buildPaymentPayload({ accepted: offer.accepts[0], resource: offer.resource });
  return { "payment-signature": encodePaymentSignatureHeader(payload), ...extra };
}

describe("x402HTTPResourceServer metered streaming", () => {
  it("advertises extra.stream and defaults mimeType on streaming routes", async () => {
    const { httpServer } = await createHttpServer();

    const offer = await unpaidOffer(httpServer);

    expect(offer.resource.mimeType).toBe("text/event-stream");
    expect(offer.accepts[0].extra.stream).toEqual({
      chunk: 1,
      unit: "token",
      unitsPerChunk: 2,
      maxChunks: 5,
    });
    expect(isStreamingPaymentRequired(offer)).toBe(true);
  });

  it("rejects a legacy paid open with streaming_not_supported before verify or settle", async () => {
    const { httpServer, facilitator } = await createHttpServer();
    const offer = await unpaidOffer(httpServer);

    const result = await process(httpServer, new MockHTTPAdapter(paidHeaders(offer)));

    expect(result.type).toBe("payment-error");
    if (result.type === "payment-error") {
      expect(result.response.status).toBe(402);
      const required = decodePaymentRequiredHeader(result.response.headers["PAYMENT-REQUIRED"]);
      expect(required.error).toBe(STREAMING_NOT_SUPPORTED_ERROR);
    }
    expect(facilitator.verifyCalls).toHaveLength(0);
    expect(facilitator.settleCalls).toHaveLength(0);
  });

  it("opens a stream for an opted-in paid request", async () => {
    const { httpServer, facilitator } = await createHttpServer();
    const offer = await unpaidOffer(httpServer);

    const result = await process(
      httpServer,
      new MockHTTPAdapter(paidHeaders(offer, { "payment-stream": PAYMENT_STREAM_VERSION })),
    );

    expect(result.type).toBe("payment-verified");
    const stream = (result as Extract<HTTPProcessResult, { type: "payment-verified" }>).stream;
    expect(stream).toMatchObject({
      streamConfig: { unitsPerChunk: 2 },
      paymentFlow: "authorization",
      supportsSettlementOverrides: false,
      payer: PAYER,
      initialRequirements: offer.accepts[0],
    });
    expect(stream?.baseRequirements.extra.stream).toEqual(offer.accepts[0].extra.stream);
    expect(facilitator.verifyCalls).toHaveLength(1);
  });

  it("accepts the opt-in header from case-sensitive adapters", async () => {
    const { httpServer } = await createHttpServer();
    const offer = await unpaidOffer(httpServer);
    const headers = {
      "PAYMENT-SIGNATURE": paidHeaders(offer)["payment-signature"],
      [PAYMENT_STREAM_HEADER]: ` ${PAYMENT_STREAM_VERSION} `,
    };

    const result = await process(httpServer, new MockHTTPAdapter(headers, "POST", "/chat", true));

    expect(result.type).toBe("payment-verified");
  });

  it("leaves single-payment text/event-stream routes unchanged", async () => {
    const { httpServer } = await createHttpServer();
    const offer = await unpaidOffer(httpServer, "GET", "/events");

    expect(offer.resource.mimeType).toBe("text/event-stream");
    expect(offer.accepts[0].extra.stream).toBeUndefined();
    const result = await process(
      httpServer,
      new MockHTTPAdapter(paidHeaders(offer), "GET", "/events"),
    );
    expect(result.type).toBe("payment-verified");
    expect(result).not.toHaveProperty("stream");
  });

  it("rejects invalid stream config at route compilation", async () => {
    const { resourceServer } = await createHttpServer();
    expect(
      () =>
        new x402HTTPResourceServer(resourceServer, {
          "POST /bad": {
            accepts: { scheme: "exact", payTo: "0x", price: "$1", network },
            stream: { unitsPerChunk: 0 },
          },
        }),
    ).toThrow('Route "POST /bad" stream');
  });

  it("maps refill outcomes to 204, 402, 409, and 410", async () => {
    const { httpServer } = await createHttpServer();
    const registry = new InMemoryStreamRegistry();
    const offer = await unpaidOffer(httpServer);
    const opened = await process(
      httpServer,
      new MockHTTPAdapter(paidHeaders(offer, { "payment-stream": PAYMENT_STREAM_VERSION })),
    );
    const context = (opened as Extract<HTTPProcessResult, { type: "payment-verified" }>).stream!;
    const sink = new RecordingSink();
    const stream = await PaymentStreamController.open(context, sink, registry);
    const sending = (async () => {
      for (let index = 0; index < 3; index++) {
        await stream.send(`t${index}`, { units: 1 });
      }
    })();
    await vi.waitFor(
      () => expect(sink.frames.some(f => f.event === SSE_EVENT_PAYMENT_REQUIRED)).toBe(true),
      {
        interval: 1,
      },
    );
    const refillOffer: PaymentRequired = JSON.parse(
      sink.frames.find(f => f.event === SSE_EVENT_PAYMENT_REQUIRED)!.data,
    );
    const refill = (headers: Record<string, string>, path = "/chat", method = "POST") => {
      const adapter = new MockHTTPAdapter(headers, method, path);
      return httpServer.tryHandleStreamRefill({ adapter, path, method: "" }, registry);
    };

    const tampered = paidHeaders({
      ...refillOffer,
      accepts: [{ ...refillOffer.accepts[0], amount: "1" }],
    });
    expect(await refill(tampered)).toEqual({
      status: 402,
      headers: { "Cache-Control": "no-store" },
    });
    expect((await refill(paidHeaders(refillOffer)))?.status).toBe(204);
    expect((await refill(paidHeaders(refillOffer)))?.status).toBe(409);
    const unknown = paidHeaders({
      ...refillOffer,
      accepts: [
        {
          ...refillOffer.accepts[0],
          extra: { stream: { id: "ms_0000000000000000000000000000gone", chunk: 2 } },
        },
      ],
    });
    expect((await refill(unknown))?.status).toBe(410);

    expect(await refill(paidHeaders(refillOffer), "/chat", "GET")).toBeNull();
    expect(await refill(paidHeaders(refillOffer), "/events")).toBeNull();
    expect(await refill(paidHeaders(offer))).toBeNull();
    expect(await refill({})).toBeNull();

    await sending;
    await stream.end();
  });

  it("answers a POST refill to a GET upfront route with 402 when its settlement is unresolved", async () => {
    const { httpServer, facilitator } = await createHttpServer("upfront");
    const registry = new InMemoryStreamRegistry();
    const offer = await unpaidOffer(httpServer, "GET", "/feed");
    facilitator.setVerifyResponse(buildVerifyResponse({ payer: "0xVerifyOnly" }));
    const opened = await process(
      httpServer,
      new MockHTTPAdapter(
        paidHeaders(offer, { "payment-stream": PAYMENT_STREAM_VERSION }),
        "GET",
        "/feed",
      ),
    );
    const context = (opened as Extract<HTTPProcessResult, { type: "payment-verified" }>).stream!;
    expect(context).toMatchObject({
      paymentFlow: "upfront",
      payer: PAYER,
      beforeHandlerSettlement: { phase: "before-handler", result: { payer: PAYER } },
    });
    const sink = new RecordingSink();
    const stream = await PaymentStreamController.open(context, sink, registry);
    const sending = (async () => {
      await stream.send("a", { units: 1 });
      await stream.send("b", { units: 1 });
    })();
    await vi.waitFor(
      () => expect(sink.frames.some(f => f.event === SSE_EVENT_PAYMENT_REQUIRED)).toBe(true),
      { interval: 1 },
    );
    const refillOffer: PaymentRequired = JSON.parse(
      sink.frames.find(f => f.event === SSE_EVENT_PAYMENT_REQUIRED)!.data,
    );
    facilitator.setSettleResponse(
      buildSettleResponse({
        success: false,
        errorReason: "settlement_pending",
        transaction: "0xpending",
        network,
      }),
    );

    const result = await httpServer.tryHandleStreamRefill(
      {
        adapter: new MockHTTPAdapter(paidHeaders(refillOffer), "POST", "/feed"),
        path: "/feed",
      },
      registry,
    );
    await sending;

    expect(result).toEqual({ status: 402, headers: { "Cache-Control": "no-store" } });
    const end = sink.frames.find(f => f.event === SSE_EVENT_STREAM_END);
    expect(JSON.parse(end!.data)).toMatchObject({ reason: "payment_unresolved" });
  });

  it("matches refills on the decoded path view", async () => {
    const { httpServer } = await createHttpServer();
    const accepted = buildPaymentRequirements({
      extra: { stream: { id: "ms_0000000000000000000000000000000x", chunk: 2 } },
    });
    const headers = {
      "payment-signature": encodePaymentSignatureHeader(buildPaymentPayload({ accepted })),
    };
    const adapter = new MockHTTPAdapter(headers, "POST", "/raw-view");

    const result = await httpServer.tryHandleStreamRefill(
      { adapter, path: "/raw-view", method: "POST", decodedPath: "/chat" },
      new InMemoryStreamRegistry(),
    );

    expect(result?.status).toBe(410);
  });
});
