import { describe, expect, it, vi } from "vitest";
import {
  AfterSettleAbortError,
  InMemoryStreamRegistry,
  PaymentStreamController,
  STREAM_CONTROL_EVENTS,
  createStreamId,
  createStreamOpenOfferExtra,
  handleStreamRefill,
  matchesStreamPinnedTerms,
  parseStreamRefillTarget,
  pinStreamTerms,
  validateStreamConfig,
  x402ResourceServer,
} from "../../../src/server";
import type {
  CompletedSettlement,
  StreamConfig,
  StreamEndEvent,
  StreamFrame,
  StreamFrameSink,
  StreamOpenContext,
  StreamPaymentResponseEvent,
  StreamPubSubAdapter,
  StreamRefillOutcome,
  StreamRegistry,
} from "../../../src/server";
import { SettleError } from "../../../src/types";
import type { Network, PaymentRequired, SettleResponse } from "../../../src/types";
import type { PaymentFlowName } from "../../../src/types/mechanisms";
import type { PaymentPayload, PaymentRequirements } from "../../../src/types/payments";
import {
  MockFacilitatorClient,
  MockSchemeNetworkServer,
  buildPaymentPayload,
  buildPaymentRequirements,
  buildSettleResponse,
  buildSupportedResponse,
  buildVerifyResponse,
} from "../../mocks";

const network = "eip155:8453" as Network;
const PAYER = "0x857b06519E91e3A54538791bDbb0E22373e36b66";
const CHUNK_PRICE = "1000";
const RESOURCE = {
  url: "https://api.example.com/chat",
  description: "chat",
  mimeType: "text/event-stream",
};

class RecordingSink implements StreamFrameSink {
  readonly frames: StreamFrame[] = [];
  keepalives = 0;
  closed = false;
  onFrame?: (frame: StreamFrame) => void;

  writeEvent(event: string, data: string): void {
    const frame = { event, data };
    this.frames.push(frame);
    this.onFrame?.(frame);
  }

  writeKeepalive(): void {
    this.keepalives += 1;
  }

  close(): void {
    this.closed = true;
  }

  appFrames(): StreamFrame[] {
    return this.frames.filter(frame => !frame.event.startsWith("x402-"));
  }

  offers(): PaymentRequired[] {
    return this.control<PaymentRequired>(STREAM_CONTROL_EVENTS.paymentRequired);
  }

  receipts(): StreamPaymentResponseEvent[] {
    return this.control<StreamPaymentResponseEvent>(STREAM_CONTROL_EVENTS.paymentResponse);
  }

  end(): StreamEndEvent | undefined {
    return this.control<StreamEndEvent>(STREAM_CONTROL_EVENTS.streamEnd)[0];
  }

  private control<T>(event: string): T[] {
    return this.frames.filter(frame => frame.event === event).map(frame => JSON.parse(frame.data));
  }
}

class DelayedSettleFacilitator extends MockFacilitatorClient {
  settleDelayMs = 0;

  override async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    await new Promise(resolve => setTimeout(resolve, this.settleDelayMs));
    return super.settle(payload, requirements);
  }
}

class RecordingPubSub implements StreamPubSubAdapter {
  readonly published: Array<{ channel: string; message: string }> = [];
  private readonly handlers = new Map<string, Set<(message: string) => void>>();

  subscribe(channel: string, handler: (message: string) => void): () => void {
    const handlers = this.handlers.get(channel) ?? new Set();
    handlers.add(handler);
    this.handlers.set(channel, handlers);
    return () => handlers.delete(handler);
  }

  async publish(channel: string, message: string): Promise<void> {
    this.published.push({ channel, message });
    await new Promise(resolve => setTimeout(resolve, 1));
    for (const handler of [...(this.handlers.get(channel) ?? [])]) {
      handler(message);
    }
  }
}

type Worker = {
  facilitator: DelayedSettleFacilitator;
  resourceServer: x402ResourceServer;
};

type Harness = Worker & {
  flow: PaymentFlowName;
  registry: StreamRegistry;
  requirements: PaymentRequirements;
};

type OpenOptions = {
  sink?: RecordingSink;
  beforeHandlerSettlement?: CompletedSettlement;
  payer?: string;
};

/**
 * Creates a resource server whose scheme resolves to `flow`.
 *
 * @param flow - Payment flow the scheme declares
 * @param overrides - Whether the scheme supports partial settlement
 * @returns Facilitator and resource server
 */
async function createWorker(flow: PaymentFlowName, overrides: boolean): Promise<Worker> {
  const facilitator = new DelayedSettleFacilitator(
    buildSupportedResponse({ kinds: [{ x402Version: 2, scheme: "exact", network }] }),
    buildVerifyResponse({ payer: PAYER }),
    buildSettleResponse({ network, payer: PAYER }),
  );
  const resourceServer = new x402ResourceServer(facilitator);
  const scheme = Object.assign(new MockSchemeNetworkServer("exact"), {
    paymentFlows: { default: { supported: [flow], default: flow } },
    supportsSettlementOverrides: overrides,
  });
  resourceServer.register(network, scheme);
  await resourceServer.initialize();
  return { facilitator, resourceServer };
}

/**
 * Creates a harness for one payment flow.
 *
 * @param flow - Payment flow
 * @param options - Harness options
 * @param options.overrides - Whether the scheme supports partial settlement
 * @param options.registry - Registry to use
 * @returns Harness
 */
async function createHarness(
  flow: PaymentFlowName,
  options: { overrides?: boolean; registry?: StreamRegistry } = {},
): Promise<Harness> {
  const worker = await createWorker(flow, options.overrides ?? true);
  const requirements = buildPaymentRequirements({
    scheme: "exact",
    network,
    amount: CHUNK_PRICE,
    asset: "0xUSDC",
    payTo: "0xPayTo",
    extra: flow === "authorization" ? {} : { paymentFlow: flow },
  });
  return {
    ...worker,
    flow,
    registry: options.registry ?? new InMemoryStreamRegistry(),
    requirements,
  };
}

/**
 * Opens a stream on a harness.
 *
 * @param harness - Harness
 * @param config - Stream configuration
 * @param options - Open options
 * @returns Controller and sink
 */
async function openStream(
  harness: Harness,
  config: StreamConfig,
  options: OpenOptions = {},
): Promise<{ stream: PaymentStreamController; sink: RecordingSink }> {
  const sink = options.sink ?? new RecordingSink();
  const { flow, requirements, resourceServer } = harness;
  const beforeHandlerSettlement =
    options.beforeHandlerSettlement ??
    (flow === "authorization"
      ? undefined
      : {
          phase: "before-handler" as const,
          flow,
          result: buildSettleResponse({ network, payer: PAYER }),
          requirements,
        });
  const context: StreamOpenContext = {
    streamConfig: config,
    resourceInfo: RESOURCE,
    paymentFlow: flow,
    supportsSettlementOverrides: resourceServer.supportsSettlementOverrides(requirements),
    payer: options.payer ?? PAYER,
    resourceServer,
    initialPaymentPayload: buildPaymentPayload({ accepted: requirements }),
    initialRequirements: requirements,
    baseRequirements: requirements,
    beforeHandlerSettlement,
  };
  const stream = await PaymentStreamController.open(context, sink, harness.registry);
  return { stream, sink };
}

/**
 * Builds a refill payload echoing an offer's first option.
 *
 * @param offer - Refill offer
 * @param overrides - Fields to change on the echoed requirements
 * @returns Refill payload
 */
function refillPayload(
  offer: PaymentRequired,
  overrides: Partial<PaymentRequirements> = {},
): PaymentPayload {
  return buildPaymentPayload({
    accepted: { ...offer.accepts[0], ...overrides },
    resource: offer.resource,
  });
}

/**
 * Pays every refill offer the sink receives, from the given worker.
 *
 * @param sink - Stream sink
 * @param harness - Harness whose registry holds the stream
 * @param worker - Worker handling the refill (defaults to the harness)
 * @returns Outcomes in arrival order
 */
function autoRefill(sink: RecordingSink, harness: Harness, worker: Worker = harness) {
  const outcomes: StreamRefillOutcome[] = [];
  sink.onFrame = frame => {
    if (frame.event !== STREAM_CONTROL_EVENTS.paymentRequired) {
      return;
    }
    const paymentPayload = refillPayload(JSON.parse(frame.data));
    setTimeout(() => {
      void handleStreamRefill({
        registry: harness.registry,
        resourceServer: worker.resourceServer,
        paymentPayload,
      }).then(outcome => outcomes.push(outcome));
    }, 0);
  };
  return outcomes;
}

/**
 * Sends `count` one-unit events.
 *
 * @param stream - Stream
 * @param count - Events to send
 * @param from - Index of the first event
 */
async function sendUnits(stream: PaymentStreamController, count: number, from = 0): Promise<void> {
  for (let index = from; index < from + count; index++) {
    await stream.send({ delta: index }, { units: 1 });
  }
}

/**
 * Waits until the sink holds a refill offer for `chunk`.
 *
 * @param sink - Stream sink
 * @param chunk - Chunk number
 * @param count - Offers expected for the chunk
 * @returns The latest offer for the chunk
 */
async function waitForOffer(
  sink: RecordingSink,
  chunk: number,
  count = 1,
): Promise<PaymentRequired> {
  await vi.waitFor(
    () => {
      expect(offersFor(sink, chunk)).toHaveLength(count);
    },
    { interval: 1 },
  );
  return offersFor(sink, chunk)[count - 1];
}

/**
 * Refill offers for one chunk.
 *
 * @param sink - Stream sink
 * @param chunk - Chunk number
 * @returns Offers for the chunk
 */
function offersFor(sink: RecordingSink, chunk: number): PaymentRequired[] {
  return sink.offers().filter(offer => offer.accepts[0].extra?.stream?.chunk === chunk);
}

const settledAmounts = (facilitator: MockFacilitatorClient): string[] =>
  facilitator.settleCalls.map(call => call.requirements.amount);

describe("validateStreamConfig", () => {
  it("accepts a minimal config and >= 50% refillAt bounds", () => {
    expect(() => validateStreamConfig({ unitsPerChunk: 1 })).not.toThrow();
    expect(() => validateStreamConfig({ unitsPerChunk: 1, refillAt: 1 })).not.toThrow();
    expect(() => validateStreamConfig({ unitsPerChunk: 10, refillAt: 5 })).not.toThrow();
    expect(() => validateStreamConfig({ unitsPerChunk: 9, refillAt: 5 })).not.toThrow();
  });

  it.each([
    [{ unitsPerChunk: 0 }, "unitsPerChunk"],
    [{ unitsPerChunk: 1.5 }, "unitsPerChunk"],
    [{ unitsPerChunk: 10, maxChunks: 0 }, "maxChunks"],
    [{ unitsPerChunk: 10, refillTimeoutSeconds: 0 }, "refillTimeoutSeconds"],
    [{ unitsPerChunk: 10, refillAt: 11 }, "refillAt"],
    [{ unitsPerChunk: 10, refillAt: 4 }, "refillAt"],
    [{ unitsPerChunk: 9, refillAt: 4 }, "refillAt"],
    [{ unitsPerChunk: 10, refillAt: 0 }, "refillAt"],
    [{ unitsPerChunk: 10, maxPausedPerPayer: -1 }, "maxPausedPerPayer"],
    [{ unitsPerChunk: 10, keepaliveIntervalMs: Number.NaN }, "keepaliveIntervalMs"],
    [{ unitsPerChunk: 10, unit: "" }, "unit"],
  ] as Array<[StreamConfig, string]>)("rejects %o", (config, field) => {
    expect(() => validateStreamConfig(config, "Route")).toThrow(new RegExp(`Route: .*${field}`));
  });
});

describe("stream helpers", () => {
  it("builds the open offer extra with optional fields only when set", () => {
    expect(createStreamOpenOfferExtra({ unitsPerChunk: 100 })).toEqual({
      chunk: 1,
      unitsPerChunk: 100,
    });
    expect(
      createStreamOpenOfferExtra({
        unitsPerChunk: 100,
        unit: "token",
        maxChunks: 5,
        refillAt: 60,
      }),
    ).toEqual({ chunk: 1, unit: "token", unitsPerChunk: 100, maxChunks: 5, refillAt: 60 });
    expect(
      createStreamOpenOfferExtra(
        { unitsPerChunk: 100, refillAt: 60, buffer: true },
        "authorization",
      ),
    ).toEqual({ chunk: 1, unitsPerChunk: 100 });
    expect(
      createStreamOpenOfferExtra({ unitsPerChunk: 100, refillAt: 60, buffer: true }, "upfront"),
    ).toEqual({ chunk: 1, unitsPerChunk: 100, refillAt: 60 });
    expect(
      createStreamOpenOfferExtra(
        { unitsPerChunk: 100, maxChunks: 1, refillAt: 60 },
        "authorization",
      ),
    ).toEqual({ chunk: 1, unitsPerChunk: 100, maxChunks: 1 });
    expect(
      createStreamOpenOfferExtra({ unitsPerChunk: 100, maxChunks: 1, refillAt: 60 }, "upfront"),
    ).toEqual({ chunk: 1, unitsPerChunk: 100, maxChunks: 1 });
  });

  it("mints 128-bit stream IDs", () => {
    const ids = new Set(Array.from({ length: 20 }, () => createStreamId()));
    expect(ids.size).toBe(20);
    for (const id of ids) {
      expect(id).toMatch(/^ms_[0-9a-f]{32}$/);
    }
  });

  it("reads refill targets only from v2 payloads with valid stream IDs and chunk >= 2", () => {
    const validId = "ms_9f3c7e2a81b44d0e9c6f1a2b3c4d5e6f";
    const stream = { id: validId, chunk: 2 };
    const accepted = buildPaymentRequirements({ extra: { stream } });
    expect(parseStreamRefillTarget(buildPaymentPayload({ accepted }))).toEqual(stream);
    expect(
      parseStreamRefillTarget(
        buildPaymentPayload({
          accepted: buildPaymentRequirements({
            extra: { stream: { id: "a".repeat(22), chunk: 2 } },
          }),
        }),
      ),
    ).toEqual({ id: "a".repeat(22), chunk: 2 });
    expect(
      parseStreamRefillTarget(
        buildPaymentPayload({
          accepted: buildPaymentRequirements({
            extra: { stream: { id: "A9_-".repeat(32), chunk: 2 } },
          }),
        }),
      ),
    ).toEqual({ id: "A9_-".repeat(32), chunk: 2 });
    expect(
      parseStreamRefillTarget({ ...buildPaymentPayload({ accepted }), x402Version: 1 }),
    ).toBeUndefined();
    const open = buildPaymentRequirements({ extra: { stream: { id: validId, chunk: 1 } } });
    expect(parseStreamRefillTarget(buildPaymentPayload({ accepted: open }))).toBeUndefined();
    const noId = buildPaymentRequirements({ extra: { stream: { chunk: 2 } } });
    expect(parseStreamRefillTarget(buildPaymentPayload({ accepted: noId }))).toBeUndefined();
    for (const badId of ["ms_1", "a".repeat(21), "a".repeat(129), "ms_invalid$character_123456"]) {
      const bad = buildPaymentRequirements({ extra: { stream: { id: badId, chunk: 2 } } });
      expect(parseStreamRefillTarget(buildPaymentPayload({ accepted: bad }))).toBeUndefined();
    }
  });

  it("pins terms with the wire payment flow and assetTransferMethod", () => {
    const requirements = buildPaymentRequirements({
      extra: { paymentFlow: "upfront", assetTransferMethod: "eip3009" },
    });
    const pinned = pinStreamTerms(requirements);
    expect(pinned.paymentFlow).toBe("upfront");
    expect(pinned.assetTransferMethod).toBe("eip3009");
    expect(matchesStreamPinnedTerms(pinned, requirements)).toBe(true);
    expect(matchesStreamPinnedTerms(pinned, { ...requirements, extra: {} })).toBe(false);
    expect(
      matchesStreamPinnedTerms(pinned, {
        ...requirements,
        extra: { paymentFlow: "upfront", assetTransferMethod: "permit2" },
      }),
    ).toBe(false);
    expect(
      matchesStreamPinnedTerms(pinned, { ...requirements, extra: { paymentFlow: "upfront" } }),
    ).toBe(false);
    expect(matchesStreamPinnedTerms(pinned, { ...requirements, amount: "1" })).toBe(false);

    const defaultPinned = pinStreamTerms(buildPaymentRequirements());
    expect(defaultPinned.assetTransferMethod).toBeUndefined();
    expect(
      matchesStreamPinnedTerms(
        defaultPinned,
        buildPaymentRequirements({ extra: { assetTransferMethod: "permit2" } }),
      ),
    ).toBe(false);
  });
});

describe("InMemoryStreamRegistry", () => {
  const offer: PaymentRequired = {
    x402Version: 2,
    resource: RESOURCE,
    accepts: [buildPaymentRequirements()],
  };

  /**
   * Registers a stream and pauses it for chunk 2.
   *
   * @param registry - Registry
   * @param payer - Stream payer
   * @param id - Stream ID
   */
  async function paused(registry: InMemoryStreamRegistry, payer: string | undefined, id = "ms_a") {
    const requirements = buildPaymentRequirements();
    await registry.register({
      id,
      payer,
      pinned: pinStreamTerms(requirements),
      baseRequirements: requirements,
      resourceInfo: RESOURCE,
    });
    expect(await registry.pauseForRefill(id, 2, offer)).toBe(true);
  }

  it("checks gone, payer, chunk, and terms in order before claiming", async () => {
    const registry = new InMemoryStreamRegistry();
    const accepted = buildPaymentRequirements();
    expect((await registry.claimChunk("ms_a", 2, PAYER, accepted)).kind).toBe("gone");
    await paused(registry, PAYER);
    expect((await registry.claimChunk("ms_a", 3, "0xother", accepted)).kind).toBe("payer_mismatch");
    expect((await registry.claimChunk("ms_a", 3, PAYER, accepted)).kind).toBe("conflict");
    expect(
      (await registry.claimChunk("ms_a", 2, PAYER, { ...accepted, payTo: "0xevil" })).kind,
    ).toBe("terms_mismatch");
    const claim = await registry.claimChunk("ms_a", 2, PAYER.toLowerCase(), accepted);
    expect(claim).toMatchObject({ kind: "claimed", entry: { state: { attempts: 1 } } });
    expect((await registry.claimChunk("ms_a", 2, undefined, accepted)).kind).toBe("conflict");
  });

  it("caps attempts per chunk and restores the offer on release", async () => {
    const registry = new InMemoryStreamRegistry();
    const accepted = buildPaymentRequirements();
    await paused(registry, undefined);
    await registry.claimChunk("ms_a", 2, undefined, accepted);
    expect(await registry.releaseClaim("ms_a", 3)).toBe(false);
    expect(await registry.releaseClaim("ms_a", 2)).toBe(true);
    expect((await registry.get("ms_a"))?.state).toEqual({
      kind: "waiting_refill",
      expectedChunk: 2,
      attempts: 1,
      offer,
    });
    await registry.claimChunk("ms_a", 2, undefined, accepted);
    expect(await registry.releaseClaim("ms_a", 2)).toBe(false);
  });

  it("expires only an unclaimed wait for the same chunk", async () => {
    const registry = new InMemoryStreamRegistry();
    await paused(registry, PAYER);
    expect(await registry.expireRefill("ms_a", 3)).toBe(false);
    await registry.claimChunk("ms_a", 2, PAYER, buildPaymentRequirements());
    expect(await registry.expireRefill("ms_a", 2)).toBe(false);
    await registry.releaseClaim("ms_a", 2);
    expect(await registry.expireRefill("ms_a", 2)).toBe(true);
    expect(await registry.get("ms_a")).toBeUndefined();
  });

  it("caps paused streams per payer", async () => {
    const registry = new InMemoryStreamRegistry();
    await paused(registry, PAYER, "ms_a");
    const requirements = buildPaymentRequirements();
    await registry.register({
      id: "ms_b",
      payer: PAYER.toLowerCase(),
      pinned: pinStreamTerms(requirements),
      baseRequirements: requirements,
      resourceInfo: RESOURCE,
    });
    expect(await registry.pauseForRefill("ms_b", 2, offer, 1)).toBe(false);
    expect(await registry.pauseForRefill("ms_b", 2, offer, 2)).toBe(true);
    expect(await registry.pauseForRefill("ms_b", 3, offer, 2)).toBe(false);
  });

  it("delivers resolutions to waiters and honors abort", async () => {
    const registry = new InMemoryStreamRegistry();
    await paused(registry, PAYER);
    const aborted = new AbortController();
    aborted.abort();
    expect(await registry.waitForRefill("ms_a", 2, aborted.signal)).toEqual({ kind: "aborted" });

    const controller = new AbortController();
    const waiting = registry.waitForRefill("ms_a", 2, controller.signal);
    await registry.claimChunk("ms_a", 2, PAYER, buildPaymentRequirements());
    await registry.resolveRefill("ms_a", 2, { kind: "failed", reason: "nope" });
    expect(await waiting).toEqual({ kind: "failed", reason: "nope" });
    expect(await registry.get("ms_a")).toBeUndefined();

    const late = registry.waitForRefill("ms_a", 2, controller.signal);
    controller.abort();
    expect(await late).toEqual({ kind: "aborted" });
  });

  it("hands a same-process waiter the granted payload object, not a JSON copy", async () => {
    const registry = new InMemoryStreamRegistry();
    await paused(registry, PAYER);
    const waiting = registry.waitForRefill("ms_a", 2, new AbortController().signal);
    await registry.claimChunk("ms_a", 2, PAYER, buildPaymentRequirements());
    const requirements = buildPaymentRequirements();
    const grant = {
      kind: "granted" as const,
      paymentPayload: {
        x402Version: 2 as const,
        accepted: requirements,
        payload: { sig: "0x1" },
      },
      requirements,
    };
    await registry.resolveRefill("ms_a", 2, grant);
    const result = await waiting;
    expect(result.kind === "granted" && result.paymentPayload).toBe(grant.paymentPayload);
  });

  it("delivers a granted JSON copy to waiters when the publisher is another worker", async () => {
    const pubsub = new RecordingPubSub();
    const waiter = new InMemoryStreamRegistry({ pubsub });
    const publisher = new InMemoryStreamRegistry({ pubsub });
    const waiting = waiter.waitForRefill("ms_a", 2, new AbortController().signal);
    const requirements = buildPaymentRequirements();
    const grant = {
      kind: "granted" as const,
      paymentPayload: {
        x402Version: 2 as const,
        accepted: requirements,
        payload: { sig: "0x1" },
      },
      requirements,
    };
    await publisher.resolveRefill("ms_a", 2, grant);
    const result = await waiting;
    expect(result).toEqual(grant);
    expect(result.kind === "granted" && result.paymentPayload).not.toBe(grant.paymentPayload);
  });

  it("ignores malformed pub/sub messages", async () => {
    const pubsub = new RecordingPubSub();
    const registry = new InMemoryStreamRegistry({ pubsub });
    const waiting = registry.waitForRefill("ms_a", 2, new AbortController().signal);
    await pubsub.publish("x402:stream:ms_a:2", "not json");
    await pubsub.publish("x402:stream:ms_a:2", JSON.stringify({ kind: "bogus" }));
    await registry.resolveRefill("ms_a", 2, { kind: "failed", reason: "late" });
    expect(await waiting).toEqual({ kind: "failed", reason: "late" });
  });
});

describe("PaymentStreamController billing", () => {
  it.each([
    [37, ["370"], "370", 1],
    [100, ["1000"], "1000", 1],
    [101, ["1000", "10"], "1010", 2],
  ])(
    "authorization with overrides bills %i units exactly",
    async (units, settles, total, chunks) => {
      const harness = await createHarness("authorization");
      const { stream, sink } = await openStream(harness, { unit: "token", unitsPerChunk: 100 });
      autoRefill(sink, harness);

      await sendUnits(stream, units);
      const summary = await stream.end();

      expect(settledAmounts(harness.facilitator)).toEqual(settles);
      expect(summary).toEqual({
        chunksPurchased: chunks,
        unitsDelivered: units,
        totalCharged: total,
        reason: "complete",
      });
      expect(sink.end()).toEqual(summary);
      expect(sink.appFrames()).toHaveLength(units);
      expect(sink.receipts().map(receipt => receipt.unitsCharged)).toEqual(
        settles.map(amount => Number(amount) / 10),
      );
      expect(sink.closed).toBe(true);
      expect(stream.signal.aborted).toBe(true);
    },
  );

  it("authorization without overrides bills full chunks", async () => {
    const harness = await createHarness("authorization", { overrides: false });
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 37);
    const summary = await stream.end();

    expect(settledAmounts(harness.facilitator)).toEqual(["1000"]);
    expect(summary.totalCharged).toBe("1000");
  });

  it.each([
    [37, 0, "1000", 1],
    [100, 0, "1000", 1],
    [101, 1, "2000", 2],
  ])("upfront bills %i units as full chunks", async (units, refillSettles, total, chunks) => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    autoRefill(sink, harness);

    expect(sink.receipts()[0]).toMatchObject({ chunk: 1, unitsCharged: 100 });
    await sendUnits(stream, units);
    const summary = await stream.end();

    expect(harness.facilitator.settleCalls).toHaveLength(refillSettles);
    expect(summary).toEqual({
      chunksPurchased: chunks,
      unitsDelivered: units,
      totalCharged: total,
      reason: "complete",
    });
    expect(sink.receipts().map(receipt => receipt.chunk)).toEqual(
      Array.from({ length: chunks }, (_, index) => index + 1),
    );
  });

  it("escrow emits lock receipts and captures delivered units", async () => {
    const harness = await createHarness("escrow");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    autoRefill(sink, harness);

    await sendUnits(stream, 101);
    const summary = await stream.end();

    expect(sink.receipts().map(r => [r.chunk, r.unitsCharged])).toEqual([
      [1, 0],
      [1, 100],
      [2, 0],
      [2, 1],
    ]);
    expect(settledAmounts(harness.facilitator)).toEqual(["1000", CHUNK_PRICE, "10"]);
    expect(summary).toMatchObject({ chunksPurchased: 2, totalCharged: "1010" });
  });

  it("delivers a send spanning chunks after every spanned chunk is paid", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    autoRefill(sink, harness);

    await stream.send("big", { units: 150, event: "delta" });
    const summary = await stream.end();

    expect(sink.appFrames()).toEqual([{ event: "delta", data: "big" }]);
    expect(settledAmounts(harness.facilitator)).toEqual(["1000", "500"]);
    expect(summary).toMatchObject({ unitsDelivered: 150, totalCharged: "1500" });
    const offerIndex = sink.frames.findIndex(
      f => f.event === STREAM_CONTROL_EVENTS.paymentRequired,
    );
    expect(sink.frames.findIndex(f => f.event === "delta")).toBeGreaterThan(offerIndex);
  });

  it("cancels a chunk that delivered nothing", async () => {
    const harness = await createHarness("authorization");
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    const summary = await stream.end();

    expect(harness.facilitator.settleCalls).toHaveLength(0);
    expect(summary).toEqual({
      chunksPurchased: 0,
      unitsDelivered: 0,
      totalCharged: "0",
      reason: "complete",
    });
  });

  it("ends with max_chunks after the last sellable chunk", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100, maxChunks: 1 });

    await sendUnits(stream, 101);

    expect(sink.end()).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 100,
      totalCharged: "1000",
      reason: "max_chunks",
    });
    expect(sink.offers()).toHaveLength(0);
    expect(await stream.end()).toMatchObject({ reason: "max_chunks" });
  });
});

describe("PaymentStreamController buffering", () => {
  it("withholds a chunk until it settles", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100, buffer: true });

    await sendUnits(stream, 37);
    expect(sink.appFrames()).toHaveLength(0);
    const summary = await stream.end();

    expect(sink.appFrames()).toHaveLength(37);
    const firstReceipt = sink.frames.findIndex(
      f => f.event === STREAM_CONTROL_EVENTS.paymentResponse,
    );
    expect(firstReceipt).toBe(37);
    expect(summary).toMatchObject({ unitsDelivered: 37, totalCharged: "370" });
  });

  it("discards a buffered chunk whose settlement fails", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(
      buildSettleResponse({ success: false, errorReason: "insufficient_funds", network }),
    );
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100, buffer: true });

    await sendUnits(stream, 37);
    const summary = await stream.end();

    expect(sink.appFrames()).toHaveLength(0);
    expect(sink.receipts()[0]).toMatchObject({
      chunk: 1,
      settlementResponse: { success: false, errorReason: "insufficient_funds" },
    });
    expect(summary).toEqual({
      chunksPurchased: 0,
      unitsDelivered: 0,
      totalCharged: "0",
      reason: "payment_failed",
    });
  });

  it("streams immediately without buffering and ignores buffer on upfront", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100, buffer: true });

    await sendUnits(stream, 3);

    expect(sink.appFrames()).toHaveLength(3);
    await stream.end();
  });
});

describe("PaymentStreamController refills", () => {
  it("re-offers the same chunk once after a recoverable rejection", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const outcomes = autoRefill(sink, harness);
    harness.facilitator.setVerifyResponse(
      buildVerifyResponse({ isValid: false, invalidReason: "insufficient_balance", payer: PAYER }),
    );
    sink.onFrame = onOffer(sink.onFrame, 2, () =>
      harness.facilitator.setVerifyResponse(buildVerifyResponse({ payer: PAYER })),
    );

    await sendUnits(stream, 101);
    const summary = await stream.end();

    expect(outcomes.map(o => o.kind)).toEqual(["rejected", "granted"]);
    const offers = offersFor(sink, 2);
    expect(offers).toHaveLength(2);
    expect(offers[1].error).toBe("insufficient_balance");
    expect(summary).toMatchObject({ reason: "complete", chunksPurchased: 2 });
  });

  it("fails the stream after two rejected attempts", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const outcomes = autoRefill(sink, harness);
    harness.facilitator.setVerifyResponse(
      buildVerifyResponse({ isValid: false, invalidReason: "insufficient_balance", payer: PAYER }),
    );

    await sendUnits(stream, 101);

    expect(outcomes.map(o => o.kind)).toEqual(["rejected", "rejected"]);
    expect(offersFor(sink, 2)).toHaveLength(2);
    expect(sink.end()).toMatchObject({ reason: "payment_failed", unitsDelivered: 100 });
  });

  it("ends payment_unresolved without a re-offer when settlement stays pending", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const outcomes = autoRefill(sink, harness);
    harness.facilitator.setSettleResponse(
      buildSettleResponse({
        success: false,
        errorReason: "settlement_pending",
        transaction: "0xpending",
        network,
      }),
    );

    await sendUnits(stream, 101);

    expect(outcomes.map(o => o.kind)).toEqual(["unresolved"]);
    expect(offersFor(sink, 2)).toHaveLength(1);
    expect(sink.receipts().at(-1)).toMatchObject({
      chunk: 2,
      unitsCharged: 0,
      settlementResponse: { errorReason: "settlement_pending", transaction: "0xpending" },
    });
    expect(sink.end()).toMatchObject({ reason: "payment_unresolved", chunksPurchased: 1 });
  });

  it("treats a facilitator disconnect during settle as unresolved", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const outcomes = autoRefill(sink, harness);
    harness.facilitator.setSettleResponse(new Error("socket hang up"));

    await sendUnits(stream, 101);

    expect(outcomes.map(o => o.kind)).toEqual(["unresolved"]);
    expect(sink.receipts().at(-1)?.settlementResponse.errorReason).toBe("settlement_unresolved");
    expect(sink.end()?.reason).toBe("payment_unresolved");
  });

  it("re-offers after a refill settle is rejected before funds move", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const outcomes = autoRefill(sink, harness);
    harness.facilitator.setSettleResponse(
      new SettleError(400, {
        success: false,
        errorReason: "invalid_signature",
        transaction: "",
        network,
      }),
    );
    sink.onFrame = onOffer(sink.onFrame, 2, () =>
      harness.facilitator.setSettleResponse(buildSettleResponse({ network, payer: PAYER })),
    );

    await sendUnits(stream, 101);
    await stream.end();

    expect(outcomes.map(o => o.kind)).toEqual(["rejected", "granted"]);
    expect(offersFor(sink, 2)[1].error).toBe("invalid_signature");
  });

  it("ends payment_failed when a post-delivery settlement fails", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(
      new SettleError(400, { success: false, errorReason: "expired", transaction: "", network }),
    );
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 101);

    expect(sink.offers()).toHaveLength(0);
    expect(sink.end()).toMatchObject({ reason: "payment_failed", unitsDelivered: 100 });
  });

  it("ends payment_unresolved when a post-delivery settlement is lost", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(
      new SettleError(502, {
        success: false,
        errorReason: "settlement_pending",
        transaction: "0x1",
        network,
      }),
    );
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 10);
    const summary = await stream.end();

    expect(summary.reason).toBe("payment_unresolved");
  });

  it("treats an aborted afterSettle as unresolved", async () => {
    const harness = await createHarness("authorization");
    harness.resourceServer.onAfterSettle(async () => {
      throw new AfterSettleAbortError("store_down");
    });
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 10);

    expect((await stream.end()).reason).toBe("payment_unresolved");
  });

  it("returns 409 for a concurrent refill and settles only once (upfront)", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);
    const outcomes = await Promise.all([
      handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
      handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
    ]);
    await sending;
    await stream.end();

    expect(outcomes.map(o => o.kind).sort()).toEqual(["conflict", "granted"]);
    expect(harness.facilitator.settleCalls).toHaveLength(1);
  });

  it("returns 409 for a concurrent refill and verifies only once (authorization)", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);
    const outcomes = await Promise.all([
      handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
      handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
    ]);
    await sending;
    await stream.end();

    expect(outcomes.map(o => o.kind).sort()).toEqual(["conflict", "granted"]);
    expect(harness.facilitator.verifyCalls).toHaveLength(1);
    expect(settledAmounts(harness.facilitator)).toEqual(["1000", "10"]);
  });

  it("returns gone for unknown, malformed, or closed streams", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);

    const unknown = refillPayload(offer, { extra: { stream: { id: "ms_unknown", chunk: 2 } } });
    expect(await handleStreamRefill({ ...harness, paymentPayload: unknown })).toEqual({
      kind: "gone",
    });
    const malformed = buildPaymentPayload({ accepted: harness.requirements });
    expect(await handleStreamRefill({ ...harness, paymentPayload: malformed })).toEqual({
      kind: "gone",
    });

    await stream.handleDisconnect();
    await sending;
    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "gone",
    });
  });

  it("returns conflict for a refill of a chunk that is not being offered", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);
    const id = offer.accepts[0].extra?.stream?.id;

    const future = refillPayload(offer, { extra: { stream: { id, chunk: 3 } } });
    expect(await handleStreamRefill({ ...harness, paymentPayload: future })).toEqual({
      kind: "conflict",
    });
    await stream.handleDisconnect();
    await sending;
  });

  it("rejects a refill from a different payer without consuming an attempt", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);

    harness.facilitator.setVerifyResponse(buildVerifyResponse({ payer: "0xIntruder" }));
    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "rejected",
      reason: "payer_mismatch",
    });
    harness.facilitator.setVerifyResponse(buildVerifyResponse({ payer: PAYER }));
    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "granted",
    });
    await sending;
    await stream.end();
    expect(offersFor(sink, 2)).toHaveLength(1);
  });

  it.each(["upfront", "escrow"] as const)(
    "rejects a %s refill when the settled payer does not match the stream payer",
    async flow => {
      const harness = await createHarness(flow);
      const canceled: string[] = [];
      harness.resourceServer.onVerifiedPaymentCanceled(async ctx => {
        canceled.push(ctx.reason);
      });
      const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
      const sending = sendUnits(stream, 101);
      const offer = await waitForOffer(sink, 2);

      harness.facilitator.setSettleResponse(
        buildSettleResponse({ network: "eip155:84532", payer: "0xIntruder" }),
      );
      expect(
        await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
      ).toEqual({
        kind: "rejected",
        reason: "payer_mismatch",
      });
      expect(canceled).toEqual(["after_verify_aborted"]);

      harness.facilitator.setSettleResponse(
        buildSettleResponse({ network: "eip155:84532", payer: PAYER }),
      );
      expect(
        await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
      ).toEqual({
        kind: "granted",
      });
      await sending;
      await stream.end();
      expect(offersFor(sink, 2)).toHaveLength(1);
    },
  );

  it("rejects a refill with an absent payer when the stream is bound to a payer", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);

    harness.facilitator.setVerifyResponse(buildVerifyResponse({ payer: undefined }));
    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "rejected",
      reason: "payer_mismatch",
    });

    harness.facilitator.setVerifyResponse(buildVerifyResponse({ payer: PAYER }));
    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "granted",
    });
    await sending;
    await stream.end();
  });

  it("rejects a refill that changes pinned terms", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);

    const cheaper = refillPayload(offer, { amount: "1" });
    expect(await handleStreamRefill({ ...harness, paymentPayload: cheaper })).toEqual({
      kind: "rejected",
      reason: "terms_mismatch",
    });
    expect(harness.facilitator.verifyCalls).toHaveLength(0);
    await stream.handleDisconnect();
    await sending;
  });

  it("rejects a refill whose verify throws", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);
    vi.spyOn(harness.resourceServer, "verifyPayment").mockRejectedValueOnce(new Error("rpc down"));

    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "rejected",
      reason: "verification_error",
    });
    expect((await waitForOffer(sink, 2, 2)).error).toBe("verification_error");
    await stream.handleDisconnect();
    await sending;
  });

  it("fails the stream when refill processing throws after the claim", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const sending = sendUnits(stream, 101);
    const offer = await waitForOffer(sink, 2);
    harness.facilitator.setVerifyResponse(buildVerifyResponse({ isValid: false, payer: PAYER }));
    vi.spyOn(harness.resourceServer, "createPaymentRequiredResponse").mockRejectedValueOnce(
      new Error("enrichment failed"),
    );

    await expect(
      handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) }),
    ).rejects.toThrow("enrichment failed");
    await sending;

    expect(sink.end()?.reason).toBe("payment_failed");
  });

  it("delivers refill results across workers through the pub/sub adapter", async () => {
    const pubsub = new RecordingPubSub();
    const harness = await createHarness("upfront", {
      registry: new InMemoryStreamRegistry({ pubsub }),
    });
    const otherWorker = await createWorker("upfront", true);
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });
    const outcomes = autoRefill(sink, harness, otherWorker);

    await sendUnits(stream, 101);
    const summary = await stream.end();

    expect(outcomes).toEqual([{ kind: "granted" }]);
    expect(otherWorker.facilitator.settleCalls).toHaveLength(1);
    expect(harness.facilitator.settleCalls).toHaveLength(0);
    expect(pubsub.published).toHaveLength(1);
    expect(pubsub.published[0].channel).toBe(`x402:stream:${stream.streamId}:2`);
    expect(JSON.parse(pubsub.published[0].message)).toMatchObject({ kind: "granted" });
    expect(summary).toMatchObject({ chunksPurchased: 2, totalCharged: "2000" });
  });

  it("ends payment_timeout with keepalives while waiting", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 10,
      refillTimeoutSeconds: 0.06,
      keepaliveIntervalMs: 10,
    });

    await sendUnits(stream, 11);

    expect(sink.end()).toMatchObject({ reason: "payment_timeout", unitsDelivered: 10 });
    expect(sink.keepalives).toBeGreaterThan(0);
    const offer = offersFor(sink, 2)[0];
    expect(await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) })).toEqual({
      kind: "gone",
    });
  });

  it("pauses the refill timer while a refill is claimed", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 10,
      refillTimeoutSeconds: 0.03,
    });
    harness.facilitator.settleDelayMs = 80;
    const outcomes = autoRefill(sink, harness);

    await sendUnits(stream, 11);
    const summary = await stream.end();

    expect(outcomes).toEqual([{ kind: "granted" }]);
    expect(summary).toMatchObject({ reason: "complete", chunksPurchased: 2 });
  });

  it("extends the refill deadline by time spent claimed on a re-offer", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 10,
      refillTimeoutSeconds: 0.06,
    });
    const sending = sendUnits(stream, 11);
    const offer = await waitForOffer(sink, 2);
    harness.facilitator.settleDelayMs = 50;
    harness.facilitator.setSettleResponse(
      buildSettleResponse({ success: false, errorReason: "invalid_nonce", network }),
    );

    const first = await handleStreamRefill({ ...harness, paymentPayload: refillPayload(offer) });
    const reoffer = await waitForOffer(sink, 2, 2);
    harness.facilitator.settleDelayMs = 0;
    harness.facilitator.setSettleResponse(buildSettleResponse({ network, payer: PAYER }));
    await sleep(30);
    const second = await handleStreamRefill({ ...harness, paymentPayload: refillPayload(reoffer) });
    await sending;
    await stream.end();

    expect([first.kind, second.kind]).toEqual(["rejected", "granted"]);
  });

  it("prefetches the next upfront chunk at refillAt", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 8 });
    autoRefill(sink, harness);

    await sendUnits(stream, 8);
    const offerIndex = sink.frames.findIndex(
      f => f.event === STREAM_CONTROL_EVENTS.paymentRequired,
    );
    expect(offerIndex).toBe(9);
    await vi.waitFor(() => expect(sink.receipts()).toHaveLength(2));
    await sendUnits(stream, 13, 8);
    const summary = await stream.end();

    expect(summary).toMatchObject({ chunksPurchased: 3, unitsDelivered: 21, totalCharged: "3000" });
    expect(sink.offers().map(o => o.accepts[0].extra?.stream?.chunk)).toEqual([2, 3]);
  });

  it("forfeits a prefetched upfront chunk that is never used", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 5 });
    autoRefill(sink, harness);

    await sendUnits(stream, 5);
    await vi.waitFor(() => expect(sink.receipts()).toHaveLength(2));
    const summary = await stream.end();

    expect(summary).toMatchObject({ chunksPurchased: 2, unitsDelivered: 5, totalCharged: "2000" });
  });

  it("aborts an unpaid prefetch offer when the stream ends", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 10,
      refillAt: 5,
      upfrontRefillDrainMs: 25,
    });

    await sendUnits(stream, 5);
    const summary = await stream.end();

    expect(sink.offers()).toHaveLength(1);
    expect(summary).toMatchObject({ chunksPurchased: 1, reason: "complete" });
    expect(await harness.registry.get(stream.streamId)).toBeUndefined();
  });

  it("drains an in-flight upfront prefetch refill arriving right after stream.end()", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 10,
      refillAt: 5,
      upfrontRefillDrainMs: 200,
    });

    await sendUnits(stream, 5);
    const [offer] = sink.offers();
    const ending = stream.end();
    await new Promise(resolve => setTimeout(resolve, 20));
    const outcome = await handleStreamRefill({
      registry: harness.registry,
      resourceServer: harness.resourceServer,
      paymentPayload: refillPayload(offer),
    });
    const summary = await ending;

    expect(outcome).toEqual({ kind: "granted" });
    expect(sink.receipts().map(r => r.chunk)).toEqual([1, 2]);
    expect(summary).toMatchObject({
      chunksPurchased: 2,
      unitsDelivered: 5,
      totalCharged: "2000",
      reason: "complete",
    });
  });

  it("early-settles and prefetches the next authorization chunk at refillAt", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 6 });
    const outcomes = autoRefill(sink, harness);

    await sendUnits(stream, 6);
    await vi.waitFor(() => expect(outcomes).toEqual([{ kind: "granted" }]));

    const receiptIndex = sink.frames.findIndex(
      f => f.event === STREAM_CONTROL_EVENTS.paymentResponse,
    );
    const offerIndex = sink.frames.findIndex(
      f => f.event === STREAM_CONTROL_EVENTS.paymentRequired,
    );
    expect(receiptIndex).toBeGreaterThan(-1);
    expect(offerIndex).toBeGreaterThan(receiptIndex);

    await sendUnits(stream, 7, 6);
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 2,
      unitsDelivered: 13,
      totalCharged: "1300",
      reason: "complete",
    });
    expect(settledAmounts(harness.facilitator)).toEqual(["1000", "300"]);
  });

  it("cancels a granted unused prefetched authorization chunk on stream end", async () => {
    const harness = await createHarness("authorization");
    const canceled: number[] = [];
    harness.resourceServer.onVerifiedPaymentCanceled(async ctx => {
      const chunk = (ctx.requirements.extra?.stream as { chunk?: number } | undefined)?.chunk;
      if (chunk !== undefined) {
        canceled.push(chunk);
      }
    });
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 5 });
    const outcomes = autoRefill(sink, harness);

    await sendUnits(stream, 7);
    await vi.waitFor(() => expect(outcomes).toEqual([{ kind: "granted" }]));
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 7,
      totalCharged: "1000",
      reason: "complete",
    });
    expect(settledAmounts(harness.facilitator)).toEqual(["1000"]);
    expect(canceled).toEqual([2]);
  });

  it("bills exact partial units on authorization when ending before refillAt", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 6 });

    await sendUnits(stream, 4);
    const summary = await stream.end();

    expect(sink.offers()).toHaveLength(0);
    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 4,
      totalCharged: "400",
      reason: "complete",
    });
    expect(settledAmounts(harness.facilitator)).toEqual(["400"]);
  });

  it("suppresses chunk k+1 offer and avoids double-settle when ending during in-flight early settle", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.settleDelayMs = 40;
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 5 });

    await sendUnits(stream, 6);
    const summary = await stream.end();

    expect(sink.offers()).toHaveLength(0);
    expect(settledAmounts(harness.facilitator)).toEqual(["1000"]);
    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 6,
      totalCharged: "1000",
      reason: "complete",
    });
  });

  it("suppresses chunk k+1 offer when client disconnects during in-flight early settle", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.settleDelayMs = 40;
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 5 });

    await sendUnits(stream, 6);
    const summary = await stream.handleDisconnect();

    expect(sink.offers()).toHaveLength(0);
    expect(settledAmounts(harness.facilitator)).toEqual(["1000"]);
    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 6,
      totalCharged: "1000",
      reason: "client_closed",
    });
  });

  it("aborts delivery without offering chunk k+1 when early settlement fails", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(
      buildSettleResponse({ success: false, errorReason: "insufficient_funds", network }),
    );
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 5 });

    await sendUnits(stream, 5);
    await vi.waitFor(() => expect(sink.receipts()).toHaveLength(1));
    await stream.send("after-fail", { units: 1 });

    expect(sink.offers()).toHaveLength(0);
    expect(sink.appFrames()).toHaveLength(5);
    expect(sink.end()).toEqual({
      chunksPurchased: 0,
      unitsDelivered: 5,
      totalCharged: "0",
      reason: "payment_failed",
    });
  });

  it("ignores refillAt when buffer is true on authorization", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 10,
      refillAt: 5,
      buffer: true,
    });

    await sendUnits(stream, 7);
    expect(sink.offers()).toHaveLength(0);
    expect(harness.facilitator.settleCalls).toHaveLength(0);
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 7,
      totalCharged: "700",
      reason: "complete",
    });
  });

  it("early-settles and cancels unused prefetched escrow chunk on stream end", async () => {
    const harness = await createHarness("escrow");
    const canceled: Array<{ chunk?: number; phases: readonly string[] }> = [];
    harness.resourceServer.onVerifiedPaymentCanceled(async ctx => {
      const chunk = (ctx.requirements.extra?.stream as { chunk?: number } | undefined)?.chunk;
      canceled.push({ chunk, phases: ctx.settledPhases ?? [] });
    });
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10, refillAt: 5 });
    const outcomes = autoRefill(sink, harness);

    await sendUnits(stream, 6);
    await vi.waitFor(() => expect(outcomes).toEqual([{ kind: "granted" }]));
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 6,
      totalCharged: "1000",
      reason: "complete",
    });
    expect(canceled).toEqual([{ chunk: 2, phases: ["before-handler"] }]);
  });

  it("ends with error when the payer's paused-stream cap is reached", async () => {
    const harness = await createHarness("authorization");
    const config = { unitsPerChunk: 10, maxPausedPerPayer: 1 };
    const first = await openStream(harness, config);
    const second = await openStream(harness, config);

    const firstSending = sendUnits(first.stream, 11);
    await waitForOffer(first.sink, 2);
    await sendUnits(second.stream, 11);

    expect(second.sink.end()?.reason).toBe("error");
    await first.stream.handleDisconnect();
    await firstSending;
  });
});

describe("PaymentStreamController lifecycle", () => {
  it("settles delivered units on disconnect for settle-after flows", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 37);
    const summary = await stream.handleDisconnect();

    expect(stream.signal.aborted).toBe(true);
    expect(settledAmounts(harness.facilitator)).toEqual(["370"]);
    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 37,
      totalCharged: "370",
      reason: "client_closed",
    });
    expect(sink.end()).toBeUndefined();
    expect(await stream.end()).toEqual(summary);
    await stream.send("late", { units: 1 });
    expect(sink.appFrames()).toHaveLength(37);
  });

  it("forfeits unused prepaid units on upfront disconnect", async () => {
    const harness = await createHarness("upfront");
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 10);
    const summary = await stream.handleDisconnect();

    expect(harness.facilitator.settleCalls).toHaveLength(0);
    expect(summary).toMatchObject({ reason: "client_closed", totalCharged: "1000" });
  });

  it("bills nothing for an unsettled buffered chunk on disconnect", async () => {
    const harness = await createHarness("authorization");
    const { stream } = await openStream(harness, { unitsPerChunk: 100, buffer: true });

    await sendUnits(stream, 10);
    const summary = await stream.handleDisconnect();

    expect(harness.facilitator.settleCalls).toHaveLength(0);
    expect(summary).toMatchObject({ unitsDelivered: 0, totalCharged: "0" });
  });

  it("stops waiting for a refill when the client disconnects", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 10 });

    const sending = sendUnits(stream, 11);
    await waitForOffer(sink, 2);
    const summary = await stream.handleDisconnect();
    await sending;

    expect(summary).toMatchObject({ reason: "client_closed", unitsDelivered: 10 });
    expect(sink.appFrames()).toHaveLength(10);
  });

  it("ends with error from fail() after settling delivered units", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 5);
    const summary = await stream.fail();

    expect(settledAmounts(harness.facilitator)).toEqual(["50"]);
    expect(sink.end()).toEqual(summary);
    expect(summary.reason).toBe("error");
  });

  it("ends with error and rethrows when delivery throws", async () => {
    const harness = await createHarness("upfront");
    const sink = new RecordingSink();
    const { stream } = await openStream(harness, { unitsPerChunk: 100 }, { sink });
    sink.onFrame = frame => {
      if (frame.event === "boom") {
        throw new Error("socket closed");
      }
    };

    await expect(stream.send("x", { units: 1, event: "boom" })).rejects.toThrow("socket closed");
    expect(sink.end()?.reason).toBe("error");
  });

  it("validates send arguments", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    await expect(stream.send("x", { units: 1, event: "x402-fake" })).rejects.toThrow(TypeError);
    await expect(stream.send("x", { units: -1 })).rejects.toThrow(RangeError);
    await stream.send({ text: "hi" }, { units: 0 });
    await stream.send(undefined, { units: 0 });

    expect(sink.appFrames()).toEqual([
      { event: "message", data: '{"text":"hi"}' },
      { event: "message", data: "" },
    ]);
    await stream.end();
  });

  it("rejects invalid config at open", async () => {
    const harness = await createHarness("authorization");

    await expect(openStream(harness, { unitsPerChunk: 0 })).rejects.toThrow("unitsPerChunk");
  });

  it("strips server-internal fields from in-stream receipts", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(
      buildSettleResponse({ network, extensionResponses: { secret: true }, amount: "250" }),
    );
    const { stream, sink } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 25);
    const summary = await stream.end();

    expect(sink.receipts()[0].settlementResponse).not.toHaveProperty("extensionResponses");
    expect(summary.totalCharged).toBe("250");
  });

  it("bills extra.chargedAmount when amount reports something else, such as a deposit", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(
      buildSettleResponse({ network, amount: "10000", extra: { chargedAmount: "400" } }),
    );
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 100);
    const summary = await stream.end();

    expect(summary.totalCharged).toBe("400");
  });

  it("bills the chunk amount when an offchain charge reports an empty amount", async () => {
    const harness = await createHarness("authorization");
    harness.facilitator.setSettleResponse(buildSettleResponse({ network, amount: "" }));
    const { stream } = await openStream(harness, { unitsPerChunk: 100 });

    await sendUnits(stream, 100);
    const summary = await stream.end();

    expect(summary.totalCharged).toBe("1000");
  });

  it("supports maxChunks: 1 single-payment settle-after streams with in-stream receipts and no refills", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 100,
      maxChunks: 1,
      refillAt: 50,
    });

    await sendUnits(stream, 60);
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 60,
      totalCharged: "600",
      reason: "complete",
    });
    expect(sink.offers()).toHaveLength(0);
    expect(sink.receipts()).toHaveLength(1);
    expect(sink.receipts()[0]).toMatchObject({
      chunk: 1,
      unitsCharged: 60,
      settlementResponse: { success: true },
    });
  });

  it("closes and settles a slow authorization chunk early before its deadline, then refills on next send", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 100,
      chunkDeadlineSeconds: 0.04,
    });
    autoRefill(sink, harness);

    await sendUnits(stream, 30);
    await vi.waitFor(() => expect(harness.facilitator.settleCalls).toHaveLength(1), {
      interval: 5,
    });
    expect(sink.receipts()).toHaveLength(1);
    expect(sink.receipts()[0]).toMatchObject({
      chunk: 1,
      unitsCharged: 30,
    });
    expect(sink.offers()).toHaveLength(0);

    await sendUnits(stream, 20);
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 2,
      unitsDelivered: 50,
      totalCharged: "500",
      reason: "complete",
    });
    expect(sink.offers()).toHaveLength(1);
    expect(sink.receipts()).toHaveLength(2);
  });

  it("completes cleanly when end() follows an early deadline settlement without double-settling", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 100,
      chunkDeadlineSeconds: 0.04,
    });

    await sendUnits(stream, 25);
    await vi.waitFor(() => expect(harness.facilitator.settleCalls).toHaveLength(1), {
      interval: 5,
    });

    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 25,
      totalCharged: "250",
      reason: "complete",
    });
    expect(harness.facilitator.settleCalls).toHaveLength(1);
    expect(sink.offers()).toHaveLength(0);
  });

  it("flushes buffered frames when a slow chunk settles early at its deadline", async () => {
    const harness = await createHarness("authorization");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 100,
      buffer: true,
      chunkDeadlineSeconds: 0.04,
    });

    await sendUnits(stream, 10);
    expect(sink.appFrames()).toHaveLength(0);

    await vi.waitFor(() => expect(harness.facilitator.settleCalls).toHaveLength(1), {
      interval: 5,
    });
    expect(sink.appFrames()).toHaveLength(10);

    const summary = await stream.end();
    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 10,
      totalCharged: "100",
      reason: "complete",
    });
  });

  it("cancels an authorization at zero charge when the chunk deadline fires before any unit is delivered", async () => {
    const harness = await createHarness("authorization");
    let canceled = 0;
    harness.resourceServer.onVerifiedPaymentCanceled(async () => {
      canceled += 1;
    });
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 100,
      chunkDeadlineSeconds: 0.04,
    });

    await vi.waitFor(() => expect(canceled).toBe(1), { interval: 5 });
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 0,
      unitsDelivered: 0,
      totalCharged: "0",
      reason: "complete",
    });
    expect(sink.receipts()).toHaveLength(0);
  });

  it("does not apply chunk deadlines to upfront streams", async () => {
    const harness = await createHarness("upfront");
    const { stream, sink } = await openStream(harness, {
      unitsPerChunk: 100,
      chunkDeadlineSeconds: 0.02,
    });

    await sendUnits(stream, 10);
    await sleep(50);
    await sendUnits(stream, 10);
    const summary = await stream.end();

    expect(summary).toEqual({
      chunksPurchased: 1,
      unitsDelivered: 20,
      totalCharged: "1000",
      reason: "complete",
    });
    expect(sink.offers()).toHaveLength(0);
  });
});

/**
 * Wraps a frame handler to run `callback` synchronously when the `nth` refill offer arrives,
 * before the auto-refill for that offer runs.
 *
 * @param handler - Existing handler
 * @param nth - 1-based offer count
 * @param callback - Callback
 * @returns Wrapped handler
 */
function onOffer(
  handler: ((frame: StreamFrame) => void) | undefined,
  nth: number,
  callback: () => void,
): (frame: StreamFrame) => void {
  let seen = 0;
  return frame => {
    handler?.(frame);
    if (frame.event === STREAM_CONTROL_EVENTS.paymentRequired && ++seen === nth) {
      callback();
    }
  };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
