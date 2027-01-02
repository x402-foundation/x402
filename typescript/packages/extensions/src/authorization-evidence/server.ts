/**
 * Authorization Evidence Resource-Server Extension
 *
 * Factory wiring the extension into a resource server: PaymentRequired
 * responses gain a fresh signed challenge, and `onBeforeVerify` denies the
 * payment before facilitator verification unless the client presented
 * evidence that the configured External Verifier Contract verifier allows.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  PaymentRequiredContext,
  ResourceServerExtension,
  VerifyContext,
} from "@x402/core/types";
import { decideAuthorizationEvidence, createInMemoryNonceStore, denialReason } from "./verify";
import type { EvidenceChallenge } from "./verify";
import { AUTHORIZATION_EVIDENCE, DEFAULT_CHALLENGE_TTL_SECONDS } from "./types";
import type {
  AuthorizationEvidenceDeclaration,
  AuthorizationEvidenceServerOptions,
  PaymentBindingInputs,
  PaymentRequirementLike,
} from "./types";

/**
 * Default payment-side binding-input extraction (§19-style carriage seam).
 * Reads only what the payment actually presented: the payload scheme, the
 * scheme authorization `nonce` slot, and the sibling `payment-identifier`
 * extension's echoed `info.id`. Every field is included only when it is a
 * non-empty string; returns undefined when nothing is present. This
 * extension never derives or validates a binding — it carries inputs.
 *
 * @param paymentPayload - The presented x402 payment payload
 * @returns The binding inputs, or undefined when the payload carries none
 */
export function defaultExtractPaymentBinding(
  paymentPayload: unknown,
): PaymentBindingInputs | undefined {
  const p = paymentPayload as {
    accepted?: { scheme?: unknown };
    payload?: { authorization?: { nonce?: unknown } };
    extensions?: Record<string, { info?: { id?: unknown } } | undefined>;
  } | null;
  if (p === null || typeof p !== "object") return undefined;
  const out: PaymentBindingInputs = {};
  // v2 payloads carry the scheme on the echoed accepted requirement, not at
  // the top level; a stray top-level value is deliberately ignored.
  const scheme = p.accepted?.scheme;
  if (typeof scheme === "string" && scheme.length > 0) out.scheme = scheme;
  const slot = p.payload?.authorization?.nonce;
  if (typeof slot === "string" && slot.length > 0) out.binding_slot = slot;
  const id = p.extensions?.["payment-identifier"]?.info?.id;
  if (typeof id === "string" && id.length > 0) out.payment_id = id;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Marks one verification as already allowed by the beforeVerify gate. The
 * core builds a fresh context object for every `verifyPayment` call and
 * derives the afterVerify context from it by spreading, which copies
 * enumerable symbol keys. Keying on the payload or requirements objects
 * instead would outlive the call: a caller can verify the same objects
 * again, and the earlier allow must not carry over. If the mark is ever
 * lost, afterVerify runs the gate again and the burned challenge nonce
 * denies the payment: the failure direction is closed.
 */
const DECIDED = Symbol("authorization-evidence.decided");

/**
 * Record that the gate allowed the verification this context belongs to.
 *
 * @param context - The beforeVerify context of the current verification
 */
function markDecided(context: VerifyContext): void {
  try {
    (context as unknown as Record<symbol, unknown>)[DECIDED] = true;
  } catch {
    // A frozen context cannot carry the mark; afterVerify then re-runs the
    // gate and denies, which is the closed direction.
  }
}

/**
 * Report whether the gate already allowed the verification a context belongs to.
 *
 * @param context - An afterVerify context
 * @returns Whether beforeVerify allowed this same verification
 */
function wasDecided(context: VerifyContext): boolean {
  return (context as unknown as Record<symbol, unknown>)[DECIDED] === true;
}

/**
 * Read the protected resource's URL from a v2 payment payload, where
 * `resource` is a `ResourceInfo` object rather than a string.
 *
 * @param paymentPayload - The presented x402 payment payload
 * @returns The URL, or undefined when the payload carries no non-empty string URL
 */
function resourceUrlOf(paymentPayload: unknown): string | undefined {
  const resource = (paymentPayload as { resource?: unknown } | null)?.resource;
  if (resource === null || typeof resource !== "object") return undefined;
  const url = (resource as { url?: unknown }).url;
  return typeof url === "string" && url.length > 0 ? url : undefined;
}

/**
 * Create the authorization-evidence resource-server extension. Declaring the
 * extension on a route makes evidence mandatory there: v2 payments without a
 * valid presentation are aborted before facilitator verification, and v1
 * payments (which cannot carry extensions) are always aborted on declared
 * routes. When an earlier hook short-circuits verification, the same gate
 * runs after that hook's result instead, before the payment is accepted.
 *
 * @param options - Verifier, audience, and policy configuration
 * @returns The extension to pass to `registerExtension`
 */
export function createAuthorizationEvidenceResourceServerExtension(
  options: AuthorizationEvidenceServerOptions,
): ResourceServerExtension {
  if (typeof options.audience !== "string" || options.audience.length === 0) {
    throw new Error(`Invalid authorization-evidence audience: expected a non-empty string`);
  }
  if (!options.verifier || typeof options.verifier.verify !== "function") {
    throw new Error(`Invalid authorization-evidence verifier: expected a { verify } object`);
  }
  const challengeSecret = options.challengeSecret ?? randomBytes(32).toString("hex");
  const now = options.now ?? ((): number => Math.floor(Date.now() / 1000));
  const nonceStore = options.nonceStore ?? createInMemoryNonceStore(now);
  return {
    key: AUTHORIZATION_EVIDENCE,
    dynamicInfoFields: ["nonce", "expiresAt"],
    enrichPaymentRequiredResponse: async (declaration, _: PaymentRequiredContext) => {
      const decl = declaration as AuthorizationEvidenceDeclaration;
      const ttl = decl._options?.challengeTtlSeconds ?? DEFAULT_CHALLENGE_TTL_SECONDS;
      const expiresAt = now() + ttl;
      return {
        info: {
          ...decl.info,
          nonce: mintChallengeNonce(challengeSecret, expiresAt),
          expiresAt,
        },
        schema: decl.schema,
      };
    },
    hooks: {
      onBeforeVerify: async (_declaration, context) => {
        const directive = await decide(context);
        if (directive === undefined) {
          markDecided(context);
          return;
        }
        // A deny is returned as an invalid verification result rather than an
        // `abort`. Both stop before facilitator verification and report the
        // same reason, but an abort ends the phase with no further hooks,
        // while a skipped result still runs afterVerify. A scheme hook that
        // ran earlier in this phase and acquired state (EVM batch-settlement
        // takes its channel admission lock here) needs that call to release it.
        return { skip: true, result: { isValid: false, invalidReason: directive.reason } };
      },
      // An earlier beforeVerify hook can return `skip` (a scheme that verifies
      // locally, such as batch-settlement), which ends that phase before this
      // extension's hook runs. The afterVerify phase still runs on that path,
      // so the gate decides there unless beforeVerify already allowed this
      // same verification.
      onAfterVerify: async (_declaration, context) => {
        if (wasDecided(context)) return;
        if (!context.result.isValid) return;
        return decide(context);
      },
    },
  };

  /**
   * Run the evidence gate, converting any throw into a deny. The core logs
   * and ignores a throw from an afterVerify hook, so a throwing operator
   * callback, custom verifier, or nonce store must become an abort here.
   *
   * @param context - The verification context for this payment
   * @returns The hook directive: undefined to continue, or an abort
   */
  async function decide(context: VerifyContext): Promise<void | { abort: true; reason: string }> {
    try {
      return await gate(context);
    } catch {
      return { abort: true, reason: "authorization_evidence_denied: internal_error" };
    }
  }

  /**
   * Run the evidence gate for this verification.
   *
   * @param context - The verification context for this payment
   * @returns The hook directive: undefined to continue, or an abort
   */
  async function gate(context: VerifyContext): Promise<void | { abort: true; reason: string }> {
    // v1 payloads cannot carry extensions, so a declared route always
    // fails closed for them.
    if (context.paymentPayload.x402Version !== 2) {
      return { abort: true, reason: "authorization_evidence_required" };
    }
    const echoed = (
      context.paymentPayload.extensions as
        | Record<string, { info?: Record<string, unknown> } | undefined>
        | undefined
    )?.[AUTHORIZATION_EVIDENCE]?.info;
    const evidence = echoed?.evidence;
    const nonce = echoed?.nonce;
    if (typeof evidence !== "string" || evidence.length === 0 || typeof nonce !== "string") {
      return { abort: true, reason: "authorization_evidence_required" };
    }

    const challenge = validateChallengeNonce(challengeSecret, nonce, now());
    if (!challenge) {
      return { abort: true, reason: "authorization_evidence_denied: expired" };
    }

    const requirement = context.requirements as unknown as PaymentRequirementLike;
    const payment = (options.extractPaymentBinding ?? defaultExtractPaymentBinding)(
      context.paymentPayload,
    );
    const decision = await decideAuthorizationEvidence(
      evidence,
      requirement,
      challenge,
      resourceUrlOf(context.paymentPayload),
      options,
      nonceStore,
      payment,
    );
    if (decision.decision === "allow") return;
    return { abort: true, reason: denialReason(decision) };
  }
}

/**
 * Mint a stateless signed challenge nonce: `v0.<expiresAt>.<random>.<hmac>`.
 * The HMAC makes the expiry tamper-evident without server-side challenge
 * state; multi-instance deployments share `challengeSecret`.
 *
 * @param secret - The challenge-signing secret
 * @param expiresAt - Unix seconds after which the challenge is stale
 * @returns The encoded nonce
 */
export function mintChallengeNonce(secret: string, expiresAt: number): string {
  const random = randomBytes(16).toString("hex");
  const mac = createHmac("sha256", secret).update(`${expiresAt}.${random}`).digest("hex");
  return `v0.${expiresAt}.${random}.${mac}`;
}

/**
 * Validate a challenge nonce's signature and freshness.
 *
 * @param secret - The challenge-signing secret
 * @param nonce - The client-echoed nonce
 * @param nowUnix - Current unix seconds
 * @returns The decoded challenge, or undefined when invalid or stale
 */
export function validateChallengeNonce(
  secret: string,
  nonce: string,
  nowUnix: number,
): EvidenceChallenge | undefined {
  const parts = nonce.split(".");
  if (parts.length !== 4 || parts[0] !== "v0") return undefined;
  const expiresAt = Number(parts[1]);
  if (!Number.isInteger(expiresAt)) return undefined;
  // Compare the MAC as the exact text minted, not as decoded bytes: hex
  // decoding accepts other spellings of the same bytes (uppercase, trailing
  // characters), and each spelling would be a distinct key in the nonce
  // store, letting one challenge be presented more than once.
  const expected = Buffer.from(
    createHmac("sha256", secret).update(`${parts[1]}.${parts[2]}`).digest("hex"),
    "utf8",
  );
  const presented = Buffer.from(parts[3], "utf8");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return undefined;
  }
  if (nowUnix >= expiresAt) return undefined;
  return { nonce, expiresAt };
}
