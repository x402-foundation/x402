import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
} from "@x402/core/types";
import { isAddress, isAddressEqual, keccak256, toBytes } from "viem";
import { ErrSettlementPending } from "../../exact/facilitator/errors";
import * as Errors from "../errors";
import type { AuthorizerSigner, BatchSettlementDepositPayload, ChannelConfig } from "../types";
import {
  DelegatedAuthIdentityConflictError,
  type DelegatedAuthBinding,
  type DelegatedAuthStore,
} from "../storage/delegatedAuth";

const MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS = 16;

/** Facilitator step that requests a caller identity. */
export type DelegatedSettleStep = "deposit" | "refund" | "verify" | "voucher" | "claim";

/** Context passed to {@link ResolveCallerIdentity}. */
export interface DelegatedSettleContext {
  step: DelegatedSettleStep;
  channelId: string;
  network: Network;
  payer: string;
  amount: string;
  payload: PaymentPayload;
  requirements: PaymentRequirements;
  facilitatorContext?: FacilitatorContext;
}

/** Resolves a stable caller identity for a delegated verify or settle request. */
export type ResolveCallerIdentity = (context: DelegatedSettleContext) => string | Promise<string>;

/** Called when reverting a binding after a failed deposit fails. */
export type OnDelegatedAuthStorageError = (
  error: unknown,
  network: string,
  channelId: string,
) => void;

export interface DelegatedDepositBinding {
  store: DelegatedAuthStore;
  callerIdentity: string;
  onStorageError?: OnDelegatedAuthStorageError;
}

/**
 * Builds a failed {@link SettleResponse} for delegated-auth rejections.
 *
 * @param errorReason - Wire error code.
 * @param errorMessage - Human-readable error message.
 * @param network - CAIP-2 network identifier.
 * @param payer - Channel payer address.
 * @returns Failed settle response.
 */
function failedSettleResponse(
  errorReason: string,
  errorMessage: string,
  network: Network,
  payer: string,
): SettleResponse {
  return {
    success: false,
    errorReason,
    errorMessage,
    transaction: "",
    network,
    payer,
  };
}

/**
 * Returns whether the channel delegates `receiverAuthorizer` to this facilitator's signer.
 *
 * @param authorizerSigner - Facilitator's authorizer signer, if configured.
 * @param config - Channel configuration from the payload.
 * @returns `true` when `config.receiverAuthorizer` equals `authorizerSigner.address`.
 */
export function usesDelegatedAuthorizer(
  authorizerSigner: AuthorizerSigner | undefined,
  config: ChannelConfig,
): boolean {
  if (
    !authorizerSigner ||
    !isAddress(config.receiverAuthorizer) ||
    !isAddress(authorizerSigner.address)
  ) {
    return false;
  }
  return isAddressEqual(config.receiverAuthorizer, authorizerSigner.address);
}

/**
 * Resolves a delegated caller identity, failing closed when `requireIdentity` is true.
 *
 * @param resolve - Host-supplied caller identity resolver.
 * @param dctx - Context describing the verify/settle step.
 * @param requireIdentity - Whether an unresolved or empty identity must be rejected.
 * @returns Resolved identity (possibly empty when `!requireIdentity`) or an error reason.
 */
export async function resolveDelegatedCaller(
  resolve: ResolveCallerIdentity,
  dctx: DelegatedSettleContext,
  requireIdentity: boolean,
): Promise<{ identity: string } | { errorReason: string }> {
  try {
    const identity = await resolve(dctx);
    if (typeof identity === "string" && identity.length > 0) {
      return { identity };
    }
  } catch {}
  if (requireIdentity) {
    return { errorReason: Errors.ErrDelegatedSettleUnauthenticated };
  }
  return { identity: "" };
}

/**
 * Evaluates a fetched delegated binding against caller identity and strictness flags.
 *
 * @param binding - Fetched binding, if present.
 * @param identity - Resolved caller identity.
 * @param requireIdentity - Whether an empty identity must be rejected when unbound.
 * @param requireExisting - Whether a missing binding must be rejected.
 * @returns Error reason code if rejected, otherwise `undefined`.
 */
function validateDelegatedChannelBinding(
  binding: DelegatedAuthBinding | undefined,
  identity: string,
  requireIdentity: boolean,
  requireExisting: boolean,
): string | undefined {
  if (!binding) {
    if (requireExisting || (requireIdentity && !identity)) {
      return Errors.ErrDelegatedSettleUnauthenticated;
    }
    return undefined;
  }
  if (!identity || binding.callerIdentity !== identity) {
    return Errors.ErrDelegatedSettleUnauthenticated;
  }
  return undefined;
}

/**
 * Checks a caller identity against the stored delegated channel binding.
 *
 * @param store - Delegated auth store.
 * @param channelId - Channel identifier.
 * @param network - CAIP-2 network identifier.
 * @param identity - Resolved caller identity (may be empty when `!requireIdentity`).
 * @param requireIdentity - Whether an empty identity must be rejected when unbound.
 * @param requireExisting - Whether a missing binding must be rejected.
 * @returns Error reason code if rejected, otherwise `undefined`.
 */
export async function checkDelegatedChannelBinding(
  store: DelegatedAuthStore,
  channelId: string,
  network: string,
  identity: string,
  requireIdentity: boolean,
  requireExisting: boolean,
): Promise<string | undefined> {
  const { errorReason } = await checkDelegatedChannelBindingWithStatus(
    store,
    channelId,
    network,
    identity,
    requireIdentity,
    requireExisting,
  );
  return errorReason;
}

/**
 * Checks a caller identity against the stored delegated channel binding and reports
 * whether a binding row existed.
 *
 * @param store - Delegated auth store.
 * @param channelId - Channel identifier.
 * @param network - CAIP-2 network identifier.
 * @param identity - Resolved caller identity (may be empty when `!requireIdentity`).
 * @param requireIdentity - Whether an empty identity must be rejected when unbound.
 * @param requireExisting - Whether a missing binding must be rejected.
 * @returns Binding existence and optional error reason code.
 */
export async function checkDelegatedChannelBindingWithStatus(
  store: DelegatedAuthStore,
  channelId: string,
  network: string,
  identity: string,
  requireIdentity: boolean,
  requireExisting: boolean,
): Promise<{ hasBinding: boolean; errorReason?: string }> {
  let binding: DelegatedAuthBinding | undefined;
  try {
    binding = await store.get(channelId, network);
  } catch {
    return { hasBinding: false, errorReason: Errors.ErrVoucherStoreUnavailable };
  }
  return {
    hasBinding: binding !== undefined,
    errorReason: validateDelegatedChannelBinding(
      binding,
      identity,
      requireIdentity,
      requireExisting,
    ),
  };
}

/**
 * Checks multiple channel bindings using `store.getMany` when available, falling back
 * to bounded-concurrency `store.get` calls.
 *
 * @param store - Delegated auth store.
 * @param channelIds - Deduplicated channel identifiers to check.
 * @param network - CAIP-2 network identifier.
 * @param identity - Resolved caller identity.
 * @returns First error reason code if any check fails, otherwise `undefined`.
 */
export async function checkDelegatedChannelBindings(
  store: DelegatedAuthStore,
  channelIds: string[],
  network: string,
  identity: string,
): Promise<string | undefined> {
  if (channelIds.length === 0) {
    return undefined;
  }
  if (channelIds.length === 1) {
    return checkDelegatedChannelBinding(store, channelIds[0], network, identity, true, true);
  }
  if (typeof store.getMany === "function") {
    let bindings: Map<string, DelegatedAuthBinding>;
    try {
      bindings = await store.getMany(channelIds, network);
    } catch {
      return Errors.ErrVoucherStoreUnavailable;
    }
    let byLower = bindings;
    for (const key of bindings.keys()) {
      if (key !== key.toLowerCase()) {
        byLower = new Map<string, DelegatedAuthBinding>();
        for (const [bk, bv] of bindings.entries()) {
          byLower.set(bk.toLowerCase(), bv);
        }
        break;
      }
    }
    for (const channelId of channelIds) {
      const errReason = validateDelegatedChannelBinding(
        byLower.get(channelId.toLowerCase()),
        identity,
        true,
        true,
      );
      if (errReason) {
        return errReason;
      }
    }
    return undefined;
  }

  let nextIndex = 0;
  let firstErr: string | undefined;
  const workerCount = Math.min(MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS, channelIds.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (firstErr === undefined) {
        const idx = nextIndex++;
        if (idx >= channelIds.length) {
          return;
        }
        const errReason = await checkDelegatedChannelBinding(
          store,
          channelIds[idx],
          network,
          identity,
          true,
          true,
        );
        if (errReason && firstErr === undefined) {
          firstErr = errReason;
          return;
        }
      }
    }),
  );
  return firstErr;
}

/**
 * Resolves caller identity and checks it against the stored delegated channel binding.
 *
 * @param resolve - Host-supplied caller identity resolver.
 * @param store - Delegated auth store.
 * @param dctx - Context describing the verify/settle step.
 * @param requireIdentity - Whether an unresolved identity must be rejected.
 * @param requireExisting - Whether an unbound channel must be rejected.
 * @returns Error reason code if rejected, otherwise `undefined`.
 */
export async function checkDelegatedChannelCaller(
  resolve: ResolveCallerIdentity,
  store: DelegatedAuthStore,
  dctx: DelegatedSettleContext,
  requireIdentity: boolean,
  requireExisting: boolean,
): Promise<string | undefined> {
  const { errorReason } = await checkDelegatedChannelCallerWithStatus(
    resolve,
    store,
    dctx,
    requireIdentity,
    requireExisting,
  );
  return errorReason;
}

/**
 * Resolves caller identity, checks it against the stored delegated channel binding,
 * and reports whether a binding row existed.
 *
 * @param resolve - Host-supplied caller identity resolver.
 * @param store - Delegated auth store.
 * @param dctx - Context describing the verify/settle step.
 * @param requireIdentity - Whether an unresolved identity must be rejected.
 * @param requireExisting - Whether an unbound channel must be rejected.
 * @returns Binding existence and optional error reason code.
 */
export async function checkDelegatedChannelCallerWithStatus(
  resolve: ResolveCallerIdentity,
  store: DelegatedAuthStore,
  dctx: DelegatedSettleContext,
  requireIdentity: boolean,
  requireExisting: boolean,
): Promise<{ hasBinding: boolean; errorReason?: string }> {
  const resolved = await resolveDelegatedCaller(resolve, dctx, requireIdentity || requireExisting);
  if ("errorReason" in resolved) {
    return { hasBinding: false, errorReason: resolved.errorReason };
  }
  return checkDelegatedChannelBindingWithStatus(
    store,
    dctx.channelId,
    dctx.network,
    resolved.identity,
    requireIdentity,
    requireExisting,
  );
}

/**
 * Resolves the delegated deposit caller and constructs a {@link DelegatedDepositBinding}.
 * Empty identity or resolution failure fails closed.
 *
 * @param resolve - Host-supplied caller identity resolver.
 * @param store - Delegated auth store.
 * @param onStorageError - Optional callback for revert-bind errors.
 * @param payment - Payment payload envelope.
 * @param deposit - Parsed deposit payload.
 * @param requirements - Payment requirements.
 * @param facilitatorContext - Optional facilitator context.
 * @returns Delegated deposit binding or a failed {@link SettleResponse}.
 */
export async function resolveDepositDelegatedBinding(
  resolve: ResolveCallerIdentity,
  store: DelegatedAuthStore,
  onStorageError: OnDelegatedAuthStorageError | undefined,
  payment: PaymentPayload,
  deposit: BatchSettlementDepositPayload,
  requirements: PaymentRequirements,
  facilitatorContext?: FacilitatorContext,
): Promise<
  { ok: true; binding: DelegatedDepositBinding } | { ok: false; response: SettleResponse }
> {
  const payer = deposit.channelConfig.payer;
  const resolved = await resolveDelegatedCaller(
    resolve,
    {
      step: "deposit",
      channelId: deposit.voucher.channelId,
      network: requirements.network,
      payer,
      amount: deposit.deposit.amount,
      payload: payment,
      requirements,
      facilitatorContext,
    },
    true,
  );
  if ("errorReason" in resolved) {
    return {
      ok: false,
      response: failedSettleResponse(
        resolved.errorReason,
        "delegated deposit settle is unauthenticated",
        requirements.network,
        payer,
      ),
    };
  }
  return {
    ok: true,
    binding: { store, callerIdentity: resolved.identity, onStorageError },
  };
}

/**
 * Computes the deterministic open token for a deposit authorization cache key.
 * A reconcile call recomputes the same token from the same authorization.
 *
 * @param cacheKey - Deposit authorization signature cache key.
 * @returns Hex-encoded keccak256 open token.
 */
export function depositOpenToken(cacheKey: string): string {
  return keccak256(toBytes(`x402-open|${cacheKey}`));
}

/**
 * Writes the delegated auth binding before broadcasting a deposit.
 * Conflict and store errors fail closed.
 *
 * @param binding - Delegated deposit binding context.
 * @param openToken - Deterministic deposit open token.
 * @param channelId - Channel identifier.
 * @param network - CAIP-2 network identifier.
 * @param payer - Channel payer address.
 * @param receiver - Channel receiver address.
 * @returns Whether a new binding was created, or a failed {@link SettleResponse}.
 */
export async function bindDelegatedAuthForDeposit(
  binding: DelegatedDepositBinding,
  openToken: string,
  channelId: string,
  network: Network,
  payer: string,
  receiver: string,
): Promise<{ ok: true; created: boolean } | { ok: false; response: SettleResponse }> {
  try {
    const created = await binding.store.bind({
      channelId,
      network,
      callerIdentity: binding.callerIdentity,
      receiver,
      openToken,
    });
    return { ok: true, created };
  } catch (err) {
    if (err instanceof DelegatedAuthIdentityConflictError) {
      return {
        ok: false,
        response: failedSettleResponse(
          Errors.ErrDelegatedSettleUnauthenticated,
          "delegated deposit settle is unauthenticated",
          network,
          payer,
        ),
      };
    }
    return {
      ok: false,
      response: failedSettleResponse(
        Errors.ErrVoucherStoreUnavailable,
        `delegated auth bind failed: ${err instanceof Error ? err.message : String(err)}`,
        network,
        payer,
      ),
    };
  }
}

/**
 * Reverts a binding created by a deposit that definitively failed.
 * Errors are reported to `onStorageError` and never replace the deposit result.
 *
 * @param binding - Delegated deposit binding context.
 * @param channelId - Channel identifier.
 * @param network - CAIP-2 network identifier.
 * @param openToken - Deposit open token.
 */
export async function revertDelegatedBinding(
  binding: DelegatedDepositBinding,
  channelId: string,
  network: string,
  openToken: string,
): Promise<void> {
  try {
    await binding.store.revertBind(channelId, network, openToken);
  } catch (err) {
    binding.onStorageError?.(err, network, channelId);
  }
}

/**
 * Returns whether a failed deposit settle response indicates the transaction
 * may still have landed onchain (so its delegated binding must be kept).
 *
 * @param response - Failed settle response.
 * @returns `true` if the binding must be preserved.
 */
export function depositMayHaveLanded(response: SettleResponse): boolean {
  if (
    response.errorReason === ErrSettlementPending ||
    response.errorReason === Errors.ErrReceiptLogsUnavailable
  ) {
    return true;
  }
  return response.errorMessage?.includes("failed to persist for retry") ?? false;
}
