import type { ExactTronPayload, FacilitatorTronSigner, TimePolicy } from "./types";
import { uint256 } from "./utils";

/** Validated finite timing policy shared by server and facilitator. */
export interface ResolvedTimePolicy {
  clockSkewSeconds: number;
  inclusionMarginSeconds: number;
  maxChainTimeAgeSeconds: number;
}
/**
 * Resolve conservative verifier defaults without relaxing the six-second floor.
 *
 * @param policy - Caller-supplied bounds.
 * @returns Validated time bounds.
 */
export function resolveTimePolicy(policy: TimePolicy): ResolvedTimePolicy {
  const resolved = {
    clockSkewSeconds: policy.clockSkewSeconds ?? 5,
    inclusionMarginSeconds: policy.inclusionMarginSeconds ?? 6,
    maxChainTimeAgeSeconds: policy.maxChainTimeAgeSeconds ?? 30,
  };
  if (
    Object.values(resolved).some(v => !Number.isSafeInteger(v) || v < 0) ||
    resolved.inclusionMarginSeconds < 6 ||
    resolved.maxChainTimeAgeSeconds === 0
  )
    throw new Error("Invalid TRON time policy");
  return resolved;
}
/**
 * Check time evidence and method-specific boundaries using B=0 for settlement.
 *
 * @param signer - Network-bound chain-time reader.
 * @param payload - Validated authorization.
 * @param policy - Finite uncertainty, freshness and inclusion bounds.
 * @param businessSeconds - Remaining resource execution and handoff budget.
 * @returns Failure reason, or undefined.
 */
export async function checkTime(
  signer: Pick<FacilitatorTronSigner, "getChainTime">,
  payload: ExactTronPayload,
  policy: ResolvedTimePolicy,
  businessSeconds = 0,
): Promise<string | undefined> {
  let t: number;
  try {
    const observation = await signer.getChainTime();
    const now = Date.now();
    const age = (now - observation.observedAt) / 1000;
    if (
      !Number.isFinite(observation.timestamp) ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > policy.maxChainTimeAgeSeconds ||
      Math.abs(now / 1000 - observation.timestamp) > policy.clockSkewSeconds
    )
      return "chain_time_unavailable";
    t = Math.floor(now / 1000);
  } catch {
    return "chain_time_unavailable";
  }
  const tip = "authorization" in payload;
  const lower = uint256(
    tip ? payload.authorization.validAfter : payload.permit2Authorization.witness.validAfter,
  );
  const expiry = uint256(
    tip ? payload.authorization.validBefore : payload.permit2Authorization.deadline,
  );
  const lowerBound = BigInt(t) - BigInt(policy.clockSkewSeconds);
  if (tip ? lower >= lowerBound : lower > lowerBound)
    return tip ? "invalid_exact_tron_payload_authorization_valid_after" : "permit2_not_yet_valid";
  if (tip ? expiry <= BigInt(t) : expiry < BigInt(t))
    return tip
      ? "invalid_exact_tron_payload_authorization_valid_before"
      : "permit2_deadline_expired";
  if (
    expiry <=
    BigInt(t) +
      BigInt(policy.clockSkewSeconds) +
      BigInt(businessSeconds) +
      BigInt(policy.inclusionMarginSeconds)
  )
    return "authorization_window_insufficient";
  return undefined;
}
