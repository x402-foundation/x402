import type { FacilitatorContext, Network, PaymentRequirements } from "@x402/core/types";

import type { PaymentChannelRecord, PaymentChannelStorage } from "../../payment-channels/storage";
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
  ): (channelId: string, receiverAuthorizer: string, requireIfDelegated: boolean) => Promise<void>;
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

  interface DelegatedChannelBindingCheck {
    channelId: string;
    requireExisting: boolean;
  }

  const checkBindings = async (
    network: Network,
    checks: DelegatedChannelBindingCheck[],
    identity: string,
  ): Promise<void> => {
    if (checks.length === 0) return;
    if (checks.length === 1) {
      const c = checks[0]!;
      await checkBinding(network, c.channelId, identity, c.requireExisting, c.requireExisting);
      return;
    }
    if (typeof storage.getMany === "function") {
      const records = await storage.getMany(
        network,
        checks.map(c => c.channelId),
      );
      for (const c of checks) {
        validateBinding(records.get(c.channelId), identity, c.requireExisting, c.requireExisting);
      }
      return;
    }

    let nextIndex = 0;
    let firstErr: unknown;
    let hasErr = false;
    const workerCount = Math.min(MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS, checks.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!hasErr) {
          const idx = nextIndex++;
          if (idx >= checks.length) return;
          const c = checks[idx]!;
          try {
            await checkBinding(
              network,
              c.channelId,
              identity,
              c.requireExisting,
              c.requireExisting,
            );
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
    context?: FacilitatorContext,
  ): Promise<void> => {
    if (!delegated) return;
    const isDelegated = isDelegatedAuthorizer(delegated, receiverAuthorizer);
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
    forVerify: (payer, network, context) => (channelId, receiverAuthorizer, requireIfDelegated) =>
      checkStep(
        "verify",
        channelId,
        receiverAuthorizer,
        payer,
        network,
        requireIfDelegated,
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
          context,
        );
        return undefined;
      }
      const identity = await delegatedIdentityForOpen(
        delegated,
        validated.terms.receiverAuthorizer,
        validated.channelId,
        validated.payload.channelConfig.payer,
        requirements,
        context,
      );
      if (delegated) {
        const isDelegated = isDelegatedAuthorizer(delegated, validated.terms.receiverAuthorizer);
        await checkBinding(
          requirements.network,
          validated.channelId,
          identity ?? "",
          isDelegated,
          false,
        );
      }
      return identity;
    },
    checkClaims: async (prepared, requirements, context) => {
      if (!delegated || prepared.length === 0) return;
      const checks: DelegatedChannelBindingCheck[] = [];
      const seen = new Map<string, number>();
      let firstDelegated: PreparedClaim | undefined;
      for (const item of prepared) {
        const isDelegated = isDelegatedAuthorizer(delegated, item.terms.receiverAuthorizer);
        if (isDelegated && !firstDelegated) firstDelegated = item;
        const existingIdx = seen.get(item.channelId);
        if (existingIdx !== undefined) {
          checks[existingIdx]!.requireExisting =
            checks[existingIdx]!.requireExisting || isDelegated;
          continue;
        }
        seen.set(item.channelId, checks.length);
        checks.push({ channelId: item.channelId, requireExisting: isDelegated });
      }
      const first = firstDelegated ?? prepared[0]!;
      const identity = await resolveCaller(
        delegated,
        {
          channelId: first.channelId,
          facilitatorContext: context,
          network: requirements.network,
          payer: first.claim.channelConfig.payer,
          step: "claim",
        },
        firstDelegated !== undefined,
      );
      await checkBindings(requirements.network, checks, identity);
    },
  };
}
