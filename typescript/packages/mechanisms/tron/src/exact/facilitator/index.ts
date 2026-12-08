import type {
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import {
  authorizationStateABI,
  erc20AllowanceAbi,
  NETWORKS,
  nonceBitmapABI,
  transferWithAuthorizationABI,
} from "../../constants";
import type {
  ConfirmationPolicy,
  ExactTronPayload,
  FacilitatorTronSigner,
  TimePolicy,
  TransferMethod,
} from "../../types";
import { authorizationKey, buildSettlementCall, buildTypedData } from "../../typedData";
import {
  normalizeAddress,
  normalizeTxID,
  publicAddress,
  stableJSON,
  uint256,
  chainUint256,
  withinTimeout,
} from "../../utils";
import { validatePayment, verificationReason } from "../../validation";
import { checkTime, resolveTimePolicy, type ResolvedTimePolicy } from "../../time";
import type { SettlementRecord, SettlementStore } from "../../settlement";
import { evaluateReceipt } from "../../receipt";

export interface TronFacilitatorOptions extends TimePolicy {
  /** Required durable storage in production. The in-memory implementation is for development only. */
  store: SettlementStore;
  /** Defaults to SolidityNode solidification, not FullNode inclusion. */
  confirmationPolicy?: ConfirmationPolicy;
  receiptTimeoutMs?: number;
  broadcastTimeoutMs?: number;
  pollIntervalMs?: number;
  /** Only configure tokens with audited exact-amount transfer semantics. Defaults to known USDT/Permit2. */
  assets?: readonly { address: string; methods: readonly TransferMethod[] }[];
}
/** Reference exact facilitator with pre-submission identity and original-transaction recovery. */
export class ExactTronScheme implements SchemeNetworkFacilitator {
  readonly scheme = "exact";
  readonly caipFamily = "tron:*";
  private readonly policy: ResolvedTimePolicy;
  private readonly inflight = new Map<string, Promise<SettleResponse>>();
  private readonly confirmation: ConfirmationPolicy;
  private readonly timeout: number;
  private readonly interval: number;
  private readonly broadcastTimeout: number;
  /**
   * Configure a network-bound signer and shared durable settlement claims.
   *
   * @param signer - Trusted signing and node adapter.
   * @param options - Storage, confirmation and time policy.
   */
  constructor(
    private readonly signer: FacilitatorTronSigner,
    private readonly options: TronFacilitatorOptions,
  ) {
    if (!Object.hasOwn(NETWORKS, signer.network))
      throw new Error("invalid_exact_tron_network_mismatch");
    this.policy = resolveTimePolicy(options);
    this.confirmation = options.confirmationPolicy ?? "solidified";
    this.timeout = options.receiptTimeoutMs ?? 90000;
    this.interval = options.pollIntervalMs ?? 1000;
    this.broadcastTimeout = options.broadcastTimeoutMs ?? 10000;
    if (
      !["included", "solidified"].includes(this.confirmation) ||
      !Number.isSafeInteger(this.timeout) ||
      this.timeout < 0 ||
      !Number.isSafeInteger(this.interval) ||
      this.interval < 1 ||
      !Number.isSafeInteger(this.broadcastTimeout) ||
      this.broadcastTimeout < 1
    )
      throw new Error("Invalid receipt policy");
  }
  /**
   * Advertise only locally supported methods.
   *
   * @param network - Requested canonical network.
   * @returns Supported transfer methods, when bound to this network.
   */
  getExtra(network: string): Record<string, unknown> | undefined {
    return network === this.signer.network
      ? { supportedAssetTransferMethods: [...new Set(this.assets().flatMap(a => a.methods))] }
      : undefined;
  }
  /**
   * Return the submitting identities for the configured network.
   *
   * @param network - Requested network.
   * @returns Base58Check submitting addresses.
   */
  getSigners(network: string): string[] {
    return network === this.signer.network ? this.signer.getAddresses().map(publicAddress) : [];
  }
  /**
   * Validate terms, signature, chain time, account readiness and replay state.
   *
   * @param inputPayment - Client payment.
   * @param inputRequirements - Trusted server terms.
   * @returns Core verification response.
   */
  async verify(
    inputPayment: PaymentPayload,
    inputRequirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    let payer: string | undefined;
    try {
      const payment = structuredClone(inputPayment);
      const requirements = structuredClone(inputRequirements);
      const payload = validatePayment(payment, requirements);
      if (requirements.network !== this.signer.network)
        throw new Error("invalid_exact_tron_network_mismatch");
      const tip = "authorization" in payload;
      const from =
        "authorization" in payload ? payload.authorization.from : payload.permit2Authorization.from;
      payer = publicAddress(from);
      const method = tip ? "tip3009" : "permit2";
      if (
        !this.assets().some(
          a =>
            normalizeAddress(a.address, true) === normalizeAddress(requirements.asset) &&
            a.methods.includes(method),
        )
      )
        throw new Error("invalid_exact_tron_unsupported_asset_transfer_method");
      let verified = false;
      try {
        verified = await this.signer.verifyTypedData({
          ...buildTypedData(payload, requirements),
          address: from,
          signature: payload.signature,
        });
      } catch {
        throw new Error("invalid_exact_tron_payload_signature");
      }
      if (!verified) throw new Error("invalid_exact_tron_payload_signature");
      // The receipt contract forbids token debits from a submitting account.
      // Reject this configuration before it can move funds and then fail reconciliation.
      const submittingAccounts = this.signer.getAddresses();
      if (
        submittingAccounts.length === 0 ||
        submittingAccounts.some(address => normalizeAddress(address) === normalizeAddress(from))
      )
        throw new Error("facilitator_unavailable");
      const timing = await checkTime(this.signer, payload, this.policy);
      if (timing) throw new Error(timing);
      let ready = false;
      try {
        ready = await this.signer.isReady();
      } catch {
        throw new Error("facilitator_unavailable");
      }
      if (!ready) throw new Error("facilitator_unavailable");
      const stateFailure = await this.checkState(payload, requirements, payer);
      if (stateFailure) throw new Error(stateFailure);
      if (this.signer.simulateContract) {
        let simulation = "unavailable";
        try {
          simulation = await this.signer.simulateContract(
            buildSettlementCall(payload, requirements),
          );
        } catch {
          /* Mandatory state reads above succeeded. */
        }
        if (simulation === "reverted") throw new Error("simulation_reverted");
      }
      const finalTiming = await checkTime(this.signer, payload, this.policy);
      if (finalTiming) throw new Error(finalTiming);
      return { isValid: true, payer };
    } catch (error) {
      return {
        isValid: false,
        invalidReason: verificationReason(error),
        ...(payer ? { payer } : {}),
      };
    }
  }
  /**
   * Settle once per chain/contract/payer/nonce; retries reconcile original identity only.
   *
   * @param payment - Client payment.
   * @param requirements - Trusted terms.
   * @returns Confirmed outcome or pending with the original txID.
   */
  async settle(
    payment: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    // Snapshot before any asynchronous work so callers cannot alter a pending operation.
    const terms = structuredClone(requirements);
    const paymentCopy = structuredClone(payment);
    let payload: ExactTronPayload;
    try {
      payload = validatePayment(paymentCopy, terms);
      if (terms.network !== this.signer.network)
        throw new Error("invalid_exact_tron_network_mismatch");
      const address =
        "authorization" in payload ? payload.authorization.from : payload.permit2Authorization.from;
      let authenticated = false;
      try {
        authenticated = await this.signer.verifyTypedData({
          ...buildTypedData(payload, terms),
          address,
          signature: payload.signature,
        });
      } catch {
        /* An unverified request cannot access a prior outcome. */
      }
      if (authenticated !== true) throw new Error("invalid_exact_tron_payload_signature");
    } catch (error) {
      return {
        success: false,
        network: this.signer.network as PaymentRequirements["network"],
        transaction: "",
        errorReason: verificationReason(error, "unexpected_settle_error"),
      };
    }
    const key = authorizationKey(payload, terms);
    const fingerprint = stableJSON([buildTypedData(payload, terms), terms]);
    const existing = this.inflight.get(key);
    if (existing) {
      await existing;
      return this.settle(paymentCopy, terms);
    }
    const operation = this.runSettlement(key, fingerprint, paymentCopy, terms, payload);
    this.inflight.set(key, operation);
    try {
      return await operation;
    } finally {
      this.inflight.delete(key);
    }
  }
  /**
   * Resolve explicit supported tokens; do not assume arbitrary tokens are exact-safe.
   *
   * @returns Configured token/method pairs.
   */
  private assets(): readonly { address: string; methods: readonly TransferMethod[] }[] {
    const usdt = NETWORKS[this.signer.network].usdt;
    return this.options.assets ?? (usdt ? [{ address: usdt, methods: ["permit2"] }] : []);
  }
  /**
   * Establish mandatory balance, allowance and nonce conditions by strict state reads.
   *
   * @param payload - Validated authorization.
   * @param requirements - Trusted terms.
   * @param payer - Normalized Base58Check payer.
   * @returns Established failure reason, or undefined.
   */
  private async checkState(
    payload: ExactTronPayload,
    requirements: PaymentRequirements,
    payer: string,
  ): Promise<string | undefined> {
    try {
      const balance = await this.signer.readContract({
        address: requirements.asset,
        abi: transferWithAuthorizationABI,
        functionName: "balanceOf",
        args: [payer],
      });
      if (chainUint256(balance) < BigInt(requirements.amount)) return "insufficient_funds";
      if ("authorization" in payload) {
        const used = await this.signer.readContract({
          address: requirements.asset,
          abi: authorizationStateABI,
          functionName: "authorizationState",
          args: [payer, payload.authorization.nonce],
        });
        if (used === true) return "invalid_transaction_state";
        if (used !== false) return "chain_read_failed";
      } else {
        const permit2 = NETWORKS[requirements.network].permit2;
        const allowance = await this.signer.readContract({
          address: requirements.asset,
          abi: erc20AllowanceAbi,
          functionName: "allowance",
          args: [payer, permit2],
        });
        if (chainUint256(allowance) < BigInt(requirements.amount))
          return "permit2_allowance_required";
        const nonce = uint256(payload.permit2Authorization.nonce, true);
        const bitmap = await this.signer.readContract({
          address: permit2,
          abi: nonceBitmapABI,
          functionName: "nonceBitmap",
          args: [payer, (nonce >> 8n).toString()],
        });
        if ((chainUint256(bitmap) & (1n << (nonce & 255n))) !== 0n)
          return "invalid_transaction_state";
      }
    } catch {
      return "chain_read_failed";
    }
    return undefined;
  }
  /**
   * Persist the original signed transaction before submission and recover from lost responses.
   *
   * @param key - Replay identity.
   * @param fingerprint - Original signed terms.
   * @param payment - Payment snapshot.
   * @param requirements - Trusted snapshot.
   * @param payload - Validated authorization snapshot.
   * @returns Original transaction outcome.
   */
  private async runSettlement(
    key: string,
    fingerprint: string,
    payment: PaymentPayload,
    requirements: PaymentRequirements,
    payload: ExactTronPayload,
  ): Promise<SettleResponse> {
    const store = this.options.store;
    let record = await store.get(key);
    if (!record) {
      if (!(await store.create(key, { fingerprint }))) {
        record = await store.get(key);
        if (!record) throw new Error("Settlement claim unavailable; recovery required");
      } else {
        const verified = await this.verify(payment, requirements);
        if (!verified.isValid) {
          await store.delete(key);
          return {
            success: false,
            network: requirements.network,
            transaction: "",
            errorReason: verified.invalidReason,
            payer: verified.payer,
          };
        }
        let prepared;
        const submitters = this.signer.getAddresses().map(publicAddress);
        try {
          prepared = await this.signer.prepareContract(buildSettlementCall(payload, requirements));
          prepared.txID = normalizeTxID(prepared.txID);
        } catch {
          await store.delete(key);
          return {
            success: false,
            network: requirements.network,
            transaction: "",
            errorReason: "facilitator_unavailable",
            errorMessage: "Unable to prepare settlement transaction",
          };
        }
        // Preparing claims reveal no transaction to other workers. A failed preflight can still release this claim safely.
        const preflight = await this.verify(payment, requirements);
        if (!preflight.isValid) {
          await store.delete(key);
          return {
            success: false,
            network: requirements.network,
            transaction: "",
            errorReason: preflight.invalidReason,
            payer: preflight.payer,
          };
        }
        record = { fingerprint, prepared, submitters };
        await store.update(key, record);
        // The original identity is now irrevocable. No subsequent path may delete this claim or build a replacement.
        const finalPreflight = await this.verify(payment, requirements);
        if (!finalPreflight.isValid) {
          const result: SettleResponse = {
            success: false,
            network: requirements.network,
            transaction: prepared.txID,
            errorReason: finalPreflight.invalidReason,
            payer: finalPreflight.payer,
          };
          record.result = result;
          record.preBroadcastFailure = true;
          try {
            await store.update(key, record);
          } catch {
            /* The original prepared identity is already durable. */
          }
          return result;
        }
        try {
          await withinTimeout(
            this.signer.broadcast(structuredClone(prepared)),
            this.broadcastTimeout,
          );
        } catch {
          /* Lost responses are reconciled using the retained original txID. */
        }
      }
    }
    if (record.fingerprint !== fingerprint)
      throw new Error(
        "Authorization already claimed with different terms; reconcile the original transaction",
      );
    if (
      record.result &&
      (record.preBroadcastFailure ||
        record.resultConfirmation === "solidified" ||
        (record.resultConfirmation === "included" && this.confirmation === "included"))
    )
      return record.result;
    if (!record.prepared || !record.submitters)
      throw new Error(
        "Settlement preparation incomplete; recovery required before any resubmission",
      );
    const result = await this.reconcile(record, requirements, payload);
    if (result.errorReason !== "settlement_pending") {
      record.result = result;
      record.resultConfirmation = this.confirmation;
      try {
        await store.update(key, record);
      } catch {
        /* Retained signed identity still permits safe reconciliation; preserve the observed txID. */
      }
    }
    return result;
  }
  /**
   * Observe the configured confirmation view and exact transfer within a finite waiting budget.
   *
   * @param record - Retained signed transaction.
   * @param requirements - Original terms.
   * @param payload - Original authorization.
   * @returns Terminal or pending response preserving identity.
   */
  private async reconcile(
    record: SettlementRecord,
    requirements: PaymentRequirements,
    payload: ExactTronPayload,
  ): Promise<SettleResponse> {
    const txID = record.prepared!.txID;
    const payer = publicAddress(
      "authorization" in payload ? payload.authorization.from : payload.permit2Authorization.from,
    );
    const deadline = Date.now() + this.timeout;
    do {
      try {
        const info = await withinTimeout(
          this.signer.getReceipt(txID, this.confirmation),
          Math.max(1, deadline - Date.now()),
        );
        const state = evaluateReceipt(info, txID, requirements, payer, record.submitters!);
        if (state !== "pending")
          return {
            success: state === "success",
            network: requirements.network,
            transaction: txID,
            payer,
            ...(state === "failure" ? { errorReason: "transaction_failed" } : {}),
          };
      } catch {
        /* Unresolved RPC/decoding evidence is pending, never proof of failure. */
      }
      if (Date.now() >= deadline) break;
      await new Promise(resolve =>
        setTimeout(resolve, Math.min(this.interval, Math.max(0, deadline - Date.now()))),
      );
    } while (Date.now() <= deadline);
    return {
      success: false,
      network: requirements.network,
      transaction: txID,
      payer,
      errorReason: "settlement_pending",
    };
  }
}
export { MemorySettlementStore } from "../../settlement";
export type { SettlementStore, SettlementRecord } from "../../settlement";
export type { FacilitatorTronSigner } from "../../types";
