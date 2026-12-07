import type { FacilitatorContext, Network, PaymentRequirements } from "@x402/core/types";

import type { PaymentChannelStorage } from "../../payment-channels/storage";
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

  const checkBinding = async (
    network: Network,
    channelId: string,
    identity: string,
    requireIdentity: boolean,
    requireExisting: boolean,
  ): Promise<void> => {
    const record = await storage.get(network, channelId);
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
      const [first] = prepared;
      if (!delegated || !first) return;
      const isDelegated = isDelegatedAuthorizer(delegated, first.terms.receiverAuthorizer);
      const identity = await resolveCaller(
        delegated,
        {
          channelId: first.channelId,
          facilitatorContext: context,
          network: requirements.network,
          payer: first.claim.channelConfig.payer,
          step: "claim",
        },
        isDelegated,
      );
      const uniqueIds = [...new Set(prepared.map(item => item.channelId))];
      await Promise.all(
        uniqueIds.map(channelId =>
          checkBinding(requirements.network, channelId, identity, isDelegated, isDelegated),
        ),
      );
    },
  };
}
