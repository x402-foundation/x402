import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import { decodeTransaction, toHex } from "../../block";
import { ATTO_CAIP_FAMILY } from "../../constants";
import { createAttoNodeClient, type AttoNodeOptions } from "../../node";
import { validateAccountState } from "../../requirements";
import type {
  AttoSettlementClaim,
  AttoSettlementKey,
  AttoSettlementStore,
} from "../../settlementStore";
import type { AttoNodeClient, AttoTransaction } from "../../types";
import { validateOffline, type OfflineValidation } from "./validate";

export type AttoFacilitatorOptions = (
  | (AttoNodeOptions & { nodeClient?: never })
  | {
      nodeClient: AttoNodeClient;
      nodeUrl?: never;
      nodeUrls?: never;
      timeoutMs?: never;
    }
) & {
  store: AttoSettlementStore;
};

type VerifiedPayment = Exclude<OfflineValidation, { reason: string }>;

const paymentKey = (payment: VerifiedPayment): AttoSettlementKey => ({
  network: payment.network,
  hash: toHex(payment.payment.blockHash),
});

const invalid = (invalidReason: string, payer?: string): VerifyResponse => ({
  isValid: false,
  invalidReason,
  ...(payer !== undefined && { payer }),
});

/** Verifies and relays exact Atto payments using a trusted canonical node. */
export class ExactAttoScheme implements SchemeNetworkFacilitator {
  readonly scheme = "exact";
  readonly caipFamily = ATTO_CAIP_FAMILY;
  private readonly node: AttoNodeClient;
  private readonly configuredNetworks?: Set<string>;
  private readonly store: AttoSettlementStore;

  /**
   * Configures node access and settlement state.
   *
   * @param options - Trusted node endpoint or client and required durable settlement store.
   */
  constructor(options: AttoFacilitatorOptions) {
    this.store = options.store;
    if (options.nodeClient !== undefined) {
      this.node = options.nodeClient;
    } else if (options.nodeUrls !== undefined) {
      const nodeUrls = { ...options.nodeUrls };
      this.node = createAttoNodeClient({ ...options, nodeUrls });
      this.configuredNetworks = new Set(
        Object.entries(nodeUrls)
          .filter(([, url]) => Boolean(url))
          .map(([network]) => network),
      );
    } else {
      this.node = createAttoNodeClient(options);
    }
  }

  /**
   * Returns no mechanism metadata for supported kinds.
   *
   * @param network - Target CAIP-2 network identifier.
   * @returns Undefined.
   */
  getExtra(network: Network): undefined {
    void network;
    return undefined;
  }

  /**
   * The payer supplies the signature and work.
   *
   * @param network - Target CAIP-2 network identifier.
   * @returns Empty facilitator signer list.
   */
  getSigners(network: string): string[] {
    void network;
    return [];
  }

  /**
   * Checks a payment without claiming it or broadcasting.
   *
   * @param payload - Incoming signed payment.
   * @param requirements - Facilitator's selected terms.
   * @param context - Optional facilitator context.
   * @returns Verification outcome.
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<VerifyResponse> {
    void context;
    const checked = validateOffline(payload, requirements);
    if ("reason" in checked) return invalid(checked.reason, checked.payer);
    if (this.configuredNetworks && !this.configuredNetworks.has(checked.network)) {
      return invalid("invalid_network", checked.payer);
    }
    const { payer } = checked;
    const key = paymentKey(checked);
    try {
      const claim = await this.store.get(key);
      if (claim) {
        if (claim.state === "rejected") {
          const reason = await this.preflight(checked, requirements.maxTimeoutSeconds);
          return invalid(reason ?? "invalid_exact_atto_chain_state", payer);
        }
        if (claim.state === "confirmed") return invalid("invalid_exact_atto_chain_state", payer);
        if (claim.state === "in-flight") return invalid("unexpected_verify_error", payer);
        const confirmed = await this.observeConfirmation(key);
        return invalid(
          confirmed ? "invalid_exact_atto_chain_state" : "unexpected_verify_error",
          payer,
        );
      }
      const reason = await this.preflight(checked, requirements.maxTimeoutSeconds);
      return reason ? invalid(reason, payer) : { isValid: true, payer };
    } catch {
      return invalid("unexpected_verify_error", payer);
    }
  }

  /**
   * Claims new submissions once, or observes an earlier submitted transaction.
   *
   * @param payload - Incoming signed payment.
   * @param requirements - Facilitator's selected terms.
   * @param context - Optional facilitator context.
   * @returns Settlement outcome.
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    void context;
    const checked = validateOffline(payload, requirements);
    if ("reason" in checked) {
      return {
        success: false,
        errorReason: checked.reason,
        transaction: "",
        network: requirements.network,
        ...(checked.payer !== undefined && { payer: checked.payer }),
      };
    }
    const key = paymentKey(checked);
    const { payer } = checked;
    const result = (errorReason?: string): SettleResponse =>
      errorReason
        ? {
            success: false,
            errorReason,
            transaction: errorReason === "settlement_pending" ? key.hash : "",
            network: key.network,
            payer,
          }
        : { success: true, transaction: key.hash, network: key.network, payer };
    if (this.configuredNetworks && !this.configuredNetworks.has(checked.network)) {
      return result("invalid_network");
    }

    let broadcastPossible = false;
    try {
      const existing = await this.store.get(key);
      if (existing) {
        if (existing.state !== "submitted" || existing.terms !== checked.terms) {
          return result("duplicate_settlement");
        }
        broadcastPossible = true;
        return result(await this.reconcileSubmitted(checked, key, existing.id));
      }

      const claim: AttoSettlementClaim = {
        id: globalThis.crypto.randomUUID(),
        state: "in-flight",
        terms: checked.terms,
      };
      let taken: "fresh" | "capacity-exceeded" | AttoSettlementClaim;
      try {
        taken = await this.store.claim(key, claim);
      } catch {
        await this.store.release(key, claim.id).catch(() => undefined);
        return result("unexpected_settle_error");
      }
      if (taken === "capacity-exceeded") return result("unexpected_settle_error");
      if (taken !== "fresh") return result("duplicate_settlement");

      // Check the frontier after claiming, including after a terminal record has been evicted.
      let reason: string | undefined;
      try {
        reason = await this.preflight(checked, requirements.maxTimeoutSeconds);
      } catch {
        reason = "unexpected_settle_error";
      }
      if (reason) {
        await this.store.release(key, claim.id);
        return result(reason);
      }

      // Persist submitted before network I/O so a retry observes instead of rebroadcasting.
      try {
        if (!(await this.store.markSubmitted(key, claim.id))) return result("duplicate_settlement");
      } catch {
        // The write may have committed before its acknowledgement was lost.
        const stored = await this.store.get(key).catch(() => undefined);
        if (stored?.id !== claim.id || stored.state !== "submitted") {
          await this.store.release(key, claim.id).catch(() => undefined);
          return result("unexpected_settle_error");
        }
      }

      const deadlineMs = checked.payment.timestamp + 1000n * BigInt(requirements.maxTimeoutSeconds);
      if (BigInt(Date.now()) > deadlineMs) {
        const finalized = await this.store.markFinal(key, claim.id, "rejected");
        return result(finalized ? "invalid_exact_atto_timestamp" : "duplicate_settlement");
      }

      broadcastPossible = true;
      return result(await this.broadcast(checked, key, claim.id));
    } catch {
      return result(broadcastPossible ? "settlement_pending" : "unexpected_settle_error");
    }
  }

  /**
   * Reads canonical sender state and checks the admission deadline.
   *
   * @param checked - Offline-verified payment.
   * @param timeoutSeconds - Maximum age before first submission.
   * @returns Verification failure reason, if any.
   */
  private async preflight(
    checked: VerifiedPayment,
    timeoutSeconds: number,
  ): Promise<string | undefined> {
    const { network, payment } = checked;
    const account = await this.node.getAccount(network, toHex(payment.publicKey));
    return validateAccountState(payment, account, BigInt(Date.now()), timeoutSeconds);
  }

  /**
   * Checks that the node returned the expected canonical SEND block hash.
   *
   * @param key - Expected settlement key.
   * @param transaction - Node response transaction.
   * @returns Whether the exact transaction matches.
   */
  private matchesConfirmation(
    key: AttoSettlementKey,
    transaction: AttoTransaction | null,
  ): boolean {
    return (
      transaction !== null &&
      toHex(decodeTransaction(transaction, key.network).blockHash) === key.hash
    );
  }

  /**
   * Checks canonical history for the transaction hash.
   *
   * @param key - Canonical settlement key.
   * @returns Whether the transaction is canonically confirmed.
   */
  private async observeConfirmation(key: AttoSettlementKey): Promise<boolean> {
    const transaction = await this.node.getTransaction(key.network, key.hash);
    if (transaction === null) return false;
    if (!this.matchesConfirmation(key, transaction)) {
      throw new Error("Atto confirmation hash mismatch");
    }
    return true;
  }

  /**
   * Submits a claimed transaction and reconciles uncertain responses via canonical history.
   *
   * @param checked - Offline-verified payment.
   * @param key - Canonical settlement key.
   * @param claimId - Owner claim id.
   * @returns Settlement failure reason, if any.
   */
  private async broadcast(
    checked: VerifiedPayment,
    key: AttoSettlementKey,
    claimId: string,
  ): Promise<string | undefined> {
    const { payment } = checked;
    let confirmed = false;
    try {
      confirmed = this.matchesConfirmation(
        key,
        await this.node.submitTransaction(key.network, payment.transaction),
      );
    } catch {
      // A failed submission response can arrive after the node accepted the SEND.
    }
    return confirmed
      ? this.finishSubmitted(key, claimId, "confirmed")
      : this.reconcileSubmitted(checked, key, claimId);
  }

  /**
   * Observes canonical history and account frontier to resolve a submitted transaction.
   *
   * @param checked - Offline-verified payment.
   * @param key - Canonical settlement key.
   * @param claimId - Owner claim id.
   * @returns Settlement failure reason, if any.
   */
  private async reconcileSubmitted(
    checked: VerifiedPayment,
    key: AttoSettlementKey,
    claimId: string,
  ): Promise<string | undefined> {
    const { payment } = checked;
    try {
      if (await this.observeConfirmation(key)) {
        return await this.finishSubmitted(key, claimId, "confirmed");
      }
      const account = await this.node.getAccount(key.network, toHex(payment.publicKey));
      if (account === null || account.height < payment.height) return "settlement_pending";
      if (account.height > payment.height) {
        // The frontier may have advanced since the initial history lookup.
        const confirmed = await this.observeConfirmation(key);
        return await this.finishSubmitted(key, claimId, confirmed ? "confirmed" : "rejected");
      }
      if (account.lastTransactionHash.toUpperCase() !== key.hash) {
        return await this.finishSubmitted(key, claimId, "rejected");
      }
      if (await this.observeConfirmation(key)) {
        return await this.finishSubmitted(key, claimId, "confirmed");
      }
    } catch {
      // Loss of the observation or store path leaves the submission unresolved.
    }
    return "settlement_pending";
  }

  /**
   * Records a terminal outcome so only the winning caller reports settlement completion.
   *
   * @param key - Canonical settlement key.
   * @param claimId - Owner claim id.
   * @param state - Canonical outcome state.
   * @returns Settlement failure reason, if any.
   */
  private async finishSubmitted(
    key: AttoSettlementKey,
    claimId: string,
    state: "confirmed" | "rejected",
  ): Promise<string | undefined> {
    const finalized = await this.store.markFinal(key, claimId, state);
    if (!finalized) return "duplicate_settlement";
    return state === "rejected" ? "invalid_exact_atto_chain_state" : undefined;
  }
}
