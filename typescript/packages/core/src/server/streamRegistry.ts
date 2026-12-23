import type { Network } from "../types";
import type { SettleResponse } from "../types/facilitator";
import type { PaymentFlowName } from "../types/mechanisms";
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  ResourceInfo,
} from "../types/payments";

/** Refill payments a client may send for one chunk: the first offer plus one re-offer. */
export const MAX_REFILL_ATTEMPTS_PER_CHUNK = 2;

/** Concurrently paused streams allowed per payer when the stream config does not set a cap. */
export const DEFAULT_MAX_PAUSED_PER_PAYER = 10;

/** Format of `extra.stream.id`: opaque ASCII token (`[A-Za-z0-9_-]`, 22–128 chars). */
export const STREAM_ID_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

/**
 * Whether a string conforms to the `extra.stream.id` token format.
 *
 * @param id - Candidate stream ID
 * @returns True when `id` is 22–128 characters of `[A-Za-z0-9_-]`
 */
export function isValidStreamId(id: string): boolean {
  return STREAM_ID_PATTERN.test(id);
}

/** Terms every refill offer must preserve from the open. */
export type StreamPinnedTerms = {
  readonly scheme: string;
  readonly network: Network;
  readonly asset: string;
  readonly payTo: string;
  readonly amount: string;
  readonly paymentFlow: PaymentFlowName;
  readonly assetTransferMethod?: string;
};

/** Registry state of one stream. */
export type StreamRegistryState =
  | { readonly kind: "active"; readonly currentChunk: number }
  | {
      readonly kind: "waiting_refill";
      readonly expectedChunk: number;
      readonly attempts: number;
      readonly offer: PaymentRequired;
    }
  | {
      readonly kind: "claimed";
      readonly chunk: number;
      readonly attempts: number;
      /** Offer restored if the claim is released without a new one. */
      readonly offer: PaymentRequired;
    }
  | { readonly kind: "closed" };

/** Stream fields fixed at open. */
export interface StreamRegistration {
  readonly id: string;
  readonly payer?: string;
  readonly pinned: StreamPinnedTerms;
  /** Accepted option before scheme 402 enrichment; refill offers are rebuilt from it. */
  readonly baseRequirements: PaymentRequirements;
  readonly resourceInfo: ResourceInfo;
  readonly declaredExtensions?: Record<string, unknown>;
}

/** Registry snapshot of one stream. */
export interface StreamRegistryEntry extends StreamRegistration {
  readonly state: StreamRegistryState;
}

/** Entry returned by a successful {@link StreamRegistry.claimChunk}. */
export type ClaimedStreamEntry = StreamRegistryEntry & {
  readonly state: Extract<StreamRegistryState, { kind: "claimed" }>;
};

/** Result of {@link StreamRegistry.claimChunk}. */
export type StreamClaimResult =
  | { readonly kind: "claimed"; readonly entry: ClaimedStreamEntry }
  | { readonly kind: "gone" }
  | { readonly kind: "payer_mismatch" }
  | { readonly kind: "conflict" }
  | { readonly kind: "terms_mismatch" };

/** Refill result delivered from the worker that handled the refill to the worker holding the stream. */
export type StreamRefillResolution =
  | {
      readonly kind: "granted";
      readonly paymentPayload: PaymentPayload;
      readonly requirements: PaymentRequirements;
      /** Before-delivery settle receipt (`upfront` charge or `escrow` lock). */
      readonly settlement?: SettleResponse;
    }
  | {
      readonly kind: "reoffer";
      readonly offer: PaymentRequired;
      /** Time the chunk spent claimed; the refill timer does not run while claimed. */
      readonly pausedMs: number;
    }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "unresolved"; readonly settlement: SettleResponse };

/** Result of {@link StreamRegistry.waitForRefill}. */
export type StreamRefillWaitResult = StreamRefillResolution | { readonly kind: "aborted" };

/** Cross-worker message channel used to deliver {@link StreamRefillResolution}s. */
export interface StreamPubSubAdapter {
  /** Subscribes before returning; the returned function unsubscribes. */
  subscribe(channel: string, handler: (message: string) => void): () => void;
  publish(channel: string, message: string): void | Promise<void>;
}

/**
 * Stream state and refill coordination. State transitions must be atomic: two concurrent
 * {@link StreamRegistry.claimChunk} calls for one chunk must not both succeed.
 */
export interface StreamRegistry {
  /** Registers an open stream in state `active` on chunk 1. */
  register(registration: StreamRegistration): Promise<void>;
  get(id: string): Promise<StreamRegistryEntry | undefined>;
  /** `active -> waiting_refill`; false when not active or the payer's paused cap is reached. */
  pauseForRefill(
    id: string,
    chunk: number,
    offer: PaymentRequired,
    maxPausedPerPayer?: number,
  ): Promise<boolean>;
  /**
   * Checks, in order: open stream (else `gone`), payer (else `payer_mismatch`), next expected
   * chunk of a paused stream (else `conflict`), pinned terms (else `terms_mismatch`), then
   * compare-and-sets `waiting_refill -> claimed`. An `undefined` payer skips the payer check.
   */
  claimChunk(
    id: string,
    chunk: number,
    payer: string | undefined,
    accepted: PaymentRequirements,
  ): Promise<StreamClaimResult>;
  /** `claimed -> waiting_refill`; false once the chunk used {@link MAX_REFILL_ATTEMPTS_PER_CHUNK}. */
  releaseClaim(
    id: string,
    chunk: number,
    nextOffer?: PaymentRequired,
    options?: { readonly preserveAttempts?: boolean },
  ): Promise<boolean>;
  /** Closes a stream still waiting (unclaimed) for `chunk`; false if it was claimed or moved on. */
  expireRefill(id: string, chunk: number): Promise<boolean>;
  /** Closes the stream and returns its prior state. */
  close(id: string): Promise<StreamRegistryState | undefined>;
  /** Subscribes before returning so a resolution published after the call is never missed. */
  waitForRefill(id: string, chunk: number, signal: AbortSignal): Promise<StreamRefillWaitResult>;
  /** Applies the resolution's state transition and delivers it to the waiter. */
  resolveRefill(id: string, chunk: number, resolution: StreamRefillResolution): Promise<void>;
}

const ABORTED = { kind: "aborted" } as const;

const REFILL_RESOLUTION_KINDS: ReadonlySet<string> = new Set([
  "granted",
  "reoffer",
  "failed",
  "unresolved",
]);

/**
 * Pins the terms a stream's refill offers must preserve.
 *
 * @param requirements - Requirements the open was paid against
 * @returns Pinned terms; `paymentFlow` follows the wire rule (absent means `authorization`)
 */
export function pinStreamTerms(requirements: PaymentRequirements): StreamPinnedTerms {
  const assetTransferMethod = wireAssetTransferMethod(requirements);
  return {
    scheme: requirements.scheme,
    network: requirements.network,
    asset: requirements.asset,
    payTo: requirements.payTo,
    amount: requirements.amount,
    paymentFlow: wirePaymentFlow(requirements),
    ...(assetTransferMethod !== undefined ? { assetTransferMethod } : {}),
  };
}

/**
 * Whether requirements preserve a stream's pinned terms.
 *
 * @param pinned - Terms pinned at open
 * @param requirements - Offered or accepted requirements
 * @returns True when scheme, network, asset, payTo, amount, paymentFlow, and assetTransferMethod all match
 */
export function matchesStreamPinnedTerms(
  pinned: StreamPinnedTerms,
  requirements: PaymentRequirements,
): boolean {
  return (
    requirements.scheme === pinned.scheme &&
    requirements.network === pinned.network &&
    requirements.asset === pinned.asset &&
    requirements.payTo === pinned.payTo &&
    requirements.amount === pinned.amount &&
    wirePaymentFlow(requirements) === pinned.paymentFlow &&
    wireAssetTransferMethod(requirements) === pinned.assetTransferMethod
  );
}

/**
 * Mints a stream ID with 128 bits of entropy.
 *
 * @returns `ms_` followed by 32 lowercase hex characters
 */
export function createStreamId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `ms_${Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * In-process {@link StreamPubSubAdapter}.
 */
class LocalStreamPubSub implements StreamPubSubAdapter {
  private readonly handlers = new Map<string, Set<(message: string) => void>>();

  /**
   * Subscribes a handler to a channel.
   *
   * @param channel - Channel name
   * @param handler - Message handler
   * @returns Unsubscribe function
   */
  subscribe(channel: string, handler: (message: string) => void): () => void {
    const handlers = this.handlers.get(channel) ?? new Set();
    handlers.add(handler);
    this.handlers.set(channel, handlers);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this.handlers.delete(channel);
      }
    };
  }

  /**
   * Delivers a message to the channel's current subscribers.
   *
   * @param channel - Channel name
   * @param message - Serialized message
   */
  publish(channel: string, message: string): void {
    for (const handler of [...(this.handlers.get(channel) ?? [])]) {
      handler(message);
    }
  }
}

/**
 * Process-local {@link StreamRegistry}. Pass a shared {@link StreamPubSubAdapter} to deliver
 * refill resolutions across workers; stream state itself stays in this process, so multi-process
 * deployments need a registry backed by a shared store.
 */
export class InMemoryStreamRegistry implements StreamRegistry {
  private readonly entries = new Map<string, StreamRegistryEntry>();
  /**
   * Granted refills by pub/sub channel. Pub/sub delivers JSON, which would give the waiter a copy
   * of the payment payload. Schemes keep per-request state (for example a batch-settlement
   * `pendingId`) keyed by payload identity, so a same-process waiter takes the original object.
   */
  private readonly localGrants = new Map<
    string,
    Extract<StreamRefillResolution, { kind: "granted" }>
  >();
  private readonly pubsub: StreamPubSubAdapter;

  /**
   * Creates an in-memory registry.
   *
   * @param options - Registry options
   * @param options.pubsub - Channel for refill resolutions (defaults to in-process delivery)
   */
  constructor(options: { pubsub?: StreamPubSubAdapter } = {}) {
    this.pubsub = options.pubsub ?? new LocalStreamPubSub();
  }

  /**
   * Registers an open stream on chunk 1.
   *
   * @param registration - Stream fields fixed at open
   */
  async register(registration: StreamRegistration): Promise<void> {
    this.entries.set(registration.id, {
      ...registration,
      state: { kind: "active", currentChunk: 1 },
    });
  }

  /**
   * Reads a stream snapshot.
   *
   * @param id - Stream ID
   * @returns The entry, or undefined when unknown or closed
   */
  async get(id: string): Promise<StreamRegistryEntry | undefined> {
    return this.entries.get(id);
  }

  /**
   * Pauses an active stream for a refill of `chunk`.
   *
   * @param id - Stream ID
   * @param chunk - Chunk being offered
   * @param offer - Refill offer
   * @param maxPausedPerPayer - Paused stream cap for the stream's payer
   * @returns False when the stream is not active or the payer's cap is reached
   */
  async pauseForRefill(
    id: string,
    chunk: number,
    offer: PaymentRequired,
    maxPausedPerPayer = DEFAULT_MAX_PAUSED_PER_PAYER,
  ): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry?.state.kind !== "active") {
      return false;
    }
    if (entry.payer !== undefined && this.countPaused(entry.payer) >= maxPausedPerPayer) {
      return false;
    }
    this.entries.set(id, {
      ...entry,
      state: { kind: "waiting_refill", expectedChunk: chunk, attempts: 0, offer },
    });
    return true;
  }

  /**
   * Claims `(id, chunk)` for one refill attempt.
   *
   * @param id - Stream ID
   * @param chunk - Chunk the refill pays for
   * @param payer - Refill payer, or undefined when it is unknown before funds move
   * @param accepted - Requirements echoed by the client
   * @returns The claim result
   */
  async claimChunk(
    id: string,
    chunk: number,
    payer: string | undefined,
    accepted: PaymentRequirements,
  ): Promise<StreamClaimResult> {
    const entry = this.entries.get(id);
    if (!entry || entry.state.kind === "closed") {
      return { kind: "gone" };
    }
    if (payer !== undefined && !matchesStreamPayer(entry.payer, payer)) {
      return { kind: "payer_mismatch" };
    }
    const { state } = entry;
    if (state.kind !== "waiting_refill" || state.expectedChunk !== chunk) {
      return { kind: "conflict" };
    }
    if (!matchesStreamPinnedTerms(entry.pinned, accepted)) {
      return { kind: "terms_mismatch" };
    }
    const claimed: ClaimedStreamEntry = {
      ...entry,
      state: { kind: "claimed", chunk, attempts: state.attempts + 1, offer: state.offer },
    };
    this.entries.set(id, claimed);
    return { kind: "claimed", entry: claimed };
  }

  /**
   * Returns a claimed chunk to waiting so the client can pay a re-offer.
   *
   * @param id - Stream ID
   * @param chunk - Claimed chunk
   * @param nextOffer - Re-offer replacing the current offer
   * @param options - Release options
   * @param options.preserveAttempts - When true, restores the attempt count (e.g. third-party payer mismatch)
   * @returns False when not claimed for `chunk` or attempts are exhausted
   */
  async releaseClaim(
    id: string,
    chunk: number,
    nextOffer?: PaymentRequired,
    options?: { readonly preserveAttempts?: boolean },
  ): Promise<boolean> {
    const entry = this.entries.get(id);
    const state = entry?.state;
    if (
      !entry ||
      state?.kind !== "claimed" ||
      state.chunk !== chunk ||
      (!options?.preserveAttempts && state.attempts >= MAX_REFILL_ATTEMPTS_PER_CHUNK)
    ) {
      return false;
    }
    this.entries.set(id, {
      ...entry,
      state: {
        kind: "waiting_refill",
        expectedChunk: chunk,
        attempts: options?.preserveAttempts ? Math.max(0, state.attempts - 1) : state.attempts,
        offer: nextOffer ?? state.offer,
      },
    });
    return true;
  }

  /**
   * Closes a stream whose refill timer expired while unclaimed.
   *
   * @param id - Stream ID
   * @param chunk - Chunk being waited on
   * @returns True when the stream was closed
   */
  async expireRefill(id: string, chunk: number): Promise<boolean> {
    const state = this.entries.get(id)?.state;
    if (state?.kind !== "waiting_refill" || state.expectedChunk !== chunk) {
      return false;
    }
    this.entries.delete(id);
    return true;
  }

  /**
   * Closes a stream.
   *
   * @param id - Stream ID
   * @returns The state before closing, or undefined when unknown
   */
  async close(id: string): Promise<StreamRegistryState | undefined> {
    const state = this.entries.get(id)?.state;
    this.entries.delete(id);
    return state;
  }

  /**
   * Waits for the next resolution of a refill for `(id, chunk)`.
   *
   * @param id - Stream ID
   * @param chunk - Chunk being waited on
   * @param signal - Aborts the wait
   * @returns The resolution, or `aborted`
   */
  waitForRefill(id: string, chunk: number, signal: AbortSignal): Promise<StreamRefillWaitResult> {
    return new Promise(resolve => {
      if (signal.aborted) {
        resolve(ABORTED);
        return;
      }
      const channel = refillChannel(id, chunk);
      const settle = (result: StreamRefillWaitResult): void => {
        signal.removeEventListener("abort", onAbort);
        unsubscribe();
        resolve(result);
      };
      const onAbort = (): void => settle(ABORTED);
      const unsubscribe = this.pubsub.subscribe(channel, message => {
        const resolution = parseRefillResolution(message);
        if (!resolution) {
          return;
        }
        const local = resolution.kind === "granted" ? this.localGrants.get(channel) : undefined;
        this.localGrants.delete(channel);
        settle(local ?? resolution);
      });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Applies a refill resolution and delivers it to the stream's waiter.
   *
   * @param id - Stream ID
   * @param chunk - Refilled chunk
   * @param resolution - Refill result
   */
  async resolveRefill(
    id: string,
    chunk: number,
    resolution: StreamRefillResolution,
  ): Promise<void> {
    this.applyResolution(id, chunk, resolution);
    const channel = refillChannel(id, chunk);
    if (resolution.kind === "granted") {
      this.localGrants.set(channel, resolution);
    }
    try {
      await this.pubsub.publish(channel, JSON.stringify(resolution));
    } finally {
      // A waiter in this process consumed the grant while publish ran; drop it otherwise.
      if (this.localGrants.get(channel) === resolution) {
        this.localGrants.delete(channel);
      }
    }
  }

  /**
   * Transitions a claimed stream according to a refill resolution.
   *
   * @param id - Stream ID
   * @param chunk - Refilled chunk
   * @param resolution - Refill result
   */
  private applyResolution(id: string, chunk: number, resolution: StreamRefillResolution): void {
    const entry = this.entries.get(id);
    if (entry?.state.kind !== "claimed" || entry.state.chunk !== chunk) {
      return;
    }
    switch (resolution.kind) {
      case "granted":
        this.entries.set(id, { ...entry, state: { kind: "active", currentChunk: chunk } });
        return;
      case "failed":
      case "unresolved":
        this.entries.delete(id);
        return;
      case "reoffer":
        return;
      default: {
        const exhaustive: never = resolution;
        throw new Error(`[x402] Unhandled refill resolution: ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  /**
   * Counts a payer's paused streams.
   *
   * @param payer - Payer address
   * @returns Streams waiting for or verifying a refill
   */
  private countPaused(payer: string): number {
    let paused = 0;
    for (const entry of this.entries.values()) {
      const { kind } = entry.state;
      const isPaused = kind === "waiting_refill" || kind === "claimed";
      if (isPaused && entry.payer !== undefined && matchesStreamPayer(entry.payer, payer)) {
        paused += 1;
      }
    }
    return paused;
  }
}

/**
 * Parses a refill resolution message.
 *
 * @param message - Serialized resolution
 * @returns The resolution, or undefined when malformed
 */
function parseRefillResolution(message: string): StreamRefillResolution | undefined {
  try {
    const value: unknown = JSON.parse(message);
    return typeof value === "object" &&
      value !== null &&
      "kind" in value &&
      typeof value.kind === "string" &&
      REFILL_RESOLUTION_KINDS.has(value.kind)
      ? (value as StreamRefillResolution)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pub/sub channel for refills of one chunk.
 *
 * @param id - Stream ID
 * @param chunk - Chunk number
 * @returns Channel name
 */
function refillChannel(id: string, chunk: number): string {
  return `x402:stream:${id}:${chunk}`;
}

/**
 * Wire payment flow of requirements; absent means `authorization`.
 *
 * @param requirements - Payment requirements
 * @returns Payment flow name
 */
function wirePaymentFlow(requirements: PaymentRequirements): PaymentFlowName {
  const flow = requirements.extra?.paymentFlow;
  return typeof flow === "string" ? (flow as PaymentFlowName) : "authorization";
}

/**
 * Wire asset transfer method of requirements, when present.
 *
 * @param requirements - Payment requirements
 * @returns Asset transfer method name, or undefined when absent
 */
function wireAssetTransferMethod(requirements: PaymentRequirements): string | undefined {
  const method = requirements.extra?.assetTransferMethod;
  return typeof method === "string" ? method : undefined;
}

/**
 * Whether a refill payer matches the stream's bound payer. When the stream has a bound payer,
 * an absent refill payer does not match. Hex addresses compare case-insensitively.
 *
 * @param expected - Stream payer
 * @param actual - Refill payer
 * @returns True when they match or the stream has no bound payer
 */
export function matchesStreamPayer(
  expected: string | undefined,
  actual: string | undefined,
): boolean {
  return (
    expected === undefined || (actual !== undefined && payerKey(expected) === payerKey(actual))
  );
}

/**
 * Comparison key for a payer address.
 *
 * @param payer - Payer address
 * @returns Lowercased hex addresses; other addresses unchanged
 */
function payerKey(payer: string): string {
  return /^0x[0-9a-fA-F]+$/.test(payer) ? payer.toLowerCase() : payer;
}
