import type { SettleResponse } from "../types/facilitator";
import type { PaymentFlowName } from "../types/mechanisms";
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  ResourceInfo,
} from "../types/payments";
import { buildRefillOffer, cancelChunkPayment, settleChunkPayment } from "./streamRefill";
import type { ChunkPayment, ChunkSettlement } from "./streamRefill";
import { createStreamId, DEFAULT_MAX_PAUSED_PER_PAYER, pinStreamTerms } from "./streamRegistry";
import type { StreamRefillWaitResult, StreamRegistry } from "./streamRegistry";
import type {
  CompletedSettlement,
  SettlementOverrides,
  x402ResourceServer,
} from "./x402ResourceServer";

/** `PaymentRequired.error` for a paid open request that lacked the transport's streaming opt-in. */
export const STREAMING_NOT_SUPPORTED_ERROR = "streaming_not_supported";

/** Event-name prefix reserved for protocol control messages; application events must not use it. */
export const STREAM_CONTROL_EVENT_PREFIX = "x402-";

/** Event names of the protocol control messages a controller writes to its {@link StreamFrameSink}. */
export const STREAM_CONTROL_EVENTS = {
  paymentRequired: "x402-payment-required",
  paymentResponse: "x402-payment-response",
  streamEnd: "x402-stream-end",
} as const;

const DEFAULT_REFILL_TIMEOUT_SECONDS = 60;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000;
const DEFAULT_CHUNK_SETTLE_MARGIN_SECONDS = 15;
const DEFAULT_UPFRONT_REFILL_DRAIN_MS = 500;

/** `accepts[].extra.stream` on the open offer (chunk 1, no stream ID). */
export type StreamOpenOfferExtra = {
  readonly chunk: 1;
  readonly unit?: string;
  readonly unitsPerChunk?: number;
  readonly maxChunks?: number;
  readonly refillAt?: number;
};

/** `accepts[].extra.stream` on a refill offer for chunk `>= 2`. */
export type StreamRefillOfferExtra = {
  readonly id: string;
  readonly chunk: number;
};

/** Value of `accepts[].extra.stream`. */
export type StreamExtra = StreamOpenOfferExtra | StreamRefillOfferExtra;

/** Server configuration for a metered streaming resource. */
export type StreamConfig = {
  /** Advisory unit name advertised to clients (for example `"token"`). */
  readonly unit?: string;
  /** Units delivered per purchased chunk. */
  readonly unitsPerChunk: number;
  /** Maximum chunks sold per stream; omit for unbounded. */
  readonly maxChunks?: number;
  /** Seconds to wait for a refill while paused (default 60). */
  readonly refillTimeoutSeconds?: number;
  /** Settle-after flows only: hold each chunk until its settlement succeeds. */
  readonly buffer?: boolean;
  /**
   * Non-buffered flows: offer the next chunk once this many units of the current chunk are
   * delivered (`ceil(unitsPerChunk / 2) <= refillAt <= unitsPerChunk`). On settle-after flows
   * (`authorization`, `escrow`), settles the current chunk in the background first.
   */
  readonly refillAt?: number;
  /** Maximum concurrently paused streams per payer (default 10). */
  readonly maxPausedPerPayer?: number;
  /** Keepalive interval while paused, in milliseconds (default 15000). */
  readonly keepaliveIntervalMs?: number;
  /**
   * Settle-after flows only: maximum seconds a chunk may remain open before the server closes and
   * settles it early. Defaults to `maxTimeoutSeconds` minus a safety margin so authorizations do
   * not expire during slow delivery.
   */
  readonly chunkDeadlineSeconds?: number;
  /**
   * Upfront flows only: milliseconds to wait at `stream.end()` for an already-offered `refillAt`
   * refill to arrive and settle before closing the stream (default 500; 0 closes immediately).
   */
  readonly upfrontRefillDrainMs?: number;
};

/** Terminal `stream-end` reason. */
export type StreamEndReason =
  | "complete"
  | "payment_timeout"
  | "payment_failed"
  | "payment_unresolved"
  | "max_chunks"
  | "client_closed"
  | "error";

/** Payload of the `payment-response` control message. */
export type StreamPaymentResponseEvent = {
  readonly chunk: number;
  readonly unitsCharged: number;
  readonly settlementResponse: SettleResponse;
};

/** Payload of the terminal `stream-end` control message. */
export type StreamEndEvent = {
  readonly chunksPurchased: number;
  readonly unitsDelivered: number;
  readonly totalCharged: string;
  readonly reason: StreamEndReason;
};

/** One event written to a stream transport. */
export type StreamFrame = {
  readonly event: string;
  readonly data: string;
};

/** Transport output for a metered stream. Control events use {@link STREAM_CONTROL_EVENTS} names. */
export interface StreamFrameSink {
  writeEvent(event: string, data: string): void;
  writeKeepalive?(): void;
  close(): void;
}

/** Handler-facing metered stream. */
export interface PaymentStream {
  readonly streamId: string;
  /** Aborts once the stream ends for any reason; pass it to the generator. */
  readonly signal: AbortSignal;
  /** Delivers one application event worth `units`, pausing for refills at chunk boundaries. */
  send(data: unknown, options: { units: number; event?: string }): Promise<void>;
  /** Settles the final chunk and emits `stream-end` with reason `complete`. */
  end(): Promise<StreamEndEvent>;
}

/** Everything a transport binding needs to open a {@link PaymentStreamController}. */
export interface StreamOpenContext {
  readonly streamConfig: StreamConfig;
  readonly resourceInfo: ResourceInfo;
  readonly paymentFlow: PaymentFlowName;
  readonly supportsSettlementOverrides: boolean;
  /** Payer reported by the open's verify or settle response. */
  readonly payer?: string;
  readonly declaredExtensions?: Record<string, unknown>;
  readonly transportContext?: unknown;
  readonly resourceServer: x402ResourceServer;
  readonly initialPaymentPayload: PaymentPayload;
  /** Matched (enriched) requirements chunk 1 was paid against. */
  readonly initialRequirements: PaymentRequirements;
  /** Accepted option before scheme 402 enrichment; refill offers are rebuilt from it. */
  readonly baseRequirements: PaymentRequirements;
  readonly beforeHandlerSettlement?: CompletedSettlement;
}

type ResolvedStreamConfig = {
  readonly unitsPerChunk: number;
  readonly maxChunks?: number;
  readonly refillTimeoutMs: number;
  readonly buffer: boolean;
  readonly refillAt?: number;
  readonly maxPausedPerPayer: number;
  readonly keepaliveIntervalMs: number;
  readonly chunkDeadlineMs?: number;
  readonly upfrontRefillDrainMs: number;
};

type ActiveChunkPayment = ChunkPayment & {
  /** True when this chunk already settled before delivery (`upfront` or `escrow`). */
  readonly settledBeforeDelivery: boolean;
};

type PaymentStreamState =
  | {
      readonly kind: "streaming";
      readonly chunk: number;
      readonly unitsInChunk: number;
      readonly bufferedFrames: StreamFrame[];
      readonly activePayment: ActiveChunkPayment;
    }
  | { readonly kind: "chunk_closed"; readonly chunk: number }
  | { readonly kind: "awaiting_refill"; readonly chunk: number; readonly attempts: number }
  | { readonly kind: "ended"; readonly summary: StreamEndEvent };

type StreamingState = Extract<PaymentStreamState, { kind: "streaming" }>;

type RefillLoopResult = Exclude<StreamRefillWaitResult, { kind: "reoffer" }>;

type RefillControl = {
  readonly abort: AbortController;
  timer?: RefillTimer;
  timedOut: boolean;
};

type PendingRefill = {
  readonly chunk: number;
  readonly control: RefillControl;
  readonly outcome: Promise<RefillLoopResult>;
};

type EarlySettlement = {
  readonly chunk: number;
  readonly done: Promise<StreamEndReason | undefined>;
};

type ChunkCharge = {
  readonly amount: string;
  readonly unitsCharged: number;
  readonly overrides?: SettlementOverrides;
};

const ABORTED = { kind: "aborted" } as const;

/**
 * Rejects impossible stream configuration.
 *
 * @param config - Stream configuration to check
 * @param label - Prefix for the error message (for example the route pattern)
 * @throws Error listing every invalid field
 */
export function validateStreamConfig(config: StreamConfig, label = "Stream config"): void {
  const { unitsPerChunk, refillAt, unit } = config;
  const minRefillAt = isPositiveInteger(unitsPerChunk) ? Math.ceil(unitsPerChunk / 2) : 1;
  const problems = [
    !isPositiveInteger(unitsPerChunk) && "unitsPerChunk must be a positive integer",
    !isOptional(config.maxChunks, isPositiveInteger) && "maxChunks must be a positive integer",
    !isOptional(config.refillTimeoutSeconds, isPositiveNumber) &&
      "refillTimeoutSeconds must be a positive number",
    !isOptional(config.maxPausedPerPayer, isPositiveInteger) &&
      "maxPausedPerPayer must be a positive integer",
    !isOptional(config.keepaliveIntervalMs, isPositiveNumber) &&
      "keepaliveIntervalMs must be a positive number",
    !isOptional(config.chunkDeadlineSeconds, isPositiveNumber) &&
      "chunkDeadlineSeconds must be a positive number",
    !isOptional(
      config.upfrontRefillDrainMs,
      value => typeof value === "number" && Number.isFinite(value) && value >= 0,
    ) && "upfrontRefillDrainMs must be a non-negative number",
    !isOptional(
      refillAt,
      value => isPositiveInteger(value) && value >= minRefillAt && value <= unitsPerChunk,
    ) && `refillAt must be an integer between ${minRefillAt} and unitsPerChunk`,
    !isOptional(unit, value => typeof value === "string" && value !== "") &&
      "unit must be a non-empty string",
  ].filter((problem): problem is string => typeof problem === "string");
  if (problems.length > 0) {
    throw new Error(`[x402] ${label}: ${problems.join("; ")}`);
  }
}

/**
 * Builds the open offer `extra.stream` advertised on an `accepts[]` entry.
 *
 * @param config - Stream configuration
 * @param flow - Resolved payment flow for the entry (omits `refillAt` when disabled by `buffer`)
 * @returns Open offer extra for chunk 1
 */
export function createStreamOpenOfferExtra(
  config: StreamConfig,
  flow?: PaymentFlowName,
): StreamOpenOfferExtra {
  const includeRefillAt =
    config.refillAt !== undefined &&
    config.maxChunks !== 1 &&
    (!config.buffer || flow === "upfront");
  return {
    chunk: 1,
    ...(config.unit !== undefined ? { unit: config.unit } : {}),
    unitsPerChunk: config.unitsPerChunk,
    ...(config.maxChunks !== undefined ? { maxChunks: config.maxChunks } : {}),
    ...(includeRefillAt ? { refillAt: config.refillAt } : {}),
  };
}

/**
 * Refill deadline that can be pushed back by the time a chunk spent claimed.
 */
class RefillTimer {
  private deadline: number;
  private handle?: ReturnType<typeof setTimeout>;
  private cancelled = false;

  /**
   * Starts the timer.
   *
   * @param timeoutMs - Time until expiry
   * @param onExpire - Called at the deadline
   */
  constructor(
    timeoutMs: number,
    private readonly onExpire: () => void,
  ) {
    this.deadline = Date.now() + timeoutMs;
    this.arm();
  }

  /**
   * Pushes the deadline back.
   *
   * @param ms - Milliseconds to add
   */
  extend(ms: number): void {
    this.deadline += ms;
    this.arm();
  }

  /**
   * Stops the timer for good.
   */
  cancel(): void {
    this.cancelled = true;
    clearTimeout(this.handle);
  }

  /**
   * Schedules expiry at the current deadline.
   */
  private arm(): void {
    clearTimeout(this.handle);
    if (!this.cancelled) {
      this.handle = setTimeout(this.onExpire, Math.max(0, this.deadline - Date.now()));
    }
  }
}

/**
 * Server side of one metered stream: counts units, settles chunks per the resolved payment flow,
 * pauses at chunk boundaries for refills, and writes control messages to its sink.
 */
export class PaymentStreamController implements PaymentStream {
  readonly streamId: string;
  readonly signal: AbortSignal;
  private readonly lifecycle = new AbortController();
  private readonly config: ResolvedStreamConfig;
  private readonly buffering: boolean;
  private readonly ledger = { chunksPurchased: 0, unitsDelivered: 0, totalCharged: 0n };
  private state: PaymentStreamState;
  private pendingRefill?: PendingRefill;
  private earlySettlement?: EarlySettlement;
  private earlySettlementFailure?: StreamEndReason;
  private chunkDeadlineTimer?: ReturnType<typeof setTimeout>;
  private prefetchedChunk = 0;
  private disconnected = false;
  private stopping = false;
  private queue: Promise<unknown> = Promise.resolve();

  /**
   * Creates a controller in state `streaming` on chunk 1.
   *
   * @param context - Open context from the transport binding
   * @param sink - Transport output
   * @param registry - Stream registry
   */
  private constructor(
    private readonly context: StreamOpenContext,
    private readonly sink: StreamFrameSink,
    private readonly registry: StreamRegistry,
  ) {
    validateStreamConfig(context.streamConfig);
    this.streamId = createStreamId();
    this.signal = this.lifecycle.signal;
    this.config = resolveStreamConfig(context.streamConfig, context.paymentFlow);
    this.buffering = this.config.buffer && context.paymentFlow !== "upfront";
    this.state = {
      kind: "streaming",
      chunk: 1,
      unitsInChunk: 0,
      bufferedFrames: [],
      activePayment: {
        paymentPayload: context.initialPaymentPayload,
        requirements: context.initialRequirements,
        settledBeforeDelivery: context.beforeHandlerSettlement !== undefined,
      },
    };
  }

  /**
   * Opens a stream: registers it and, when chunk 1 settled before delivery, emits its receipt.
   *
   * @param context - Open context from the transport binding
   * @param sink - Transport output
   * @param registry - Stream registry shared with the refill path
   * @returns The open controller
   */
  static async open(
    context: StreamOpenContext,
    sink: StreamFrameSink,
    registry: StreamRegistry,
  ): Promise<PaymentStreamController> {
    const controller = new PaymentStreamController(context, sink, registry);
    await registry.register({
      id: controller.streamId,
      payer: context.payer,
      pinned: pinStreamTerms(context.initialRequirements),
      baseRequirements: context.baseRequirements,
      resourceInfo: context.resourceInfo,
      declaredExtensions: context.declaredExtensions,
    });
    if (context.beforeHandlerSettlement) {
      controller.recordPrepaidReceipt(
        1,
        context.beforeHandlerSettlement.result,
        context.initialRequirements,
      );
    }
    controller.armChunkDeadline(1, context.initialRequirements);
    return controller;
  }

  /**
   * Delivers one application event worth `units`. A send whose units cross a chunk boundary is
   * delivered once every chunk it spans is paid. Resolves without delivering after the stream ends.
   *
   * @param data - Event data; strings are sent as-is, other values as JSON
   * @param options - Units and event name
   * @param options.units - Non-negative integer units this event is worth
   * @param options.event - Application event name (default `message`)
   * @returns Resolves once delivered, buffered, or dropped after the stream ended
   */
  async send(data: unknown, options: { units: number; event?: string }): Promise<void> {
    const event = options.event ?? "message";
    if (event.startsWith(STREAM_CONTROL_EVENT_PREFIX)) {
      throw new TypeError(
        `[x402] Application events must not use the reserved "${STREAM_CONTROL_EVENT_PREFIX}" prefix: ${event}`,
      );
    }
    if (!Number.isSafeInteger(options.units) || options.units < 0) {
      throw new RangeError(`[x402] send() units must be a non-negative integer: ${options.units}`);
    }
    const frame: StreamFrame = {
      event,
      data: typeof data === "string" ? data : (JSON.stringify(data) ?? ""),
    };
    return this.runExclusive(async () => {
      try {
        await this.deliver(frame, options.units);
      } catch (error) {
        await this.finish("error");
        throw error;
      }
    });
  }

  /**
   * Settles the final chunk and ends the stream with reason `complete`.
   *
   * @returns The stream summary
   */
  end(): Promise<StreamEndEvent> {
    this.stopping = true;
    return this.runExclusive(async () => {
      const state = this.state;
      if (this.disconnected || state.kind === "ended") {
        return this.terminate(this.disconnected ? "client_closed" : "complete");
      }
      if (state.kind === "chunk_closed") {
        return this.finish("complete");
      }
      if (state.kind !== "streaming") {
        return this.terminate("complete");
      }
      const failure = await this.settleOrAwaitCurrentChunk(state, state.unitsInChunk);
      return this.finish(failure ?? "complete");
    });
  }

  /**
   * Ends the stream with reason `error`, settling units already delivered on settle-after flows.
   *
   * @returns The stream summary
   */
  fail(): Promise<StreamEndEvent> {
    this.stopping = true;
    return this.runExclusive(() => this.terminate("error"));
  }

  /**
   * Handles a client disconnect: aborts `signal`, settles delivered units on settle-after flows,
   * forfeits unused prepaid units on `upfront`, and ends with reason `client_closed`.
   *
   * @returns The stream summary
   */
  handleDisconnect(): Promise<StreamEndEvent> {
    this.disconnected = true;
    this.stopping = true;
    this.lifecycle.abort();
    return this.runExclusive(() => this.terminate("client_closed"));
  }

  /**
   * Runs an operation after every previously queued one.
   *
   * @param operation - Operation to serialize
   * @returns The operation's result
   */
  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * Accounts and delivers a frame, crossing chunk boundaries as needed.
   *
   * @param frame - Frame to deliver
   * @param units - Units the frame is worth
   */
  private async deliver(frame: StreamFrame, units: number): Promise<void> {
    let remaining = units;
    while (
      (this.state.kind === "streaming" || this.state.kind === "chunk_closed") &&
      !this.disconnected
    ) {
      if (this.earlySettlementFailure) {
        this.earlySettlement = undefined;
        await this.finish(this.earlySettlementFailure);
        return;
      }
      if (this.state.kind === "chunk_closed") {
        if (!(await this.requestNextChunk(this.state.chunk + 1))) {
          return;
        }
        continue;
      }
      const state = this.state;
      const room = this.config.unitsPerChunk - state.unitsInChunk;
      if (remaining <= room) {
        await this.accept(state, frame, remaining, units);
        return;
      }
      remaining -= room;
      this.state = { ...state, unitsInChunk: this.config.unitsPerChunk };
      if (!(await this.advanceChunk(this.state))) {
        return;
      }
    }
  }

  /**
   * Adds a frame to the current chunk and prefetches the next chunk when due.
   *
   * @param state - Current streaming state
   * @param frame - Frame to deliver or buffer
   * @param chunkUnits - Units the frame adds to this chunk
   * @param frameUnits - Units the whole frame is worth
   */
  private async accept(
    state: StreamingState,
    frame: StreamFrame,
    chunkUnits: number,
    frameUnits: number,
  ): Promise<void> {
    const unitsInChunk = state.unitsInChunk + chunkUnits;
    if (this.buffering) {
      state.bufferedFrames.push(frame);
    } else {
      this.write(frame.event, frame.data);
      this.ledger.unitsDelivered += frameUnits;
    }
    this.state = { ...state, unitsInChunk };
    const { refillAt } = this.config;
    const next = state.chunk + 1;
    if (
      refillAt !== undefined &&
      unitsInChunk >= refillAt &&
      this.prefetchedChunk < next &&
      this.canSell(next)
    ) {
      this.prefetchedChunk = next;
      const flow = this.context.paymentFlow;
      switch (flow) {
        case "upfront":
          this.pendingRefill = await this.offerRefill(next);
          break;
        case "authorization":
        case "escrow":
          this.earlySettlement = {
            chunk: state.chunk,
            done: this.runEarlySettleAndPrefetch(state, next),
          };
          break;
        default: {
          const exhaustive: never = flow;
          throw new Error(`[x402] Unhandled payment flow: ${String(exhaustive)}`);
        }
      }
    }
  }

  /**
   * Settles the current chunk in the background and immediately offers `next` once settled.
   *
   * @param state - Streaming state of the chunk being settled early
   * @param next - Next chunk number to offer once settlement succeeds
   * @returns Settlement failure reason, or undefined when settled
   */
  private async runEarlySettleAndPrefetch(
    state: StreamingState,
    next: number,
  ): Promise<StreamEndReason | undefined> {
    const failure = await this.closeChunk(state, this.config.unitsPerChunk);
    if (failure) {
      this.earlySettlementFailure = failure;
      return failure;
    }
    if (this.disconnected || this.stopping) {
      return undefined;
    }
    try {
      const pending = await this.offerRefill(next);
      if (pending) {
        this.pendingRefill = pending;
      }
    } catch {
      // Let advanceChunk() surface any offerRefill error at the chunk boundary.
    }
    return undefined;
  }

  /**
   * Awaits an in-flight early settlement for `state.chunk`, or settles it now.
   *
   * @param state - Streaming state of the current chunk
   * @param unitsToBill - Units to bill when settling now
   * @returns An end reason when settlement failed, otherwise undefined
   */
  private async settleOrAwaitCurrentChunk(
    state: StreamingState,
    unitsToBill: number,
  ): Promise<StreamEndReason | undefined> {
    const early = this.earlySettlement;
    if (early?.chunk === state.chunk) {
      this.earlySettlement = undefined;
      return early.done;
    }
    return this.closeChunk(state, unitsToBill);
  }

  /**
   * Closes the full chunk and waits for the next chunk's refill.
   *
   * @param state - Streaming state with a full chunk
   * @returns True when streaming continues on the next chunk
   */
  private async advanceChunk(state: StreamingState): Promise<boolean> {
    const failure = await this.settleOrAwaitCurrentChunk(state, this.config.unitsPerChunk);
    const next = state.chunk + 1;
    if (failure) {
      this.state = { kind: "awaiting_refill", chunk: next, attempts: 0 };
      await this.finish(failure);
      return false;
    }
    if (this.disconnected) {
      return false;
    }
    return this.requestNextChunk(next);
  }

  /**
   * Transitions to `awaiting_refill` for `next` and waits for the refill to resolve.
   *
   * @param next - Next chunk number to purchase
   * @returns True when streaming continues on `next`
   */
  private async requestNextChunk(next: number): Promise<boolean> {
    this.state = { kind: "awaiting_refill", chunk: next, attempts: 0 };
    if (!this.canSell(next)) {
      await this.finish("max_chunks");
      return false;
    }
    const pending = this.pendingRefill ?? (await this.offerRefill(next));
    if (!pending) {
      await this.finish("error");
      return false;
    }
    this.pendingRefill = pending;
    return this.resumeAfterRefill(pending, await this.awaitRefillAtBoundary(pending));
  }

  /**
   * Applies a refill result at a chunk boundary.
   *
   * @param pending - Refill that was awaited
   * @param result - Its result
   * @returns True when streaming continues
   */
  private async resumeAfterRefill(
    pending: PendingRefill,
    result: RefillLoopResult,
  ): Promise<boolean> {
    switch (result.kind) {
      case "granted":
        this.pendingRefill = undefined;
        this.state = {
          kind: "streaming",
          chunk: pending.chunk,
          unitsInChunk: 0,
          bufferedFrames: [],
          activePayment: {
            paymentPayload: result.paymentPayload,
            requirements: result.requirements,
            settledBeforeDelivery: result.settlement !== undefined,
          },
        };
        this.armChunkDeadline(pending.chunk, result.requirements);
        return true;
      case "failed":
        await this.finish("payment_failed");
        return false;
      case "unresolved":
        await this.finish("payment_unresolved");
        return false;
      case "aborted":
        if (pending.control.timedOut) {
          await this.finish("payment_timeout");
        }
        return false;
      default: {
        const exhaustive: never = result;
        return exhaustive;
      }
    }
  }

  /**
   * Builds the refill offer for `chunk`, pauses the registry, and starts listening for refills.
   *
   * @param chunk - Chunk to offer
   * @returns The pending refill, or undefined when the registry refused to pause
   */
  private async offerRefill(chunk: number): Promise<PendingRefill | undefined> {
    const offer = await buildRefillOffer(
      this.context.resourceServer,
      this.context,
      { id: this.streamId, chunk },
      this.context.transportContext,
    );
    const paused = await this.registry.pauseForRefill(
      this.streamId,
      chunk,
      offer,
      this.config.maxPausedPerPayer,
    );
    if (!paused) {
      return undefined;
    }
    const control: RefillControl = { abort: new AbortController(), timedOut: false };
    return { chunk, control, outcome: this.runRefillLoop(chunk, control, offer) };
  }

  /**
   * Emits the offer and each re-offer until the refill is granted, fails, or is aborted.
   *
   * @param chunk - Chunk being refilled
   * @param control - Abort and timer handles for this refill
   * @param firstOffer - Initial refill offer
   * @returns The terminal refill result
   */
  private async runRefillLoop(
    chunk: number,
    control: RefillControl,
    firstOffer: PaymentRequired,
  ): Promise<RefillLoopResult> {
    let offer = firstOffer;
    for (;;) {
      const waiting = this.registry.waitForRefill(this.streamId, chunk, control.abort.signal);
      this.writeControl(STREAM_CONTROL_EVENTS.paymentRequired, offer);
      const result = await waiting;
      if (result.kind !== "reoffer") {
        this.recordRefillReceipt(chunk, result);
        return result;
      }
      control.timer?.extend(result.pausedMs);
      if (this.state.kind === "awaiting_refill" && this.state.chunk === chunk) {
        this.state = { ...this.state, attempts: this.state.attempts + 1 };
      }
      offer = result.offer;
    }
  }

  /**
   * Waits at a chunk boundary with keepalives and the refill timer running.
   *
   * @param pending - Refill to wait for
   * @returns Its result, or `aborted` on timeout or disconnect
   */
  private async awaitRefillAtBoundary(pending: PendingRefill): Promise<RefillLoopResult> {
    const keepalive = setInterval(() => {
      if (!this.disconnected) {
        this.sink.writeKeepalive?.();
      }
    }, this.config.keepaliveIntervalMs);
    const timer = new RefillTimer(this.config.refillTimeoutMs, () => {
      void this.expireRefill(pending);
    });
    pending.control.timer = timer;
    try {
      return await raceAbort(pending.outcome, this.lifecycle.signal);
    } finally {
      clearInterval(keepalive);
      timer.cancel();
    }
  }

  /**
   * Ends the wait when the refill timer fires while the chunk is unclaimed.
   *
   * @param pending - Refill whose timer fired
   */
  private async expireRefill(pending: PendingRefill): Promise<void> {
    if (await this.registry.expireRefill(this.streamId, pending.chunk)) {
      pending.control.timedOut = true;
      pending.control.abort.abort();
    }
  }

  /**
   * Closes a chunk per the payment flow.
   *
   * @param state - Streaming state of the chunk
   * @param unitsToBill - Units to bill (delivered units on early termination)
   * @returns An end reason when settlement failed, otherwise undefined
   */
  private async closeChunk(
    state: StreamingState,
    unitsToBill: number,
  ): Promise<StreamEndReason | undefined> {
    this.clearChunkDeadline();
    const flow = this.context.paymentFlow;
    switch (flow) {
      case "upfront":
        return undefined;
      case "authorization":
      case "escrow":
        return this.settleChunk(state, unitsToBill);
      default: {
        const exhaustive: never = flow;
        return exhaustive;
      }
    }
  }

  /**
   * Arms a timer to close and settle an active settle-after chunk before its authorization expires.
   *
   * @param chunk - Active chunk number
   * @param requirements - Chunk payment requirements carrying `maxTimeoutSeconds`
   */
  private armChunkDeadline(chunk: number, requirements: PaymentRequirements): void {
    this.clearChunkDeadline();
    if (this.context.paymentFlow === "upfront") {
      return;
    }
    const delayMs = resolveChunkDeadlineMs(requirements, this.config.chunkDeadlineMs);
    if (delayMs === undefined) {
      return;
    }
    this.chunkDeadlineTimer = setTimeout(() => {
      void this.runExclusive(() => this.handleChunkDeadline(chunk)).catch(() => undefined);
    }, delayMs);
  }

  /**
   * Clears any pending settle-after chunk deadline timer.
   */
  private clearChunkDeadline(): void {
    clearTimeout(this.chunkDeadlineTimer);
    this.chunkDeadlineTimer = undefined;
  }

  /**
   * Closes and settles the active chunk early when delivery is too slow for its authorization
   * deadline, leaving the stream ready to request the next chunk on the next `send()` or finish
   * cleanly on `end()`.
   *
   * @param chunk - Chunk whose deadline fired
   */
  private async handleChunkDeadline(chunk: number): Promise<void> {
    if (
      this.disconnected ||
      this.stopping ||
      this.state.kind !== "streaming" ||
      this.state.chunk !== chunk ||
      this.earlySettlement?.chunk === chunk
    ) {
      return;
    }
    const failure = await this.closeChunk(this.state, this.state.unitsInChunk);
    if (failure) {
      await this.finish(failure);
      return;
    }
    if (
      !this.disconnected &&
      !this.stopping &&
      this.state.kind === "streaming" &&
      this.state.chunk === chunk
    ) {
      this.state = { kind: "chunk_closed", chunk };
    }
  }

  /**
   * Settles a settle-after chunk, flushing buffered frames on success and dropping them on failure.
   *
   * @param state - Streaming state of the chunk
   * @param unitsToBill - Units to bill
   * @returns An end reason when settlement failed, otherwise undefined
   */
  private async settleChunk(
    state: StreamingState,
    unitsToBill: number,
  ): Promise<StreamEndReason | undefined> {
    const payment = state.activePayment;
    if (unitsToBill === 0) {
      await cancelChunkPayment(
        this.context.resourceServer,
        payment,
        this.context.declaredExtensions,
        this.context.transportContext,
        "handler_failed",
        payment.settledBeforeDelivery,
      );
      return undefined;
    }
    const charge = this.chargeFor(payment.requirements, unitsToBill);
    const settlement = await settleChunkPayment(
      this.context.resourceServer,
      payment,
      this.context.declaredExtensions,
      this.context.transportContext,
      "after-handler",
      charge.overrides,
    );
    if (settlement.kind === "settled") {
      if (this.buffering) {
        state.bufferedFrames.forEach(frame => this.write(frame.event, frame.data));
        this.ledger.unitsDelivered += unitsToBill;
      }
      this.recordCharge(chargedAmountOf(settlement.response, charge.amount));
    }
    this.writePaymentResponse(state.chunk, charge.unitsCharged, settlement.response);
    return settlementEndReason(settlement.kind);
  }

  /**
   * Computes what a settle-after chunk bills.
   *
   * @param requirements - Chunk requirements
   * @param units - Units delivered in the chunk
   * @returns The charge: exact partial amount when the scheme supports overrides, else full
   */
  private chargeFor(requirements: PaymentRequirements, units: number): ChunkCharge {
    const { unitsPerChunk } = this.config;
    if (units >= unitsPerChunk || !this.context.supportsSettlementOverrides) {
      return { amount: requirements.amount, unitsCharged: unitsPerChunk };
    }
    const perChunk = BigInt(unitsPerChunk);
    const partial = (BigInt(requirements.amount) * BigInt(units) + perChunk - 1n) / perChunk;
    const amount = partial.toString();
    return { amount, unitsCharged: units, overrides: { amount } };
  }

  /**
   * Ends early, settling units the client already received on settle-after flows.
   *
   * @param reason - End reason
   * @returns The stream summary
   */
  private async terminate(reason: StreamEndReason): Promise<StreamEndEvent> {
    this.stopping = true;
    const state = this.state;
    if (state.kind === "streaming") {
      await this.settleOrAwaitCurrentChunk(state, this.buffering ? 0 : state.unitsInChunk);
    }
    return this.finish(reason);
  }

  /**
   * Closes the registry entry, resolves any in-flight refill, and emits `stream-end`.
   *
   * @param reason - End reason
   * @returns The stream summary
   */
  private async finish(reason: StreamEndReason): Promise<StreamEndEvent> {
    if (this.state.kind === "ended") {
      return this.state.summary;
    }
    this.clearChunkDeadline();
    await this.settleInFlightRefill();
    const summary: StreamEndEvent = {
      chunksPurchased: this.ledger.chunksPurchased,
      unitsDelivered: this.ledger.unitsDelivered,
      totalCharged: this.ledger.totalCharged.toString(),
      reason,
    };
    this.state = { kind: "ended", summary };
    this.writeControl(STREAM_CONTROL_EVENTS.streamEnd, summary);
    this.sink.close();
    this.lifecycle.abort();
    return summary;
  }

  /**
   * Waits for a refill already claimed when the stream ends; on `upfront` streams also briefly
   * drains an open `refillAt` offer so an in-flight refill settles and emits its receipt instead
   * of failing with `gone`. Cancels a granted settle-after refill that will never be delivered.
   * Unused `upfront` refills are forfeited.
   */
  private async settleInFlightRefill(): Promise<void> {
    const pending = this.pendingRefill;
    this.pendingRefill = undefined;
    if (
      pending &&
      this.context.paymentFlow === "upfront" &&
      !this.disconnected &&
      this.config.upfrontRefillDrainMs > 0
    ) {
      const drain = new AbortController();
      const onLifecycleAbort = (): void => drain.abort();
      this.lifecycle.signal.addEventListener("abort", onLifecycleAbort, { once: true });
      const timer = setTimeout(() => drain.abort(), this.config.upfrontRefillDrainMs);
      try {
        await raceAbort(pending.outcome, drain.signal);
      } finally {
        clearTimeout(timer);
        this.lifecycle.signal.removeEventListener("abort", onLifecycleAbort);
      }
    }
    const prior = await this.registry.close(this.streamId);
    if (!pending) {
      return;
    }
    if (prior?.kind !== "claimed") {
      pending.control.abort.abort();
    }
    const result = await pending.outcome;
    if (result.kind === "granted" && this.context.paymentFlow !== "upfront") {
      await cancelChunkPayment(
        this.context.resourceServer,
        result,
        this.context.declaredExtensions,
        this.context.transportContext,
        "handler_failed",
        result.settlement !== undefined,
      );
    }
  }

  /**
   * Records the receipt of a refill that reached a terminal result.
   *
   * @param chunk - Refilled chunk
   * @param result - Refill result
   */
  private recordRefillReceipt(chunk: number, result: RefillLoopResult): void {
    switch (result.kind) {
      case "granted":
        if (result.settlement) {
          this.recordPrepaidReceipt(chunk, result.settlement, result.requirements);
        }
        return;
      case "unresolved":
        this.writePaymentResponse(chunk, 0, result.settlement);
        return;
      case "failed":
      case "aborted":
        return;
      default: {
        const exhaustive: never = result;
        throw new Error(`[x402] Unhandled refill result: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /**
   * Records a before-delivery settle: an `upfront` charge or an `escrow` lock (zero units billed).
   *
   * @param chunk - Chunk the settle paid for
   * @param settlement - Settle response
   * @param requirements - Chunk requirements
   */
  private recordPrepaidReceipt(
    chunk: number,
    settlement: SettleResponse,
    requirements: PaymentRequirements,
  ): void {
    const charged = this.context.paymentFlow === "upfront";
    if (charged) {
      this.recordCharge(chargedAmountOf(settlement, requirements.amount));
    }
    this.writePaymentResponse(chunk, charged ? this.config.unitsPerChunk : 0, settlement);
  }

  /**
   * Adds a settled chunk charge to the ledger.
   *
   * @param amount - Atomic amount charged
   */
  private recordCharge(amount: string): void {
    this.ledger.totalCharged += BigInt(amount);
    this.ledger.chunksPurchased += 1;
  }

  /**
   * Whether `chunk` is within `maxChunks`.
   *
   * @param chunk - Chunk number
   * @returns True when the chunk may be sold
   */
  private canSell(chunk: number): boolean {
    return this.config.maxChunks === undefined || chunk <= this.config.maxChunks;
  }

  /**
   * Emits a `payment-response` control message without server-internal fields.
   *
   * @param chunk - Chunk the receipt is for
   * @param unitsCharged - Units billed
   * @param settlement - Settle response
   */
  private writePaymentResponse(
    chunk: number,
    unitsCharged: number,
    settlement: SettleResponse,
  ): void {
    const event: StreamPaymentResponseEvent = {
      chunk,
      unitsCharged,
      settlementResponse: toBuyerFacingSettlement(settlement),
    };
    this.writeControl(STREAM_CONTROL_EVENTS.paymentResponse, event);
  }

  /**
   * Emits a control message as JSON.
   *
   * @param event - Control event name
   * @param payload - Control payload
   */
  private writeControl(event: string, payload: unknown): void {
    this.write(event, JSON.stringify(payload));
  }

  /**
   * Writes a frame unless the client disconnected.
   *
   * @param event - Event name
   * @param data - Event data
   */
  private write(event: string, data: string): void {
    if (!this.disconnected) {
      this.sink.writeEvent(event, data);
    }
  }
}

/**
 * Applies defaults and drops options that do not apply to the payment flow.
 *
 * @param config - Validated stream configuration
 * @param flow - Resolved payment flow
 * @returns Resolved configuration
 */
function resolveStreamConfig(config: StreamConfig, flow: PaymentFlowName): ResolvedStreamConfig {
  return {
    unitsPerChunk: config.unitsPerChunk,
    maxChunks: config.maxChunks,
    refillTimeoutMs: (config.refillTimeoutSeconds ?? DEFAULT_REFILL_TIMEOUT_SECONDS) * 1000,
    buffer: config.buffer === true,
    refillAt:
      config.maxChunks !== 1 && (flow === "upfront" || !config.buffer)
        ? config.refillAt
        : undefined,
    maxPausedPerPayer: config.maxPausedPerPayer ?? DEFAULT_MAX_PAUSED_PER_PAYER,
    keepaliveIntervalMs: config.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
    chunkDeadlineMs:
      config.chunkDeadlineSeconds === undefined ? undefined : config.chunkDeadlineSeconds * 1000,
    upfrontRefillDrainMs: config.upfrontRefillDrainMs ?? DEFAULT_UPFRONT_REFILL_DRAIN_MS,
  };
}

/**
 * Computes how long a settle-after chunk may stay open before it must close and settle early.
 *
 * @param requirements - Chunk payment requirements
 * @param configuredMs - Optional explicit cap from `StreamConfig.chunkDeadlineSeconds`
 * @returns Milliseconds until early settle, or undefined when no deadline applies
 */
function resolveChunkDeadlineMs(
  requirements: PaymentRequirements,
  configuredMs: number | undefined,
): number | undefined {
  const { maxTimeoutSeconds } = requirements;
  let derivedMs: number | undefined;
  if (
    typeof maxTimeoutSeconds === "number" &&
    Number.isFinite(maxTimeoutSeconds) &&
    maxTimeoutSeconds > 0
  ) {
    const marginSeconds = Math.min(DEFAULT_CHUNK_SETTLE_MARGIN_SECONDS, maxTimeoutSeconds * 0.2);
    derivedMs = Math.max(1, Math.floor((maxTimeoutSeconds - marginSeconds) * 1000));
  }
  if (configuredMs === undefined) {
    return derivedMs;
  }
  return derivedMs === undefined ? configuredMs : Math.min(derivedMs, configuredMs);
}

/**
 * Reads what a settle response charged for the chunk. `extra.chargedAmount` wins because a
 * batch-settlement deposit reports the deposited amount in `amount`, not the request charge.
 * An empty `amount` (an offchain voucher charge) is not a charge, so it falls back.
 *
 * @param response - Settle response
 * @param fallback - Amount to bill when the response reports none
 * @returns Atomic amount charged
 */
function chargedAmountOf(response: SettleResponse, fallback: string): string {
  const reported = response.extra?.chargedAmount;
  if (typeof reported === "string" && reported !== "") {
    return reported;
  }
  return response.amount ? response.amount : fallback;
}

/**
 * Maps a chunk settlement to the end reason it forces.
 *
 * @param kind - Settlement classification
 * @returns End reason, or undefined when settled
 */
function settlementEndReason(kind: ChunkSettlement["kind"]): StreamEndReason | undefined {
  switch (kind) {
    case "settled":
      return undefined;
    case "failed":
      return "payment_failed";
    case "unresolved":
      return "payment_unresolved";
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

/**
 * Resolves with the promise's value, or `aborted` once the signal aborts.
 *
 * @param promise - Promise to race
 * @param signal - Abort signal
 * @returns The value or `aborted`
 */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof ABORTED> {
  if (signal.aborted) {
    return Promise.resolve(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Strips the server-internal facilitator sidechannel from a receipt.
 *
 * @param settlement - Settle response
 * @param settlement.extensionResponses - Server-internal field removed from the receipt
 * @returns Buyer-facing settle response
 */
function toBuyerFacingSettlement({
  extensionResponses: _,
  ...settlement
}: SettleResponse): SettleResponse {
  return settlement;
}

/**
 * Whether a value is a positive safe integer.
 *
 * @param value - Value to test
 * @returns True for positive integers
 */
function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Whether a value is a positive finite number.
 *
 * @param value - Value to test
 * @returns True for positive finite numbers
 */
function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Whether an optional value is absent or passes a check.
 *
 * @param value - Optional value
 * @param check - Check for a present value
 * @returns True when absent or valid
 */
function isOptional<T>(value: T | undefined, check: (value: T) => boolean): boolean {
  return value === undefined || check(value);
}
