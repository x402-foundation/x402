import type { FacilitatorContext, Network, PaymentRequirements } from "@x402/core/types";

import type {
  PaymentChannelRecord,
  PaymentChannelStorage,
} from "../../payment-channels/storage";
import { BatchError } from "../errors";
import {
  delegatedIdentityForOpen,
  isDelegatedAuthorizer,
  resolveDelegatedIdentity,
} from "./bindingSource";
import type {
  BatchDelegatedReceiverAuth,
  BatchDelegatedSettleContext,
  BatchDelegatedSettleStep,
  PreparedClaim,
  ValidatedDeposit,
} from "./types";

const MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS = 16;

export interface DelegatedCallerGate {
  forVerify(
    payer: string,
    network: Network,
    context?: FacilitatorContext,
  ): (
    channelId: string,
    receiverAuthorizer: string,
    requireIfDelegated: boolean,
    skipIfNonDelegated?: boolean,
  ) => Promise<void>;
  checkDepositReplay(
    validated: ValidatedDeposit,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<void>;
  checkDepositSettle(
    validated: ValidatedDeposit,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<string | undefined>;
  checkClaims(
    prepared: readonly PreparedClaim[],
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<void>;
}

/**
 * Create a delegated caller gate bound to a facilitator's config and channel storage.
 *
 * @param delegated - Delegated receiver-authorizer config, when opted in
 * @param storage - Channel storage holding delegated caller bindings
 * @returns Bound caller-gate helpers
 */
export function createDelegatedCallerGate(
  delegated: BatchDelegatedReceiverAuth | undefined,
  storage: PaymentChannelStorage,
): DelegatedCallerGate {
  const resolveCaller = async (
    auth: BatchDelegatedReceiverAuth,
    ctx: BatchDelegatedSettleContext,
    requireIdentity: boolean,
  ): Promise<string> => {
    const identity = await resolveDelegatedIdentity(auth, ctx);
    if (!identity) {
      if (requireIdentity) {
        throw new Error(`${BatchError.DELEGATED_UNAUTHENTICATED}: caller identity is required`);
      }
      return "";
    }
    return identity;
  };

  const validateBinding = (
    record: PaymentChannelRecord | undefined,
    identity: string,
    requireIdentity: boolean,
    requireExisting: boolean,
  ): void => {
    const bound = record?.callerIdentity ?? "";
    if (bound) {
      if (identity && bound === identity) return;
      throw new Error(
        `${BatchError.DELEGATED_UNAUTHENTICATED}: caller identity does not match the channel binding`,
      );
    }
    if (requireExisting || (requireIdentity && !identity)) {
      throw new Error(
        `${BatchError.DELEGATED_UNAUTHENTICATED}: caller identity does not match the channel binding`,
      );
    }
  };

  const checkBinding = async (
    network: Network,
    channelId: string,
    identity: string,
    requireIdentity: boolean,
    requireExisting: boolean,
  ): Promise<void> => {
    const record = await storage.get(network, channelId);
    validateBinding(record, identity, requireIdentity, requireExisting);
  };

  const checkBindings = async (
    network: Network,
    channelIds: string[],
    identity: string,
  ): Promise<void> => {
    if (channelIds.length === 0) return;
    if (channelIds.length === 1) {
      await checkBinding(network, channelIds[0], identity, true, true);
      return;
    }
    if (typeof storage.getMany === "function") {
      const records = await storage.getMany(network, channelIds);
      for (const channelId of channelIds) {
        validateBinding(records.get(channelId), identity, true, true);
      }
      return;
    }

    let nextIndex = 0;
    let firstErr: unknown;
    let hasErr = false;
    const workerCount = Math.min(MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS, channelIds.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!hasErr) {
          const idx = nextIndex++;
          if (idx >= channelIds.length) return;
          try {
            await checkBinding(network, channelIds[idx], identity, true, true);
          } catch (err) {
            if (!hasErr) {
              hasErr = true;
              firstErr = err;
            }
            return;
          }
        }
      }),
    );
    if (hasErr) throw firstErr;
  };

  const checkStep = async (
    step: BatchDelegatedSettleStep,
    channelId: string,
    receiverAuthorizer: string,
    payer: string,
    network: Network,
    requireIfDelegated: boolean,
    skipIfNonDelegated: boolean,
    context?: FacilitatorContext,
  ): Promise<void> => {
    if (!delegated) return;
    const isDelegated = isDelegatedAuthorizer(delegated, receiverAuthorizer);
    if (skipIfNonDelegated && !isDelegated) return;
    const identity = await resolveCaller(
      delegated,
      {
        channelId,
        facilitatorContext: context,
        network,
        payer,
        step,
      },
      isDelegated,
    );
    const requireExisting = requireIfDelegated && isDelegated;
    await checkBinding(network, channelId, identity, isDelegated, requireExisting);
  };

  return {
    forVerify:
      (payer, network, context) =>
      (channelId, receiverAuthorizer, requireIfDelegated, skipIfNonDelegated = false) =>
        checkStep(
          "verify",
          channelId,
          receiverAuthorizer,
          payer,
          network,
          requireIfDelegated,
          skipIfNonDelegated,
          context,
        ),
    checkDepositReplay: (validated, requirements, context) =>
      checkStep(
        "deposit",
        validated.channelId,
        validated.terms.receiverAuthorizer,
        validated.payload.channelConfig.payer,
        requirements.network,
        true,
        false,
        context,
      ),
    checkDepositSettle: async (validated, requirements, context) => {
      if (validated.isTopUp) {
        await checkStep(
          "deposit",
          validated.channelId,
          validated.terms.receiverAuthorizer,
          validated.payload.channelConfig.payer,
          requirements.network,
          true,
          false,
          context,
        );
        return undefined;
      }
      return delegatedIdentityForOpen(
        delegated,
        validated.terms.receiverAuthorizer,
        validated.channelId,
        validated.payload.channelConfig.payer,
        requirements,
        context,
      );
    },
    checkClaims: async (prepared, requirements, context) => {
      if (!delegated || prepared.length === 0) return;
      const delegatedIds: string[] = [];
      const seen = new Set<string>();
      let firstDelegated: PreparedClaim | undefined;
      for (const item of prepared) {
        if (!isDelegatedAuthorizer(delegated, item.terms.receiverAuthorizer)) continue;
        if (!firstDelegated) firstDelegated = item;
        if (!seen.has(item.channelId)) {
          seen.add(item.channelId);
          delegatedIds.push(item.channelId);
        }
      }
      if (!firstDelegated) return;
      const identity = await resolveCaller(
        delegated,
        {
          channelId: firstDelegated.channelId,
          facilitatorContext: context,
          network: requirements.network,
          payer: firstDelegated.claim.channelConfig.payer,
          step: "claim",
        },
        true,
      );
      await checkBindings(requirements.network, delegatedIds, identity);
    },
  };
}
