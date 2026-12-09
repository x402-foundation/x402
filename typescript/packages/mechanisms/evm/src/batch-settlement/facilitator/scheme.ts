import {
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  FacilitatorContext,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { InMemoryPendingSettlementStore, PendingSettlementStore } from "@x402/core/facilitator";
import { BATCH_SETTLEMENT_SCHEME } from "../constants";
import {
  isBatchSettlementDepositPayload,
  isBatchSettlementVoucherPayload,
  isBatchSettlementClaimPayload,
  isBatchSettlementSettlePayload,
  isBatchSettlementRefundPayload,
  isBatchSettlementEnrichedRefundPayload,
} from "../types";
import type {
  AuthorizerSigner,
  BatchSettlementClaimPayload,
  BatchSettlementEnrichedRefundPayload,
  BatchSettlementFacilitatorEvmSigner,
  ChannelConfig,
} from "../types";
import { channelIdBindingError, computeChannelId } from "../utils";
import type { DelegatedAuthStore } from "../storage/delegatedAuth";
import { isVerifyExtraChannelOpen, verifyDeposit, settleDeposit } from "./deposit";
import { verifyVoucher } from "./voucher";
import { executeClaimWithSignature } from "./claim";
import { executeSettle } from "./settle";
import { executeRefundWithSignature } from "./refund";
import {
  checkDelegatedChannelBindings,
  checkDelegatedChannelCaller,
  checkDelegatedChannelCallerWithStatus,
  resolveDelegatedCaller,
  resolveDepositDelegatedBinding,
  usesDelegatedAuthorizer,
  type DelegatedDepositBinding,
  type OnDelegatedAuthStorageError,
  type ResolveCallerIdentity,
} from "./delegatedAuth";
import { resolveDataSuffix } from "../../shared/extensions";
import * as Errors from "../errors";

export interface BatchSettlementEvmSchemeConfig {
  /**
   * Allowlist of factory contract addresses (hex strings, case-insensitive) the facilitator
   * will call to deploy an undeployed (ERC-6492 counterfactual) smart wallet before an
   * ERC-3009 deposit. An empty or omitted list denies all factory deployment (feature
   * disabled by default).
   *
   * @default []
   */
  eip6492AllowedFactories?: string[];
  /**
   * Store for deposit and refund retries that already broadcast. Claim and settle ignore it.
   * Defaults to a fresh in-memory store on this instance; share one across replicas.
   */
  pendingSettlementStore?: PendingSettlementStore;
  /**
   * Declares that the host authenticates `/settle` callers out of band (for example in the
   * HTTP layer in front of this scheme) and only forwards a refund from the service that
   * created the channel. When `true`, the scheme advertises `delegatedRefund: true` in
   * `/supported` and signs a refund that carries no `refundAuthorizerSignature` with
   * `authorizerSigner`. This scheme performs no authentication itself unless
   * `resolveCallerIdentity` and `delegatedAuthStore` are also configured: setting
   * `delegatedRefund: true` alone lets any caller refund any channel that delegates to this
   * facilitator. Requires `authorizerSigner`.
   *
   * @default false
   */
  delegatedRefund?: boolean;
  /**
   * Resolves a stable caller identity for delegated verify and settle requests.
   * With an `authorizerSigner`, `/supported` advertises `delegatedRefund: true`.
   * Requires `delegatedAuthStore`.
   */
  resolveCallerIdentity?: ResolveCallerIdentity;
  /**
   * Durable store for `(channelId, network) -> callerIdentity` bindings written on deposit
   * and enforced on delegated verify, voucher, refund, top-up deposit, and claim steps.
   */
  delegatedAuthStore?: DelegatedAuthStore;
  /**
   * Called when reverting a delegated auth binding after a definitively failed deposit fails.
   * Must not replace the deposit error returned to the caller.
   */
  onStorageError?: OnDelegatedAuthStorageError;
}

/**
 * Facilitator-side implementation of the `batch-settlement` scheme for EVM networks.
 *
 * Routes incoming verify/settle requests to the appropriate handler based on payload
 * type (deposit, voucher, claim, settle, refund).
 */
export class BatchSettlementEvmScheme implements SchemeNetworkFacilitator {
  readonly scheme = BATCH_SETTLEMENT_SCHEME;
  readonly caipFamily = "eip155:*";
  private readonly config: {
    eip6492AllowedFactories: string[];
    delegatedRefund: boolean;
  };
  private readonly pendingStore: PendingSettlementStore;
  private readonly delegatedAuth?: {
    resolveCallerIdentity: ResolveCallerIdentity;
    store: DelegatedAuthStore;
    onStorageError?: OnDelegatedAuthStorageError;
  };

  /**
   * Creates a facilitator scheme for verifying and settling batch-settlement payments.
   *
   * @param signer - Facilitator EVM signer(s) used for tx submission and onchain reads. Its
   *   `waitForTransactionReceipt` must return the receipt `logs`.
   * @param authorizerSigner - Optional dedicated key that provides EIP-712 signatures for
   *   `claimWithSignature` / `refundWithSignature`. When provided, the facilitator advertises
   *   its address as `receiverAuthorizer` in `/supported` and signs a missing claim authorizer
   *   signature using this key when the server omits it. Refunds are not signed on the server's
   *   behalf unless `config.delegatedRefund` or `config.resolveCallerIdentity` is set.
   * @param config - Optional configuration (e.g. ERC-6492 factory allowlist, `delegatedRefund`,
   *   `resolveCallerIdentity` + `delegatedAuthStore`).
   */
  constructor(
    private readonly signer: BatchSettlementFacilitatorEvmSigner,
    private readonly authorizerSigner?: AuthorizerSigner,
    config?: BatchSettlementEvmSchemeConfig,
  ) {
    if (config?.delegatedRefund && !authorizerSigner) {
      throw new Error("BatchSettlementEvmScheme: delegatedRefund requires an authorizerSigner");
    }
    if (config?.resolveCallerIdentity && !config?.delegatedAuthStore) {
      throw new Error(
        "BatchSettlementEvmScheme: resolveCallerIdentity requires delegatedAuthStore",
      );
    }
    this.config = {
      eip6492AllowedFactories: config?.eip6492AllowedFactories ?? [],
      delegatedRefund: Boolean(
        authorizerSigner && (config?.delegatedRefund || config?.resolveCallerIdentity),
      ),
    };
    this.pendingStore = config?.pendingSettlementStore ?? new InMemoryPendingSettlementStore();
    if (config?.resolveCallerIdentity && config.delegatedAuthStore) {
      this.delegatedAuth = {
        resolveCallerIdentity: config.resolveCallerIdentity,
        store: config.delegatedAuthStore,
        onStorageError: config.onStorageError,
      };
    }
  }

  /**
   * Returns facilitator-specific extra fields to be merged into payment requirements.
   *
   * Exposes the configured `receiverAuthorizer` address so the server and client can
   * embed it in `ChannelConfig`. Returns `undefined` when no authorizer signer is
   * configured, signalling that servers must supply their own authorizer signatures.
   *
   * @param _ - Network identifier (unused).
   * @returns Extra fields containing `receiverAuthorizer` and `delegatedRefund`, or `undefined`.
   */
  getExtra(_: string): { receiverAuthorizer: `0x${string}`; delegatedRefund: boolean } | undefined {
    if (!this.authorizerSigner) {
      return undefined;
    }
    return {
      receiverAuthorizer: this.authorizerSigner.address,
      delegatedRefund: this.config.delegatedRefund,
    };
  }

  /**
   * Returns all facilitator signer addresses available for the given network.
   *
   * @param _ - Network identifier (unused).
   * @returns Array of hex addresses.
   */
  getSigners(_: string): `0x${string}`[] {
    return [...this.signer.getAddresses()];
  }

  /**
   * Verifies a payment payload (deposit, voucher, or refund) without executing settlement.
   *
   * @param payload - The x402 payment payload envelope.
   * @param requirements - Server payment requirements (scheme, network, asset, amount).
   * @param context - Optional facilitator extension context.
   * @param _ - Payment required extensions (unused; reserved for interface parity)
   * @returns A {@link VerifyResponse} indicating validity with payer and channel state in `extra`.
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
    _?: Record<string, unknown>,
  ): Promise<VerifyResponse> {
    const rawPayload = payload.payload;

    if (
      payload.accepted.scheme !== BATCH_SETTLEMENT_SCHEME ||
      requirements.scheme !== BATCH_SETTLEMENT_SCHEME
    ) {
      return { isValid: false, invalidReason: Errors.ErrInvalidScheme };
    }

    if (payload.accepted.network !== requirements.network) {
      return { isValid: false, invalidReason: Errors.ErrNetworkMismatch };
    }

    if (isBatchSettlementDepositPayload(rawPayload)) {
      const { hasBinding, errorReason: authErr } = await this.checkSelfManagedVerifyCaller(
        payload,
        rawPayload.channelConfig,
        rawPayload.voucher.channelId,
        rawPayload.deposit.amount,
        requirements,
        context,
        false,
      );
      if (authErr) {
        return { isValid: false, invalidReason: authErr, payer: rawPayload.channelConfig.payer };
      }
      const resp = await verifyDeposit(
        this.signer,
        payload,
        rawPayload,
        requirements,
        context,
        this.config.eip6492AllowedFactories,
      );
      if (
        resp.isValid &&
        this.delegatedAuth &&
        !hasBinding &&
        usesDelegatedAuthorizer(this.authorizerSigner, rawPayload.channelConfig) &&
        isVerifyExtraChannelOpen(resp.extra)
      ) {
        return {
          isValid: false,
          invalidReason: Errors.ErrDelegatedSettleUnauthenticated,
          payer: rawPayload.channelConfig.payer,
        };
      }
      return resp;
    }

    if (isBatchSettlementVoucherPayload(rawPayload)) {
      const { errorReason: authErr } = await this.checkSelfManagedVerifyCaller(
        payload,
        rawPayload.channelConfig,
        rawPayload.voucher.channelId,
        requirements.amount,
        requirements,
        context,
        true,
      );
      if (authErr) {
        return { isValid: false, invalidReason: authErr, payer: rawPayload.channelConfig.payer };
      }
      return verifyVoucher(this.signer, rawPayload, requirements, rawPayload.channelConfig);
    }

    if (isBatchSettlementRefundPayload(rawPayload)) {
      const { errorReason: authErr } = await this.checkSelfManagedVerifyCaller(
        payload,
        rawPayload.channelConfig,
        rawPayload.voucher.channelId,
        "",
        requirements,
        context,
        true,
      );
      if (authErr) {
        return { isValid: false, invalidReason: authErr, payer: rawPayload.channelConfig.payer };
      }
      return verifyVoucher(this.signer, rawPayload, requirements, rawPayload.channelConfig);
    }

    return { isValid: false, invalidReason: Errors.ErrInvalidPayloadType };
  }

  /**
   * Executes settlement for a payment payload.
   *
   * Dispatches to the correct handler based on payload settle action:
   * - `deposit` → onchain `deposit(config, amount, collector, collectorData)`
   * - `claim` → onchain `claimWithSignature(VoucherClaim[], bytes)`
   * - `settle` → onchain `settle(receiver, token)`
   * - `refund` → optional claim + onchain `refundWithSignature(config, amount, nonce, sig)`
   *
   * @param payload - The x402 payment payload envelope.
   * @param requirements - Server payment requirements.
   * @param context - Optional facilitator extension context.
   * @returns A {@link SettleResponse} with the transaction hash on success.
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const rawPayload = payload.payload;

    const dataSuffix = await resolveDataSuffix(context, {
      paymentPayload: payload,
      paymentRequirements: requirements,
    });

    if (isBatchSettlementDepositPayload(rawPayload)) {
      let delegatedBinding: DelegatedDepositBinding | undefined;
      if (this.delegatedAuth) {
        if (usesDelegatedAuthorizer(this.authorizerSigner, rawPayload.channelConfig)) {
          const resolved = await resolveDepositDelegatedBinding(
            this.delegatedAuth.resolveCallerIdentity,
            this.delegatedAuth.store,
            this.delegatedAuth.onStorageError,
            payload,
            rawPayload,
            requirements,
            context,
          );
          if (!resolved.ok) {
            return resolved.response;
          }
          delegatedBinding = resolved.binding;
        } else {
          const bindErr = channelIdBindingError(
            rawPayload.channelConfig,
            rawPayload.voucher.channelId,
            requirements.network,
          );
          if (bindErr) {
            return {
              success: false,
              errorReason: bindErr,
              errorMessage: "channelId does not match channelConfig",
              transaction: "",
              network: requirements.network,
              payer: rawPayload.channelConfig.payer,
            };
          }
          const authErr = await checkDelegatedChannelCaller(
            this.delegatedAuth.resolveCallerIdentity,
            this.delegatedAuth.store,
            {
              step: "deposit",
              channelId: rawPayload.voucher.channelId,
              network: requirements.network,
              payer: rawPayload.channelConfig.payer,
              amount: rawPayload.deposit.amount,
              payload,
              requirements,
              facilitatorContext: context,
            },
            false,
            false,
          );
          if (authErr) {
            return {
              success: false,
              errorReason: authErr,
              errorMessage: "delegated deposit settle is unauthenticated",
              transaction: "",
              network: requirements.network,
              payer: rawPayload.channelConfig.payer,
            };
          }
        }
      }
      return settleDeposit(
        this.signer,
        payload,
        rawPayload,
        requirements,
        context,
        dataSuffix,
        this.config.eip6492AllowedFactories,
        this.pendingStore,
        delegatedBinding,
      );
    }

    if (isBatchSettlementClaimPayload(rawPayload)) {
      const authErr = await this.checkClaimDelegatedCaller(
        payload,
        rawPayload,
        requirements,
        context,
      );
      if (authErr) {
        return {
          success: false,
          errorReason: authErr,
          transaction: "",
          network: requirements.network,
        };
      }
      return executeClaimWithSignature(
        this.signer,
        rawPayload,
        requirements,
        this.authorizerSigner,
        dataSuffix,
      );
    }

    if (isBatchSettlementEnrichedRefundPayload(rawPayload)) {
      if (this.delegatedAuth) {
        const consentErr = await this.checkSelfManagedRefundCaller(
          payload,
          rawPayload,
          requirements,
          context,
        );
        if (consentErr) {
          return {
            success: false,
            errorReason: consentErr,
            transaction: "",
            network: requirements.network,
          };
        }
      }
      if (this.delegatedAuth && rawPayload.claims.length > 0) {
        const claimAuthErr = await this.checkClaimDelegatedCaller(
          payload,
          {
            type: "claim",
            claims: rawPayload.claims,
            claimAuthorizerSignature: rawPayload.claimAuthorizerSignature,
          },
          requirements,
          context,
        );
        if (claimAuthErr) {
          return {
            success: false,
            errorReason: claimAuthErr,
            transaction: "",
            network: requirements.network,
          };
        }
      }
      return executeRefundWithSignature(
        this.signer,
        rawPayload,
        requirements,
        this.authorizerSigner,
        dataSuffix,
        this.config.delegatedRefund,
        this.pendingStore,
      );
    }

    if (isBatchSettlementSettlePayload(rawPayload)) {
      return executeSettle(this.signer, rawPayload, requirements, dataSuffix);
    }

    return {
      success: false,
      errorReason: Errors.ErrInvalidPayloadType,
      transaction: "",
      network: requirements.network,
    };
  }

  /**
   * Enforces delegated caller ownership during `/verify` when `resolveCallerIdentity` is configured.
   *
   * @param payload - Full payment payload envelope.
   * @param channelConfig - Channel configuration from the payload.
   * @param channelId - Channel identifier from the payload.
   * @param amount - Request or deposit amount string.
   * @param requirements - Payment requirements.
   * @param context - Optional facilitator context.
   * @param requireExisting - Whether an existing binding is required (true for voucher/refund, false for deposit).
   * @returns Error reason code if rejected, otherwise `undefined`.
   */
  private async checkSelfManagedVerifyCaller(
    payload: PaymentPayload,
    channelConfig: ChannelConfig,
    channelId: string,
    amount: string,
    requirements: PaymentRequirements,
    context: FacilitatorContext | undefined,
    requireExisting: boolean,
  ): Promise<{ hasBinding: boolean; errorReason?: string }> {
    if (!this.delegatedAuth) {
      return { hasBinding: false };
    }
    const isDelegated = usesDelegatedAuthorizer(this.authorizerSigner, channelConfig);
    if (requireExisting && !isDelegated) {
      return { hasBinding: false };
    }
    const bindErr = channelIdBindingError(channelConfig, channelId, requirements.network);
    if (bindErr) {
      return { hasBinding: false, errorReason: bindErr };
    }
    return checkDelegatedChannelCallerWithStatus(
      this.delegatedAuth.resolveCallerIdentity,
      this.delegatedAuth.store,
      {
        step: "verify",
        channelId,
        network: requirements.network,
        payer: channelConfig.payer,
        amount,
        payload,
        requirements,
        facilitatorContext: context,
      },
      isDelegated,
      requireExisting,
    );
  }

  /**
   * Enforces delegated caller ownership for every delegated or unsigned channel in a claim batch.
   *
   * @param payload - Full payment payload envelope.
   * @param claimPayload - Claim batch payload.
   * @param requirements - Payment requirements.
   * @param context - Optional facilitator context.
   * @returns Error reason code if rejected, otherwise `undefined`.
   */
  private async checkClaimDelegatedCaller(
    payload: PaymentPayload,
    claimPayload: BatchSettlementClaimPayload,
    requirements: PaymentRequirements,
    context: FacilitatorContext | undefined,
  ): Promise<string | undefined> {
    if (!this.delegatedAuth || claimPayload.claims.length === 0) {
      return undefined;
    }
    let uniqueChannels: Map<string, string> | undefined;
    let firstChecked: { channelId: `0x${string}`; payer: string; amount: string } | undefined;

    for (const claim of claimPayload.claims) {
      const requireExisting =
        !claimPayload.claimAuthorizerSignature ||
        usesDelegatedAuthorizer(this.authorizerSigner, claim.voucher.channel);
      if (!requireExisting) {
        continue;
      }
      let channelId: `0x${string}`;
      try {
        channelId = computeChannelId(claim.voucher.channel, requirements.network);
      } catch {
        return Errors.ErrInvalidPayloadType;
      }
      if (!firstChecked) {
        firstChecked = {
          channelId,
          payer: claim.voucher.channel.payer,
          amount: claim.totalClaimed,
        };
      }
      uniqueChannels ??= new Map<string, string>();
      const key = channelId.toLowerCase();
      if (!uniqueChannels.has(key)) {
        uniqueChannels.set(key, channelId);
      }
    }

    if (!firstChecked || !uniqueChannels) {
      return undefined;
    }

    const resolved = await resolveDelegatedCaller(
      this.delegatedAuth.resolveCallerIdentity,
      {
        step: "claim",
        channelId: firstChecked.channelId,
        network: requirements.network,
        payer: firstChecked.payer,
        amount: firstChecked.amount,
        payload,
        requirements,
        facilitatorContext: context,
      },
      true,
    );
    if ("errorReason" in resolved) {
      return resolved.errorReason;
    }

    return checkDelegatedChannelBindings(
      this.delegatedAuth.store,
      Array.from(uniqueChannels.values()),
      requirements.network,
      resolved.identity,
    );
  }

  /**
   * Enforces delegated caller ownership for an unsigned cooperative refund settle.
   *
   * @param payload - Full payment payload envelope.
   * @param raw - Enriched refund payload.
   * @param requirements - Payment requirements.
   * @param context - Optional facilitator context.
   * @returns Error reason code if rejected, otherwise `undefined`.
   */
  private async checkSelfManagedRefundCaller(
    payload: PaymentPayload,
    raw: BatchSettlementEnrichedRefundPayload,
    requirements: PaymentRequirements,
    context: FacilitatorContext | undefined,
  ): Promise<string | undefined> {
    if (!this.delegatedAuth) {
      return undefined;
    }
    const hasRefundSig = Boolean(raw.refundAuthorizerSignature);
    if (hasRefundSig && !usesDelegatedAuthorizer(this.authorizerSigner, raw.channelConfig)) {
      return undefined;
    }
    const bindErr = channelIdBindingError(
      raw.channelConfig,
      raw.voucher.channelId,
      requirements.network,
    );
    if (bindErr) {
      return bindErr;
    }
    const callerErr = await checkDelegatedChannelCaller(
      this.delegatedAuth.resolveCallerIdentity,
      this.delegatedAuth.store,
      {
        step: "refund",
        channelId: raw.voucher.channelId,
        network: requirements.network,
        payer: raw.channelConfig.payer,
        amount: raw.amount,
        payload,
        requirements,
        facilitatorContext: context,
      },
      true,
      true,
    );
    if (callerErr) {
      if (hasRefundSig || callerErr === Errors.ErrVoucherStoreUnavailable) {
        return callerErr;
      }
      return Errors.ErrRefundAuthorizerSignature;
    }
    return undefined;
  }
}
