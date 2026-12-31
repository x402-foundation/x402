import { SettleError } from "../types/facilitator";
import type { SettleResponse, VerifyResponse } from "../types/facilitator";
import type { PaymentPayload, PaymentRequired, PaymentRequirements } from "../types/payments";
import type { StreamRefillOfferExtra } from "./paymentStream";
import {
  isValidStreamId,
  matchesStreamPayer,
  MAX_REFILL_ATTEMPTS_PER_CHUNK,
} from "./streamRegistry";
import type {
  ClaimedStreamEntry,
  StreamClaimResult,
  StreamRegistration,
  StreamRegistry,
  StreamRegistryEntry,
} from "./streamRegistry";
import { isAfterSettleAborted } from "./x402ResourceServer";
import type {
  SettlementOverrides,
  SettlePhase,
  VerifiedPaymentCancellationReason,
  x402ResourceServer,
} from "./x402ResourceServer";

const SETTLEMENT_PENDING_REASON = "settlement_pending";
const SETTLEMENT_UNRESOLVED_REASON = "settlement_unresolved";
const VERIFICATION_ERROR_REASON = "verification_error";
const REFILL_ERROR_REASON = "refill_error";

/** Outcome of a refill request, mapped to a transport response by the binding. */
export type StreamRefillOutcome =
  | { readonly kind: "granted" }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "unresolved" }
  | { readonly kind: "conflict" }
  | { readonly kind: "gone" };

/** Inputs to {@link handleStreamRefill}. */
export interface StreamRefillRequest {
  readonly registry: StreamRegistry;
  readonly resourceServer: x402ResourceServer;
  readonly paymentPayload: PaymentPayload;
  readonly transportContext?: unknown;
}

/** Settle result of one chunk payment. */
export type ChunkSettlement = {
  /** `unresolved`: funds may have moved but the outcome is unknown. */
  readonly kind: "settled" | "failed" | "unresolved";
  readonly response: SettleResponse;
};

/** A chunk payment and the server-side requirements it was accepted against. */
export type ChunkPayment = {
  readonly paymentPayload: PaymentPayload;
  readonly requirements: PaymentRequirements;
};

type RefillContext = {
  readonly request: StreamRefillRequest;
  readonly entry: StreamRegistryEntry;
  readonly target: StreamRefillOfferExtra;
  readonly requirements: PaymentRequirements;
};

/**
 * Reads the refill target from a payment payload's `accepted.extra.stream`.
 *
 * @param paymentPayload - Client payment payload
 * @returns Stream ID and chunk for an x402 v2 refill, or undefined
 */
export function parseStreamRefillTarget(
  paymentPayload: PaymentPayload,
): StreamRefillOfferExtra | undefined {
  return paymentPayload.x402Version === 2
    ? readStreamRefillExtra(paymentPayload.accepted)
    : undefined;
}

/**
 * Reads a refill offer's `extra.stream`.
 *
 * @param requirements - Offered or accepted requirements
 * @returns Stream ID and chunk (`>= 2`), or undefined when absent or not a refill
 */
export function readStreamRefillExtra(
  requirements: PaymentRequirements | undefined,
): StreamRefillOfferExtra | undefined {
  const stream: unknown = requirements?.extra?.stream;
  if (typeof stream !== "object" || stream === null || !("id" in stream) || !("chunk" in stream)) {
    return undefined;
  }
  const { id, chunk } = stream;
  return typeof id === "string" &&
    isValidStreamId(id) &&
    typeof chunk === "number" &&
    Number.isSafeInteger(chunk) &&
    chunk >= 2
    ? { id, chunk }
    : undefined;
}

/**
 * Processes a refill payment for a paused stream. Never invokes the application handler.
 *
 * Claims `(id, chunk)` atomically before calling `/verify` or `/settle` so concurrent refills do
 * not double-verify or double-settle, then enforces that the verified (`authorization`) or
 * settled (`upfront`/`escrow`) payer matches the stream's bound payer.
 *
 * @param request - Refill payment and the services that process it
 * @returns The refill outcome
 */
export async function handleStreamRefill(
  request: StreamRefillRequest,
): Promise<StreamRefillOutcome> {
  const { registry, resourceServer, paymentPayload } = request;
  const target = parseStreamRefillTarget(paymentPayload);
  if (!target) {
    return { kind: "gone" };
  }
  const entry = await registry.get(target.id);
  if (!entry || entry.state.kind === "closed") {
    return { kind: "gone" };
  }
  if (entry.state.kind !== "waiting_refill" || entry.state.expectedChunk !== target.chunk) {
    return { kind: "conflict" };
  }
  const requirements = resourceServer.findMatchingRequirements(
    entry.state.offer.accepts,
    paymentPayload,
  );
  if (!requirements) {
    return { kind: "rejected", reason: "terms_mismatch" };
  }
  const refill: RefillContext = { request, entry, target, requirements };
  switch (entry.pinned.paymentFlow) {
    case "authorization":
      return refillAfterVerify(refill);
    case "upfront":
    case "escrow":
      return refillBeforeDelivery(refill);
    default: {
      const exhaustive: never = entry.pinned.paymentFlow;
      return exhaustive;
    }
  }
}

/**
 * Builds a refill offer for `chunk` from the stream's pre-enrichment requirements.
 *
 * @param resourceServer - Resource server running scheme and extension enrichment
 * @param source - Stream offer inputs
 * @param target - Stream ID and chunk being offered
 * @param transportContext - Transport context for enrichment hooks
 * @param rejection - Reason and rejected payload, for a re-offer
 * @param rejection.error - Rejection reason set as the offer's `error`
 * @param rejection.paymentPayload - Rejected payload, for corrective scheme enrichment
 * @returns The refill `PaymentRequired`
 */
export async function buildRefillOffer(
  resourceServer: x402ResourceServer,
  source: Pick<StreamRegistration, "baseRequirements" | "resourceInfo" | "declaredExtensions">,
  target: StreamRefillOfferExtra,
  transportContext: unknown,
  rejection?: { readonly error: string; readonly paymentPayload: PaymentPayload },
): Promise<PaymentRequired> {
  const stream: StreamRefillOfferExtra = { id: target.id, chunk: target.chunk };
  const requirements: PaymentRequirements = {
    ...source.baseRequirements,
    extra: { ...source.baseRequirements.extra, stream },
  };
  return resourceServer.createPaymentRequiredResponse(
    [requirements],
    source.resourceInfo,
    rejection?.error,
    source.declaredExtensions,
    transportContext,
    rejection?.paymentPayload,
  );
}

/**
 * Settles one chunk payment and classifies the result. `settlement_pending`, an aborted
 * `afterSettle`, and thrown non-protocol errors (facilitator timeout or disconnect) are
 * unresolved because funds may have moved.
 *
 * @param resourceServer - Resource server running settle hooks and the facilitator call
 * @param payment - Payment to settle
 * @param declaredExtensions - Declared route extensions
 * @param transportContext - Transport context for settle hooks
 * @param phase - Settle phase
 * @param overrides - Partial settlement amount
 * @returns Classified settlement
 */
export async function settleChunkPayment(
  resourceServer: x402ResourceServer,
  payment: ChunkPayment,
  declaredExtensions: Record<string, unknown> | undefined,
  transportContext: unknown,
  phase: SettlePhase,
  overrides?: SettlementOverrides,
): Promise<ChunkSettlement> {
  try {
    const response = await resourceServer.settlePayment(
      payment.paymentPayload,
      payment.requirements,
      declaredExtensions,
      transportContext,
      overrides,
      phase,
    );
    if (response.success) {
      return { kind: "settled", response };
    }
    const unresolved =
      response.errorReason === SETTLEMENT_PENDING_REASON || isAfterSettleAborted(response);
    return { kind: unresolved ? "unresolved" : "failed", response };
  } catch (error) {
    if (error instanceof SettleError) {
      return {
        kind: error.errorReason === SETTLEMENT_PENDING_REASON ? "unresolved" : "failed",
        response: {
          success: false,
          errorReason: error.errorReason,
          errorMessage: error.errorMessage,
          payer: error.payer,
          transaction: error.transaction,
          network: error.network,
        },
      };
    }
    return {
      kind: "unresolved",
      response: {
        success: false,
        errorReason: SETTLEMENT_UNRESOLVED_REASON,
        transaction: "",
        network: payment.requirements.network,
      },
    };
  }
}

/**
 * Cancels a verified chunk payment that delivered nothing (releases holds, refunds escrow locks).
 *
 * @param resourceServer - Resource server dispatching the cancel
 * @param payment - Payment to cancel
 * @param declaredExtensions - Declared route extensions
 * @param transportContext - Transport context for cancel hooks
 * @param reason - Cancellation reason
 * @param settledBeforeDelivery - Whether a before-delivery settle already ran
 */
export async function cancelChunkPayment(
  resourceServer: x402ResourceServer,
  payment: ChunkPayment,
  declaredExtensions: Record<string, unknown> | undefined,
  transportContext: unknown,
  reason: VerifiedPaymentCancellationReason,
  settledBeforeDelivery: boolean,
): Promise<void> {
  await resourceServer
    .createPaymentCancellationDispatcher(
      payment.paymentPayload,
      payment.requirements,
      declaredExtensions,
      transportContext,
      settledBeforeDelivery ? ["before-handler"] : [],
    )
    .cancel({ reason });
}

/**
 * Claims, verifies, and grants an `authorization` refill; the controller settles it later.
 *
 * @param refill - Refill being processed
 * @returns The refill outcome
 */
async function refillAfterVerify(refill: RefillContext): Promise<StreamRefillOutcome> {
  const { request, entry, target, requirements } = refill;
  const claim = await request.registry.claimChunk(
    target.id,
    target.chunk,
    undefined,
    request.paymentPayload.accepted,
  );
  if (claim.kind !== "claimed") {
    return claimFailureOutcome(claim);
  }
  const claimedAt = Date.now();
  return failClaimOnError(refill, async () => {
    const verify = await verifyRefill(refill);
    if (
      (verify.isValid || verify.payer !== undefined) &&
      !matchesStreamPayer(entry.payer, verify.payer)
    ) {
      if (verify.isValid) {
        await cancelChunkPayment(
          request.resourceServer,
          { paymentPayload: request.paymentPayload, requirements },
          entry.declaredExtensions,
          request.transportContext,
          "after_verify_aborted",
          false,
        );
      }
      await request.registry.releaseClaim(target.id, target.chunk, undefined, {
        preserveAttempts: true,
      });
      return { kind: "rejected", reason: "payer_mismatch" };
    }
    if (!verify.isValid) {
      const reason = verify.invalidReason ?? "invalid_payment";
      return rejectClaimedRefill(refill, claim.entry, reason, claimedAt);
    }
    await request.registry.resolveRefill(target.id, target.chunk, {
      kind: "granted",
      paymentPayload: request.paymentPayload,
      requirements,
    });
    return { kind: "granted" };
  });
}

/**
 * Claims and settles an `upfront` or `escrow` refill before its chunk is delivered.
 *
 * @param refill - Refill being processed
 * @returns The refill outcome
 */
async function refillBeforeDelivery(refill: RefillContext): Promise<StreamRefillOutcome> {
  const { request, entry, target, requirements } = refill;
  const claim = await request.registry.claimChunk(
    target.id,
    target.chunk,
    undefined,
    request.paymentPayload.accepted,
  );
  if (claim.kind !== "claimed") {
    return claimFailureOutcome(claim);
  }
  const claimedAt = Date.now();
  return failClaimOnError(refill, async () => {
    const gate = await verifyRefill(refill);
    if (gate.payer !== undefined && !matchesStreamPayer(entry.payer, gate.payer)) {
      await request.registry.releaseClaim(target.id, target.chunk, undefined, {
        preserveAttempts: true,
      });
      return { kind: "rejected", reason: "payer_mismatch" };
    }
    if (!gate.isValid) {
      const reason = gate.invalidReason ?? "invalid_payment";
      return rejectClaimedRefill(refill, claim.entry, reason, claimedAt);
    }
    const settlement = await settleChunkPayment(
      request.resourceServer,
      { paymentPayload: request.paymentPayload, requirements },
      entry.declaredExtensions,
      request.transportContext,
      "before-handler",
    );
    switch (settlement.kind) {
      case "settled":
        if (!matchesStreamPayer(entry.payer, settlement.response.payer)) {
          await cancelChunkPayment(
            request.resourceServer,
            { paymentPayload: request.paymentPayload, requirements },
            entry.declaredExtensions,
            request.transportContext,
            "after_verify_aborted",
            true,
          );
          await request.registry.releaseClaim(target.id, target.chunk, undefined, {
            preserveAttempts: true,
          });
          return { kind: "rejected", reason: "payer_mismatch" };
        }
        await request.registry.resolveRefill(target.id, target.chunk, {
          kind: "granted",
          paymentPayload: request.paymentPayload,
          requirements,
          settlement: settlement.response,
        });
        return { kind: "granted" };
      case "unresolved":
        await request.registry.resolveRefill(target.id, target.chunk, {
          kind: "unresolved",
          settlement: settlement.response,
        });
        return { kind: "unresolved" };
      case "failed": {
        const reason = settlement.response.errorReason ?? "settlement_failed";
        return rejectClaimedRefill(refill, claim.entry, reason, claimedAt);
      }
      default: {
        const exhaustive: never = settlement.kind;
        return exhaustive;
      }
    }
  });
}

/**
 * Runs post-claim processing; on a throw, fails the stream so its controller is not left waiting
 * on a claim nobody will resolve.
 *
 * @param refill - Refill being processed
 * @param process - Post-claim processing
 * @returns The processing outcome
 */
async function failClaimOnError(
  refill: RefillContext,
  process: () => Promise<StreamRefillOutcome>,
): Promise<StreamRefillOutcome> {
  try {
    return await process();
  } catch (error) {
    const { registry } = refill.request;
    await registry.resolveRefill(refill.target.id, refill.target.chunk, {
      kind: "failed",
      reason: REFILL_ERROR_REASON,
    });
    throw error;
  }
}

/**
 * Runs verify for a refill; a thrown verify is a rejection before funds move.
 *
 * @param refill - Refill being processed
 * @returns The verify response
 */
async function verifyRefill(refill: RefillContext): Promise<VerifyResponse> {
  const { request, entry, requirements } = refill;
  try {
    return await request.resourceServer.verifyPayment(
      request.paymentPayload,
      requirements,
      entry.declaredExtensions,
      request.transportContext,
    );
  } catch {
    return { isValid: false, invalidReason: VERIFICATION_ERROR_REASON };
  }
}

/**
 * Re-offers the same chunk after a rejection before funds moved, or fails the stream once
 * attempts are exhausted.
 *
 * @param refill - Refill being processed
 * @param claimed - Entry as claimed by this refill
 * @param reason - Rejection reason, also set as the re-offer's `error`
 * @param claimedAt - When the claim started
 * @returns A `rejected` outcome
 */
async function rejectClaimedRefill(
  refill: RefillContext,
  claimed: ClaimedStreamEntry,
  reason: string,
  claimedAt: number,
): Promise<StreamRefillOutcome> {
  const { request, entry, target } = refill;
  if (claimed.state.attempts < MAX_REFILL_ATTEMPTS_PER_CHUNK) {
    const offer = await buildRefillOffer(
      request.resourceServer,
      entry,
      target,
      request.transportContext,
      { error: reason, paymentPayload: request.paymentPayload },
    );
    if (await request.registry.releaseClaim(target.id, target.chunk, offer)) {
      await request.registry.resolveRefill(target.id, target.chunk, {
        kind: "reoffer",
        offer,
        pausedMs: Date.now() - claimedAt,
      });
      return { kind: "rejected", reason };
    }
  }
  await request.registry.resolveRefill(target.id, target.chunk, { kind: "failed", reason });
  return { kind: "rejected", reason };
}

/**
 * Maps a failed claim to a refill outcome.
 *
 * @param claim - Claim result other than `claimed`
 * @returns The refill outcome
 */
function claimFailureOutcome(
  claim: Exclude<StreamClaimResult, { kind: "claimed" }>,
): StreamRefillOutcome {
  switch (claim.kind) {
    case "gone":
      return { kind: "gone" };
    case "conflict":
      return { kind: "conflict" };
    case "payer_mismatch":
    case "terms_mismatch":
      return { kind: "rejected", reason: claim.kind };
    default: {
      const exhaustive: never = claim;
      return exhaustive;
    }
  }
}
