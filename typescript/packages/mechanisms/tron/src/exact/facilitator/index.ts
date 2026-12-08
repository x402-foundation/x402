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
import { buildSettlementCall, buildTypedData } from "../../typedData";
import {
  normalizeAddress,
  normalizeTxID,
  publicAddress,
  stableJSON,
  uint256,
  withinTimeout,
} from "../../utils";
import { validatePayment } from "../../validation";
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
   * @param payment - Client payment.
   * @param requirements - Trusted server terms.
   * @returns Core verification response.
   */
  async verify(
    payment: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    let payer: string | undefined;
    try {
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
      return { isValid: true, payer };
    } catch (error) {
      return {
        isValid: false,
        invalidReason: error instanceof Error ? error.message : "unexpected_verify_error",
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
    } catch (error) {
      return {
        success: false,
        network: terms.network,
        transaction: "",
        errorReason: error instanceof Error ? error.message : "invalid_payload",
      };
    }
    const tip = "authorization" in payload;
    const from =
      "authorization" in payload ? payload.authorization.from : payload.permit2Authorization.from;
    const key = stableJSON([
      terms.network,
      tip ? normalizeAddress(terms.asset) : normalizeAddress(NETWORKS[terms.network].permit2),
      normalizeAddress(from),
      "authorization" in payload
        ? payload.authorization.nonce.toLowerCase()
        : uint256(payload.permit2Authorization.nonce, true).toString(),
    ]);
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
      if (uint256(String(balance)) < BigInt(requirements.amount)) return "insufficient_funds";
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
        if (uint256(String(allowance)) < BigInt(requirements.amount))
          return "permit2_allowance_required";
        const nonce = uint256(payload.permit2Authorization.nonce, true);
        const bitmap = await this.signer.readContract({
          address: permit2,
          abi: nonceBitmapABI,
          functionName: "nonceBitmap",
          args: [payer, (nonce >> 8n).toString()],
        });
        if ((uint256(String(bitmap)) & (1n << (nonce & 255n))) !== 0n)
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
        try {
          prepared = await this.signer.prepareContract(buildSettlementCall(payload, requirements));
          prepared.txID = normalizeTxID(prepared.txID);
        } catch (error) {
          await store.delete(key);
          return {
            success: false,
            network: requirements.network,
            transaction: "",
            errorReason: "facilitator_unavailable",
            errorMessage: error instanceof Error ? error.message : "Preparation failed",
          };
        }
        record = { fingerprint, prepared };
        await store.update(key, record); // Failure here MUST prevent broadcast. Keep the claim for recovery.
        // Recheck immediately before submission; preparation may have taken time.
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
        try {
          await withinTimeout(
            this.signer.broadcast(structuredClone(prepared)),
            this.broadcastTimeout,
          );
        } catch {
          /* Includes lost responses: always reconcile the retained original txID. */
        }
      }
    }
    if (record.fingerprint !== fingerprint)
      throw new Error(
        "Authorization already claimed with different terms; reconcile the original transaction",
      );
    if (record.result) return record.result;
    if (!record.prepared)
      throw new Error(
        "Settlement preparation incomplete; recovery required before any resubmission",
      );
    const result = await this.reconcile(record, requirements, payload);
    if (result.errorReason !== "settlement_pending") {
      record.result = result;
      await store.update(key, record);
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
        const state = evaluateReceipt(info, txID, requirements, payer, this.signer.getAddresses());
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
