import { encodePaymentResponseHeader } from ".";
import type { Money, SettleResponse } from "../types";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "../types/payments";
import { STREAM_CONTROL_EVENT_PREFIX, STREAM_CONTROL_EVENTS } from "../server/paymentStream";
import type { StreamEndEvent, StreamPaymentResponseEvent } from "../server/paymentStream";
import { readStreamRefillExtra } from "../server/streamRefill";
import {
  MAX_REFILL_ATTEMPTS_PER_CHUNK,
  matchesStreamPinnedTerms,
  pinStreamTerms,
} from "../server/streamRegistry";
import type { StreamPinnedTerms } from "../server/streamRegistry";
import type { CompletedSettlement } from "../server/x402ResourceServer";

/** Request header a client sends with the paid open request to opt in to metered streaming. */
export const PAYMENT_STREAM_HEADER = "PAYMENT-STREAM";

/** {@link PAYMENT_STREAM_HEADER} value for this version of the HTTP binding. */
export const PAYMENT_STREAM_VERSION = "v1";

/** SSE event name of the `payment-required` control message. */
export const SSE_EVENT_PAYMENT_REQUIRED = STREAM_CONTROL_EVENTS.paymentRequired;

/** SSE event name of the `payment-response` control message. */
export const SSE_EVENT_PAYMENT_RESPONSE = STREAM_CONTROL_EVENTS.paymentResponse;

/** SSE event name of the `stream-end` control message. */
export const SSE_EVENT_STREAM_END = STREAM_CONTROL_EVENTS.streamEnd;

/** SSE comment frame sent while a stream is paused for a refill. */
export const SSE_KEEPALIVE_FRAME = ": keepalive\n\n";

/** One dispatched Server-Sent Event. */
export type SSEEvent = {
  readonly event: string;
  readonly data: string;
  /** Last event ID, when the stream set one. */
  readonly id?: string;
};

/** A parsed SSE event, classified as application data or a protocol control message. */
export type ParsedStreamFrame =
  | { readonly kind: "application"; readonly event: SSEEvent }
  | { readonly kind: "payment_required"; readonly paymentRequired: PaymentRequired }
  | { readonly kind: "payment_response"; readonly paymentResponse: StreamPaymentResponseEvent }
  | { readonly kind: "stream_end"; readonly summary: StreamEndEvent }
  | { readonly kind: "unknown_control"; readonly event: SSEEvent };

/** Why a client stopped consuming a metered stream. */
export type PaymentStreamAbortReason =
  | "pinned_terms_changed"
  | "invalid_offer"
  | "too_many_attempts"
  | "max_chunks"
  | "max_total"
  | "malformed_control";

/**
 * Thrown by `x402HTTPClient.consumePaymentStream` and {@link parseSSEStream} when the client must stop
 * consuming a stream. Abandoning the byte stream closes the connection, which the server treats
 * as `client_closed`.
 */
export class PaymentStreamAbortError extends Error {
  readonly reason: PaymentStreamAbortReason;

  /**
   * Creates an abort error.
   *
   * @param reason - Abort reason
   * @param message - Detail
   */
  constructor(reason: PaymentStreamAbortReason, message: string) {
    super(`[x402] Payment stream aborted (${reason}): ${message}`);
    this.name = "PaymentStreamAbortError";
    this.reason = reason;
  }
}

/** Client spend limits for one stream. */
export interface PaymentStreamLimits {
  /** Maximum chunks to pay for, including chunk 1. */
  readonly maxChunks?: number;
  /**
   * Maximum total authorized across all chunks. A digits-only string is atomic units; other
   * strings and numbers are money in the asset's default denomination (for example `"$0.05"`).
   */
  readonly maxTotal?: Money;
}

/** Inputs to `x402HTTPClient.consumePaymentStream`. */
export interface ConsumePaymentStreamParams {
  /** Response body of the `200` open response. */
  readonly byteStream: AsyncIterable<Uint8Array>;
  /** Payload that paid for chunk 1. */
  readonly initialPayload: PaymentPayload;
  /** Requirements chunk 1 was paid against (defaults to `initialPayload.accepted`). */
  readonly initialRequirements?: PaymentRequirements;
  readonly options?: PaymentStreamLimits;
  /** Sends one refill; called once per payment and never retried. Errors are ignored. */
  readonly sendRefill: (paymentPayload: PaymentPayload) => Promise<unknown>;
  readonly onSummary?: (summary: StreamEndEvent) => void;
}

/** Client operations {@link runPaymentStream} needs. */
export interface PaymentStreamClient {
  readonly createPaymentPayload: (offer: PaymentRequired) => Promise<PaymentPayload>;
  readonly onPaymentOutcome: (
    paymentPayload: PaymentPayload,
    outcome: {
      readonly settleResponse?: SettleResponse;
      readonly paymentRequired?: PaymentRequired;
    },
  ) => Promise<void>;
  readonly resolveMaxTotal: (maxTotal: Money, requirements: PaymentRequirements) => bigint;
}

/**
 * Response headers for a metered SSE open response.
 *
 * @param beforeHandlerSettlement - Chunk 1 settle that ran before delivery (`upfront` or `escrow`)
 * @returns Headers, with `PAYMENT-RESPONSE` only when chunk 1 already settled
 */
export function createSSEStreamHeaders(
  beforeHandlerSettlement?: CompletedSettlement,
): Record<string, string> {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
    Connection: "keep-alive",
    ...(beforeHandlerSettlement
      ? { "PAYMENT-RESPONSE": encodePaymentResponseHeader(beforeHandlerSettlement.result) }
      : {}),
  };
}

/**
 * Formats one SSE frame. Frames never carry `id:` because metered streams are not resumable.
 *
 * @param event - Event name
 * @param data - Event data; line breaks become separate `data:` lines
 * @param options - Formatting options
 * @param options.allowControlEvent - Permit reserved `x402-*` names (protocol control messages only)
 * @returns The SSE frame, terminated by a blank line
 * @throws TypeError for empty or multi-line event names, or `x402-*` names without permission
 */
export function formatSSEEvent(
  event: string,
  data: string,
  options: { readonly allowControlEvent?: boolean } = {},
): string {
  if (!/^[^\r\n]+$/.test(event)) {
    throw new TypeError(`[x402] Invalid SSE event name: ${JSON.stringify(event)}`);
  }
  if (event.startsWith(STREAM_CONTROL_EVENT_PREFIX) && options.allowControlEvent !== true) {
    throw new TypeError(
      `[x402] SSE event names starting with "${STREAM_CONTROL_EVENT_PREFIX}" are reserved for protocol control messages: ${event}`,
    );
  }
  const dataLines = data.split(/\r\n|\r|\n/).map(line => `data: ${line}`);
  return `event: ${event}\n${dataLines.join("\n")}\n\n`;
}

/**
 * Whether a 402 offers metered streaming, judged by `accepts[].extra.stream` (never `mimeType`).
 *
 * @param paymentRequired - Payment required response
 * @returns True when any accepted option carries `extra.stream`
 */
export function isStreamingPaymentRequired(paymentRequired: PaymentRequired): boolean {
  return paymentRequired.accepts.some(requirements => isRecord(requirements.extra?.stream));
}

/**
 * Line-level WHATWG Server-Sent Events parser.
 */
class SSEEventParser {
  private buffer = "";
  private skipLeadingLF = false;
  private dataLines: string[] = [];
  private eventType = "";
  private lastEventId = "";

  /**
   * Feeds decoded text and returns the events it completes.
   *
   * @param text - Decoded text
   * @returns Dispatched events
   */
  feed(text: string): SSEEvent[] {
    if (text === "") {
      return [];
    }
    const input = this.skipLeadingLF && text.startsWith("\n") ? text.slice(1) : text;
    this.skipLeadingLF = false;
    const buffer = this.buffer + input;
    const events: SSEEvent[] = [];
    let lineStart = 0;
    for (let index = 0; index < buffer.length; index++) {
      const char = buffer[index];
      if (char !== "\n" && char !== "\r") {
        continue;
      }
      const line = buffer.slice(lineStart, index);
      if (char === "\r" && index + 1 === buffer.length) {
        this.skipLeadingLF = true;
      } else if (char === "\r" && buffer[index + 1] === "\n") {
        index++;
      }
      lineStart = index + 1;
      const event = this.processLine(line);
      if (event) {
        events.push(event);
      }
    }
    this.buffer = buffer.slice(lineStart);
    return events;
  }

  /**
   * Applies one line.
   *
   * @param line - Line without its terminator
   * @returns The event a blank line dispatches, if any
   */
  private processLine(line: string): SSEEvent | undefined {
    if (line === "") {
      return this.dispatch();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const rawValue = colon === -1 ? "" : line.slice(colon + 1);
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    switch (field) {
      case "event":
        this.eventType = value;
        break;
      case "data":
        this.dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\0")) {
          this.lastEventId = value;
        }
        break;
      default:
        break;
    }
    return undefined;
  }

  /**
   * Dispatches the buffered event.
   *
   * @returns The event, or undefined when no data was buffered
   */
  private dispatch(): SSEEvent | undefined {
    const { dataLines, eventType, lastEventId } = this;
    this.dataLines = [];
    this.eventType = "";
    if (dataLines.length === 0) {
      return undefined;
    }
    return {
      event: eventType === "" ? "message" : eventType,
      data: dataLines.join("\n"),
      ...(lastEventId !== "" ? { id: lastEventId } : {}),
    };
  }
}

/**
 * Parses a WHATWG Server-Sent Events byte stream into classified frames. Accepts LF, CR, and CRLF
 * line endings split anywhere across chunks; an incomplete event at end of stream is discarded.
 *
 * @param byteStream - Response body bytes (Fetch `ReadableStream` or Node `Readable`)
 * @yields Application events and protocol control messages
 * @throws PaymentStreamAbortError when a known control message carries an invalid payload
 */
export async function* parseSSEStream(
  byteStream: AsyncIterable<Uint8Array>,
): AsyncGenerator<ParsedStreamFrame> {
  const decoder = new TextDecoder();
  const parser = new SSEEventParser();
  for await (const bytes of byteStream) {
    for (const event of parser.feed(decoder.decode(bytes, { stream: true }))) {
      yield classifySSEEvent(event);
    }
  }
  for (const event of parser.feed(decoder.decode())) {
    yield classifySSEEvent(event);
  }
}

/**
 * Parses an SSE byte stream into per-chunk batches of classified frames, so {@link runPaymentStream}
 * can see a buffered `stream-end` before signing a `payment-required` frame from the same chunk.
 *
 * @param byteStream - Response body bytes
 * @yields Non-empty arrays of classified frames parsed from each chunk
 */
async function* parseSSEBatches(
  byteStream: AsyncIterable<Uint8Array>,
): AsyncGenerator<ParsedStreamFrame[]> {
  const decoder = new TextDecoder();
  const parser = new SSEEventParser();
  for await (const bytes of byteStream) {
    const events = parser.feed(decoder.decode(bytes, { stream: true }));
    if (events.length > 0) {
      yield events.map(classifySSEEvent);
    }
  }
  const trailing = parser.feed(decoder.decode());
  if (trailing.length > 0) {
    yield trailing.map(classifySSEEvent);
  }
}

/**
 * Consumes a metered stream: yields application events, pays each valid refill offer through
 * `sendRefill`, and reports every payment outcome to `client.onPaymentOutcome` (in-stream
 * receipts, same-chunk re-offers before signing the retry, and unreceipted payments if the
 * stream ends or disconnects before `payment-response` arrives).
 *
 * @param params - Stream and limits
 * @param client - Payload creation, outcome handling, and money conversion
 * @yields Application events
 * @throws PaymentStreamAbortError when an offer changes pinned terms, breaks chunk order, exceeds
 * the attempt cap, or exceeds a spend limit
 */
export async function* runPaymentStream(
  params: ConsumePaymentStreamParams,
  client: PaymentStreamClient,
): AsyncGenerator<SSEEvent> {
  const { initialPayload, sendRefill } = params;
  const requirements = params.initialRequirements ?? initialPayload.accepted;
  const pinned = pinStreamTerms(requirements);
  const receiptsPerChunk = pinned.paymentFlow === "escrow" ? 2 : 1;
  const maxTotal = params.options?.maxTotal;
  const guard = new RefillOfferGuard(
    pinned,
    params.options?.maxChunks,
    maxTotal === undefined ? undefined : client.resolveMaxTotal(maxTotal, requirements),
  );
  const unreceipted = new Map<
    number,
    { readonly payload: PaymentPayload; remainingReceipts: number }
  >([[1, { payload: initialPayload, remainingReceipts: receiptsPerChunk }]]);
  try {
    for await (const batch of parseSSEBatches(params.byteStream)) {
      const endsInBatch = batch.some(frame => frame.kind === "stream_end");
      for (const frame of batch) {
        switch (frame.kind) {
          case "application":
            yield frame.event;
            break;
          case "payment_required": {
            if (endsInBatch) {
              break;
            }
            const chunk = guard.accept(frame.paymentRequired);
            const previous = unreceipted.get(chunk);
            if (previous) {
              unreceipted.delete(chunk);
              await client.onPaymentOutcome(previous.payload, {
                paymentRequired: frame.paymentRequired,
              });
            }
            const payload = await client.createPaymentPayload(frame.paymentRequired);
            unreceipted.set(chunk, { payload, remainingReceipts: receiptsPerChunk });
            sendRefill(payload).catch(() => undefined);
            break;
          }
          case "payment_response": {
            const { chunk, settlementResponse } = frame.paymentResponse;
            const entry = unreceipted.get(chunk);
            if (entry) {
              entry.remainingReceipts -= 1;
              if (entry.remainingReceipts <= 0 || !settlementResponse.success) {
                unreceipted.delete(chunk);
              }
              await client.onPaymentOutcome(entry.payload, { settleResponse: settlementResponse });
            }
            break;
          }
          case "stream_end":
            if (frame.summary.reason === "complete" && pinned.paymentFlow === "escrow") {
              for (const [chunk, entry] of unreceipted) {
                if (entry.remainingReceipts < receiptsPerChunk) {
                  unreceipted.delete(chunk);
                }
              }
            }
            params.onSummary?.(frame.summary);
            return;
          case "unknown_control":
            break;
          default: {
            const exhaustive: never = frame;
            throw new Error(`[x402] Unhandled stream frame: ${JSON.stringify(exhaustive)}`);
          }
        }
      }
    }
  } finally {
    const remaining = [...unreceipted.values()].map(entry => entry.payload);
    unreceipted.clear();
    for (const payload of remaining) {
      try {
        await client.onPaymentOutcome(payload, {});
      } catch {
        // Never mask a stream error or abort, and still notify remaining unreceipted chunks.
      }
    }
  }
}

/**
 * Client-side checks on refill offers: pinned terms, chunk order, attempt cap, spend limits.
 */
class RefillOfferGuard {
  private streamId?: string;
  private offeredChunk = 1;
  private attempts = 0;

  /**
   * Creates a guard for one stream.
   *
   * @param pinned - Terms accepted at open
   * @param maxChunks - Chunk limit
   * @param maxTotal - Atomic spend limit
   */
  constructor(
    private readonly pinned: StreamPinnedTerms,
    private readonly maxChunks: number | undefined,
    private readonly maxTotal: bigint | undefined,
  ) {}

  /**
   * Validates an offer and records it.
   *
   * @param offer - Refill offer
   * @returns The chunk the offer is for
   */
  accept(offer: PaymentRequired): number {
    const { chunk } = this.readTarget(offer);
    if (chunk === this.offeredChunk + 1) {
      this.checkLimits(chunk);
      this.offeredChunk = chunk;
      this.attempts = 1;
      return chunk;
    }
    if (chunk !== this.offeredChunk || chunk < 2) {
      throw new PaymentStreamAbortError("invalid_offer", `unexpected chunk ${chunk}`);
    }
    if (this.attempts >= MAX_REFILL_ATTEMPTS_PER_CHUNK) {
      throw new PaymentStreamAbortError(
        "too_many_attempts",
        `chunk ${chunk} was offered more than ${MAX_REFILL_ATTEMPTS_PER_CHUNK} times`,
      );
    }
    this.attempts += 1;
    return chunk;
  }

  /**
   * Reads the stream ID and chunk shared by every accepted option.
   *
   * @param offer - Refill offer
   * @returns Stream ID and chunk
   */
  private readTarget(offer: PaymentRequired): { id: string; chunk: number } {
    const targets = offer.accepts.map(requirements => {
      if (!matchesStreamPinnedTerms(this.pinned, requirements)) {
        throw new PaymentStreamAbortError(
          "pinned_terms_changed",
          "refill offer changed scheme, network, asset, payTo, amount, paymentFlow, or assetTransferMethod",
        );
      }
      return readStreamRefillExtra(requirements);
    });
    const [first] = targets;
    if (
      offer.x402Version !== 2 ||
      !first ||
      targets.some(target => target?.id !== first.id || target.chunk !== first.chunk) ||
      (this.streamId ?? first.id) !== first.id
    ) {
      throw new PaymentStreamAbortError(
        "invalid_offer",
        "refill offer has an invalid extra.stream",
      );
    }
    this.streamId = first.id;
    return first;
  }

  /**
   * Enforces spend limits before paying for a new chunk.
   *
   * @param chunk - Chunk about to be paid
   */
  private checkLimits(chunk: number): void {
    if (this.maxChunks !== undefined && chunk > this.maxChunks) {
      throw new PaymentStreamAbortError("max_chunks", `chunk ${chunk} exceeds ${this.maxChunks}`);
    }
    if (this.maxTotal !== undefined && BigInt(this.pinned.amount) * BigInt(chunk) > this.maxTotal) {
      throw new PaymentStreamAbortError(
        "max_total",
        `chunk ${chunk} would exceed the ${this.maxTotal} atomic unit limit`,
      );
    }
  }
}

/**
 * Classifies an SSE event as application data or a control message.
 *
 * @param event - Dispatched event
 * @returns The classified frame
 */
function classifySSEEvent(event: SSEEvent): ParsedStreamFrame {
  switch (event.event) {
    case SSE_EVENT_PAYMENT_REQUIRED:
      return {
        kind: "payment_required",
        paymentRequired: parseControlPayload(event, isPaymentRequired),
      };
    case SSE_EVENT_PAYMENT_RESPONSE:
      return {
        kind: "payment_response",
        paymentResponse: parseControlPayload(event, isPaymentResponseEvent),
      };
    case SSE_EVENT_STREAM_END:
      return { kind: "stream_end", summary: parseControlPayload(event, isStreamEndEvent) };
    default:
      return event.event.startsWith(STREAM_CONTROL_EVENT_PREFIX)
        ? { kind: "unknown_control", event }
        : { kind: "application", event };
  }
}

/**
 * Parses and validates a control message's JSON data.
 *
 * @param event - Control event
 * @param isValid - Payload shape check
 * @returns The payload
 * @throws PaymentStreamAbortError when the data is not valid JSON of the expected shape
 */
function parseControlPayload<T>(event: SSEEvent, isValid: (value: unknown) => value is T): T {
  let value: unknown;
  try {
    value = JSON.parse(event.data);
  } catch {
    value = undefined;
  }
  if (!isValid(value)) {
    throw new PaymentStreamAbortError("malformed_control", `${event.event} has an invalid payload`);
  }
  return value;
}

/**
 * Shape check for a `payment-required` payload.
 *
 * @param value - Parsed JSON
 * @returns True for a PaymentRequired with object `accepts[]` entries
 */
function isPaymentRequired(value: unknown): value is PaymentRequired {
  return (
    isRecord(value) &&
    typeof value.x402Version === "number" &&
    Array.isArray(value.accepts) &&
    value.accepts.every(isRecord)
  );
}

/**
 * Shape check for a `payment-response` payload.
 *
 * @param value - Parsed JSON
 * @returns True for a StreamPaymentResponseEvent
 */
function isPaymentResponseEvent(value: unknown): value is StreamPaymentResponseEvent {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value.chunk) &&
    isNonNegativeInteger(value.unitsCharged) &&
    isRecord(value.settlementResponse) &&
    typeof value.settlementResponse.success === "boolean"
  );
}

/**
 * Shape check for a `stream-end` payload.
 *
 * @param value - Parsed JSON
 * @returns True for a StreamEndEvent
 */
function isStreamEndEvent(value: unknown): value is StreamEndEvent {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value.chunksPurchased) &&
    isNonNegativeInteger(value.unitsDelivered) &&
    typeof value.totalCharged === "string" &&
    typeof value.reason === "string"
  );
}

/**
 * Whether a value is a non-negative safe integer.
 *
 * @param value - Value to test
 * @returns True for non-negative integers
 */
function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Whether a value is a non-null, non-array object.
 *
 * @param value - Value to test
 * @returns True for plain records
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
