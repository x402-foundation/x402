import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import type {
  FacilitatorContext,
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import {
  Args,
  CLTypeUInt8,
  CLValue,
  ContractCallBuilder,
  HttpHandler,
  Key,
  PublicKey,
  RpcClient,
  SpeculativeClient,
  Transaction,
} from "casper-js-sdk";
import { CASPER_CAIP2_FAMILY, DEFAULT_PAYMENT_MOTES, SCHEME_EXACT } from "../../constants";
import { CasperTransactionExecutionError } from "../../signer";
import type { NetworkConfig } from "../../constants";
import type { ExactCasperPayload, FacilitatorCasperSigner } from "../../types";
import {
  buildTransferWithAuthorizationDigest,
  hexToBytes,
  isCanonicalSecp256k1Signature,
  isValidCasperAccountHash,
  isValidCasperAddress,
  isValidContractPackageHash,
} from "../../utils";
import {
  dictionaryKeyForAddress,
  dictionaryKeyForUsedNonces,
  getActiveContractForToken,
  isMissingDictionaryItem,
  readDictionaryBool,
  readDictionaryU256OrDefault,
  UnsupportedCasperAssetError,
} from "../../contracts";

export const ErrInvalidScheme = "invalid_exact_casper_facilitator_invalid_scheme";
export const ErrNetworkMismatch = "invalid_exact_casper_facilitator_network_mismatch";
export const ErrMalformedPayload = "invalid_exact_casper_facilitator_malformed_payload";
export const ErrInvalidAsset = "invalid_exact_casper_facilitator_invalid_asset";
export const ErrInvalidPayTo = "invalid_exact_casper_facilitator_invalid_payto";
export const ErrInvalidPayer = "invalid_exact_casper_facilitator_invalid_payer";
export const ErrAmountMismatch = "invalid_exact_casper_facilitator_amount_mismatch";
export const ErrPayToMismatch = "invalid_exact_casper_facilitator_payto_mismatch";
export const ErrExpired = "invalid_exact_casper_facilitator_expired";
export const ErrNotYetValid = "invalid_exact_casper_facilitator_not_yet_valid";
export const ErrInvalidSignature = "invalid_exact_casper_facilitator_invalid_signature";
export const ErrNonCanonicalSignature = "invalid_exact_casper_facilitator_non_canonical_signature";
export const ErrPublicKeyMismatch = "invalid_exact_casper_facilitator_publickey_mismatch";
export const ErrSettleFailed = "invalid_exact_casper_facilitator_settle_failed";
export const ErrMissingTokenName = "invalid_exact_casper_facilitator_missing_token_name";
export const ErrMissingTokenVersion = "invalid_exact_casper_facilitator_missing_token_version";
export const ErrFailedToHash = "invalid_exact_casper_facilitator_failed_to_hash";
export const ErrInsufficientBalance = "invalid_exact_casper_facilitator_insufficient_balance";
export const ErrAuthorizationUsed =
  "invalid_exact_casper_facilitator_authorization_used_or_canceled";
export const ErrUnsupportedAsset = "invalid_exact_casper_facilitator_unsupported_asset";
export const ErrSpeculativeExecutionFailed =
  "invalid_exact_casper_facilitator_speculative_execution_failed";
export const ErrPreflightFailed = "invalid_exact_casper_facilitator_preflight_failed";
export const ErrSettlementPending = "settlement_pending";

const TRANSFER_WITH_AUTHORIZATION_ENTRY_POINT = "transfer_with_authorization";
const BALANCES_DICTIONARY = "balances";
const USED_NONCES_DICTIONARY = "used_nonces";

/**
 * Facilitator configuration for exact Casper.
 */
export type ExactCasperSchemeConfig = {
  limitedPaymentMotes?: number;
  /**
   * Remembers a broadcast transaction from the moment it is submitted, so a
   * concurrent or later retry of the same signed authorization reconciles
   * against it instead of submitting a second transaction. Defaults to a
   * per-process in-memory store (5-minute TTL); multi-instance facilitators
   * should supply a shared one implementing the atomic `claim`
   * compare-and-swap, so exactly one replica can claim a pending entry
   * for reconciliation. Without `claim`, a retry arriving while another
   * replica reconciles still sees the in-flight marker and reports
   * pending, but two retries that read the entry at the same moment can
   * both proceed to wait on it. The marker is written after broadcast, so
   * two replicas starting a first settle for the same authorization at
   * the same moment can likewise both broadcast before either marker
   * lands. Store read/write failures fail closed: a settle that cannot
   * rule out an earlier broadcast for the same authorization is refused
   * rather than risking a double payment.
   */
  pendingSettlementStore?: PendingSettlementStore;
};

/**
 * Deterministic pending-settlement key for an authorization, scoped to the
 * network and asset and bound to the signed authorization itself via its
 * signature (mirroring the Go facilitator). Keying on the nonce identity
 * alone would let a different authorization reusing the same nonce — a
 * different recipient or value, freshly signed by the same payer —
 * reconcile against the earlier transaction and claim its outcome.
 *
 * @param payload - Exact Casper payload.
 * @param requirements - Payment requirements.
 * @returns The store key.
 */
function pendingKey(payload: ExactCasperPayload, requirements: PaymentRequirements): string {
  return [
    requirements.network,
    requirements.asset.toLowerCase(),
    payload.authorization.from.toLowerCase(),
    payload.authorization.nonce.toLowerCase(),
    payload.signature.toLowerCase(),
  ].join(":");
}

/**
 * Store value prefix marking a transaction whose originating settle call is
 * still inside its confirmation wait. A concurrent retry that sees this
 * marker reports `settlement_pending` instead of claiming the entry, so the
 * originating call and the retry cannot both report success for one
 * payment. Once the wait ends with an unknown outcome the marker is
 * dropped and the bare hash becomes claimable by a retry.
 */
const IN_FLIGHT_PREFIX = "inflight:";

/**
 * Whether a confirmation-wait failure proves the transaction executed and
 * failed, as opposed to an unknown outcome (timeout or RPC error) where it
 * may still land. The bundled signer throws
 * {@link CasperTransactionExecutionError}; the message-prefix fallback
 * covers custom signers that already throw that message.
 *
 * @param error - The wait failure.
 * @returns True for a terminal execution failure.
 */
function isTerminalExecutionFailure(error: unknown): boolean {
  return (
    error instanceof CasperTransactionExecutionError ||
    (error instanceof Error && error.message.startsWith("transaction execution failed:"))
  );
}

/**
 * Invalid verify response helper.
 *
 * @param invalidReason - Invalid reason.
 * @param payer - Optional payer.
 * @param invalidMessage - Optional message.
 * @returns Verify response.
 */
function invalid(invalidReason: string, payer?: string, invalidMessage?: string): VerifyResponse {
  return { isValid: false, invalidReason, invalidMessage, payer };
}

/**
 * Casper facilitator implementation for the exact payment scheme.
 */
export class ExactCasperScheme implements SchemeNetworkFacilitator {
  readonly scheme = SCHEME_EXACT;
  readonly caipFamily = CASPER_CAIP2_FAMILY;
  private readonly rpcClients = new Map<string, InstanceType<typeof RpcClient>>();
  private readonly speculativeClients = new Map<
    string,
    ReturnType<typeof SpeculativeClient.newSpeculativeClient>
  >();

  /**
   * Create an exact Casper facilitator scheme.
   *
   * @param signer - Facilitator signer.
   * @param config - Optional config.
   */
  private readonly pendingStore: PendingSettlementStore;
  /**
   * Settle calls currently running in this process, by pending key.
   * Serializing same-authorization settles means a concurrent retry waits
   * for the originating call to finish and then reconciles against its
   * outcome, instead of racing it to a second broadcast or a second
   * success for the same payment. Cross-process concurrency relies on
   * atomically claiming the shared pending store entry into its in-flight
   * marker state (see {@link ExactCasperSchemeConfig.pendingSettlementStore}).
   */
  private readonly inFlightSettles = new Map<string, Promise<SettleResponse>>();

  constructor(
    private readonly signer: FacilitatorCasperSigner,
    private readonly config: ExactCasperSchemeConfig = {},
  ) {
    this.pendingStore = config.pendingSettlementStore ?? new InMemoryPendingSettlementStore();
  }

  /**
   * Get supported endpoint extra data.
   *
   * @param _network - Network identifier.
   * @returns Extra data.
   */
  getExtra(_network: Network): Record<string, unknown> {
    return {};
  }

  /**
   * Get signer addresses.
   *
   * @param network - Network identifier.
   * @returns Signer addresses.
   */
  getSigners(network: string): string[] {
    return this.signer.getAddresses(network as Network);
  }

  /**
   * Verify an exact Casper payment payload.
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements.
   * @param _context - Facilitator context.
   * @returns Verify response.
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    _context?: FacilitatorContext,
  ): Promise<VerifyResponse> {
    if (payload.accepted.scheme !== SCHEME_EXACT || requirements.scheme !== SCHEME_EXACT) {
      return invalid(ErrInvalidScheme);
    }
    if (payload.accepted.network !== requirements.network) {
      return invalid(
        ErrNetworkMismatch,
        undefined,
        `payload=${payload.accepted.network} requirements=${requirements.network}`,
      );
    }

    const exactPayload = this.extractPayload(payload);
    if (!exactPayload) {
      return invalid(ErrMalformedPayload, undefined, "malformed payload");
    }
    const payer = exactPayload.authorization.from;

    const authorizationValidation = this.validateAuthorization(exactPayload, requirements);
    if (authorizationValidation) {
      return authorizationValidation;
    }

    const signatureValidation = await this.validateSignature(exactPayload, requirements);
    if (signatureValidation) {
      return signatureValidation;
    }

    const preflightValidation = await this.validatePreflight(exactPayload, requirements);
    if (preflightValidation) {
      return preflightValidation;
    }

    return { isValid: true, payer };
  }

  /**
   * Settle an exact Casper payment.
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements.
   * @param context - Facilitator context.
   * @returns Settlement response.
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const key = this.tryPendingKey(payload, requirements);
    if (key) {
      const inFlight = this.inFlightSettles.get(key);
      if (inFlight) {
        await inFlight.catch(() => undefined);
        return this.settle(payload, requirements, context);
      }
      const run = this.settleOnce(payload, requirements, context);
      this.inFlightSettles.set(key, run);
      try {
        return await run;
      } finally {
        if (this.inFlightSettles.get(key) === run) {
          this.inFlightSettles.delete(key);
        }
      }
    }
    return this.settleOnce(payload, requirements, context);
  }

  /**
   * Pending-store key for a payload, or undefined when the payload is not a
   * well-formed exact Casper payload for these requirements (verification
   * will reject it without touching the store).
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements.
   * @returns The store key or undefined.
   */
  private tryPendingKey(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): string | undefined {
    if (payload.accepted.scheme !== SCHEME_EXACT || requirements.scheme !== SCHEME_EXACT) {
      return undefined;
    }
    if (payload.accepted.network !== requirements.network) {
      return undefined;
    }
    const exactPayload = this.extractPayload(payload);
    return exactPayload ? pendingKey(exactPayload, requirements) : undefined;
  }

  /**
   * Settle one attempt, serialized per authorization by {@link settle}.
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements.
   * @param context - Facilitator context.
   * @returns Settlement response.
   */
  private async settleOnce(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
    context?: FacilitatorContext,
  ): Promise<SettleResponse> {
    const reconciled = await this.reconcilePending(payload, requirements);
    if (reconciled) {
      return reconciled;
    }

    const verifyResp = await this.verify(payload, requirements, context);
    if (!verifyResp.isValid) {
      return {
        success: false,
        errorReason: verifyResp.invalidReason,
        errorMessage: verifyResp.invalidMessage,
        payer: verifyResp.payer,
        transaction: "",
        network: requirements.network,
      };
    }

    // Set once the transaction is submitted, so a failure after that point
    // still reports the hash of the transaction the facilitator paid for.
    let transactionHash = "";
    try {
      const exactPayload = payload.payload as unknown as ExactCasperPayload;
      const transaction = await this.buildTransferWithAuthorizationTransaction(
        exactPayload,
        requirements,
      );

      await this.signer.signTransaction(transaction, requirements.network);
      transactionHash = await this.signer.putTransaction(requirements.network, transaction);
      const key = pendingKey(exactPayload, requirements);
      // Record the broadcast before waiting, marked in-flight: a retry that
      // arrives during the confirmation wait (another replica, or after a
      // crash) must see this transaction instead of verifying against a
      // still-unused nonce and broadcasting a second one. A write failure
      // here does not abort the wait — it may still confirm — but is
      // remembered so an unknown outcome below cannot claim a record that
      // was never persisted.
      let persistError: unknown;
      try {
        await this.pendingStore.set(key, `${IN_FLIGHT_PREFIX}${transactionHash}`);
      } catch (storeError) {
        persistError = storeError;
      }
      try {
        await this.signer.waitForTransaction(requirements.network, transactionHash);
      } catch (error) {
        if (isTerminalExecutionFailure(error)) {
          await this.pendingStore.delete(key).catch(() => undefined);
          throw error;
        }
        // Broadcast but unconfirmed: drop the in-flight marker so the
        // caller's retry can claim and reconcile against this transaction.
        // Without a persisted record a retry would re-verify (and, once
        // the nonce is used onchain, fail even though the payment landed),
        // so a store failure downgrades to a non-retryable failure
        // carrying the hash.
        const message = error instanceof Error ? error.message : String(error);
        try {
          await this.pendingStore.set(key, transactionHash);
          persistError = undefined;
        } catch (storeError) {
          persistError = storeError;
        }
        if (persistError !== undefined) {
          return {
            success: false,
            errorReason: ErrSettleFailed,
            errorMessage:
              `settlement_pending, but failed to persist for retry: ` +
              `${persistError instanceof Error ? persistError.message : String(persistError)}`,
            payer: verifyResp.payer,
            transaction: transactionHash,
            network: requirements.network,
          };
        }
        return {
          success: false,
          errorReason: ErrSettlementPending,
          errorMessage: message,
          payer: verifyResp.payer,
          transaction: transactionHash,
          network: requirements.network,
        };
      }

      await this.pendingStore.delete(key).catch(() => undefined);
      return {
        success: true,
        transaction: transactionHash,
        network: requirements.network,
        payer: verifyResp.payer,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        errorReason: ErrSettleFailed,
        errorMessage: message,
        payer: verifyResp.payer,
        transaction: transactionHash,
        network: requirements.network,
      };
    }
  }

  /**
   * Reconcile a retry against a transaction broadcast by an earlier settle
   * whose confirmation wait ended with an unknown outcome. The payload must
   * still authenticate against these requirements (expiry aside: the
   * transaction was broadcast while the authorization was valid), so a
   * different payload cannot claim the earlier outcome. Preflight is
   * skipped: once the transaction lands, the used nonce and reduced balance
   * would fail it even though the payment succeeded.
   *
   * @param payload - Payment payload.
   * @param requirements - Payment requirements.
   * @returns The reconciled response, or undefined when nothing is pending.
   */
  private async reconcilePending(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse | undefined> {
    if (payload.accepted.scheme !== SCHEME_EXACT || requirements.scheme !== SCHEME_EXACT) {
      return undefined;
    }
    if (payload.accepted.network !== requirements.network) {
      return undefined;
    }
    const exactPayload = this.extractPayload(payload);
    if (!exactPayload) {
      return undefined;
    }
    const key = pendingKey(exactPayload, requirements);
    const payer = exactPayload.authorization.from;
    let stored: string | undefined;
    try {
      stored = await this.pendingStore.get(key);
    } catch (storeError) {
      // Fail closed: without reading the store we cannot rule out an
      // earlier broadcast for this exact authorization, and falling
      // through to verify could broadcast a second transaction for one
      // payment. No hash is known, so this is not the retryable
      // settlement_pending shape; the caller must retry once the store
      // is readable again.
      return {
        success: false,
        errorReason: ErrSettlementPending,
        errorMessage:
          `pending settlement store unreadable, refusing to settle without ` +
          `ruling out an earlier broadcast: ` +
          `${storeError instanceof Error ? storeError.message : String(storeError)}`,
        payer,
        transaction: "",
        network: requirements.network,
      };
    }
    if (!stored) {
      return undefined;
    }
    const authentication =
      this.validateAuthorization(exactPayload, requirements, true) ??
      (await this.validateSignature(exactPayload, requirements));
    if (authentication) {
      return undefined;
    }
    if (stored.startsWith(IN_FLIGHT_PREFIX)) {
      // The originating settle is still inside its confirmation wait (in
      // this process same-key settles are serialized before reaching here,
      // so this is another replica sharing the store). Report pending
      // without claiming the entry: only the originator may report this
      // payment's success.
      return {
        success: false,
        errorReason: ErrSettlementPending,
        errorMessage: "settlement already in flight for this authorization",
        payer,
        transaction: stored.slice(IN_FLIGHT_PREFIX.length),
        network: requirements.network,
      };
    }
    const transactionHash = stored;
    // Claim the entry before waiting by transitioning it to the in-flight
    // marker — not by deleting it. Deleting would drop the marker for the
    // whole reconcile wait, and a retry on another replica in that window
    // would see no entry, verify against a still-unused nonce, and
    // broadcast a second transaction. With the store's atomic `claim`,
    // exactly one concurrent retry wins the transition and the losers
    // report pending; stores without `claim` get the marker write, which
    // still covers retries arriving during the wait. The bare hash is
    // restored below if the outcome is still unknown.
    let claimed: boolean;
    try {
      claimed = this.pendingStore.claim
        ? await this.pendingStore.claim(key, stored, `${IN_FLIGHT_PREFIX}${transactionHash}`)
        : await this.pendingStore
            .set(key, `${IN_FLIGHT_PREFIX}${transactionHash}`)
            .then(() => true);
    } catch (storeError) {
      // Fail closed without waiting: the entry is still the bare hash, so
      // a later retry can claim and reconcile it once the store recovers.
      return {
        success: false,
        errorReason: ErrSettlementPending,
        errorMessage:
          `failed to claim pending settlement for reconciliation: ` +
          `${storeError instanceof Error ? storeError.message : String(storeError)}`,
        payer,
        transaction: transactionHash,
        network: requirements.network,
      };
    }
    if (!claimed) {
      return {
        success: false,
        errorReason: ErrSettlementPending,
        errorMessage: "settlement already in flight for this authorization",
        payer,
        transaction: transactionHash,
        network: requirements.network,
      };
    }
    try {
      await this.signer.waitForTransaction(requirements.network, transactionHash);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isTerminalExecutionFailure(error)) {
        try {
          await this.pendingStore.set(key, transactionHash);
        } catch (storeError) {
          // The bare hash could not be restored, so no retry can claim
          // this entry again (it stays in-flight until it expires).
          // Downgrade to the non-retryable failure carrying the hash,
          // like the initial persistence failure, instead of reporting
          // the retryable settlement_pending shape for a record that is
          // no longer reconcilable.
          return {
            success: false,
            errorReason: ErrSettleFailed,
            errorMessage:
              `settlement_pending, but failed to persist for retry: ` +
              `${storeError instanceof Error ? storeError.message : String(storeError)}`,
            payer,
            transaction: transactionHash,
            network: requirements.network,
          };
        }
        return {
          success: false,
          errorReason: ErrSettlementPending,
          errorMessage: message,
          payer,
          transaction: transactionHash,
          network: requirements.network,
        };
      }
      await this.pendingStore.delete(key).catch(() => undefined);
      return {
        success: false,
        errorReason: ErrSettleFailed,
        errorMessage: message,
        payer,
        transaction: transactionHash,
        network: requirements.network,
      };
    }
    await this.pendingStore.delete(key).catch(() => undefined);
    return {
      success: true,
      transaction: transactionHash,
      network: requirements.network,
      payer,
    };
  }

  /**
   * Build a transfer_with_authorization transaction.
   *
   * @param payload - Exact Casper payload.
   * @param requirements - Payment requirements.
   * @param mode - Transaction build mode.
   * @returns Casper transaction.
   */
  private async buildTransferWithAuthorizationTransaction(
    payload: ExactCasperPayload,
    requirements: PaymentRequirements,
    mode: "transaction-v1" | "deploy" = "transaction-v1",
  ): Promise<Transaction> {
    const facilitatorPublicKey = PublicKey.fromHex(
      this.signer.getPublicKeyHex(requirements.network),
    );
    const networkConfig = await this.signer.getNetworkConfig(requirements.network);
    const builder = new ContractCallBuilder()
      .from(facilitatorPublicKey)
      .byPackageHash(requirements.asset)
      .entryPoint("transfer_with_authorization")
      .runtimeArgs(buildTransferWithAuthorizationArgs(payload))
      .chainName(networkConfig.chainName)
      .payment(this.config.limitedPaymentMotes ?? DEFAULT_PAYMENT_MOTES);

    return mode === "deploy" ? builder.buildFor1_5() : builder.build();
  }

  /**
   * Extract and validate basic payload shape.
   *
   * @param payload - Payment payload.
   * @returns Exact payload or undefined.
   */
  private extractPayload(payload: PaymentPayload): ExactCasperPayload | undefined {
    const maybePayload = payload.payload as Partial<ExactCasperPayload> | undefined;
    const authorization = maybePayload?.authorization;
    if (
      !maybePayload ||
      typeof maybePayload.signature !== "string" ||
      typeof maybePayload.publicKey !== "string" ||
      !authorization ||
      typeof authorization.from !== "string" ||
      typeof authorization.to !== "string" ||
      typeof authorization.value !== "string" ||
      typeof authorization.validAfter !== "string" ||
      typeof authorization.validBefore !== "string" ||
      typeof authorization.nonce !== "string"
    ) {
      return undefined;
    }
    return maybePayload as ExactCasperPayload;
  }

  /**
   * Validate authorization values against requirements.
   *
   * @param payload - Exact Casper payload.
   * @param requirements - Payment requirements.
   * @returns Invalid response or undefined.
   */
  private validateAuthorization(
    payload: ExactCasperPayload,
    requirements: PaymentRequirements,
    allowExpired = false,
  ): VerifyResponse | undefined {
    const payer = payload.authorization.from;
    if (payload.authorization.to !== requirements.payTo) {
      return invalid(
        ErrPayToMismatch,
        payer,
        `authorization.to=${payload.authorization.to} requirements.payTo=${requirements.payTo}`,
      );
    }
    if (payload.authorization.value !== requirements.amount) {
      return invalid(
        ErrAmountMismatch,
        payer,
        `authorization.value=${payload.authorization.value} requirements.amount=${requirements.amount}`,
      );
    }
    if (!isValidContractPackageHash(requirements.asset)) {
      return invalid(ErrInvalidAsset, payer, requirements.asset);
    }
    if (
      !isValidCasperAddress(requirements.payTo) ||
      !isValidCasperAddress(payload.authorization.to)
    ) {
      return invalid(ErrInvalidPayTo, payer);
    }
    if (!isValidCasperAccountHash(payer)) {
      return invalid(ErrInvalidPayer, payer);
    }
    if (
      !/^[1-9]\d*$/.test(requirements.amount) ||
      !/^[1-9]\d*$/.test(payload.authorization.value)
    ) {
      return invalid(ErrAmountMismatch, payer, "amount must be non-zero decimal string");
    }
    if (!/^[0-9a-fA-F]{64}$/.test(payload.authorization.nonce)) {
      return invalid(ErrInvalidSignature, payer, "nonce must be 32 bytes");
    }

    const validAfter = Number(payload.authorization.validAfter);
    const validBefore = Number(payload.authorization.validBefore);
    if (!Number.isSafeInteger(validAfter) || !Number.isSafeInteger(validBefore)) {
      return invalid(ErrInvalidScheme, payer, "invalid validAfter/validBefore");
    }
    const now = Math.floor(Date.now() / 1000);
    // Verify validAfter is not in the future
    if (!allowExpired && validAfter > now) {
      return invalid(ErrNotYetValid, payer, `validAfter=${validAfter} now=${now}`);
    }
    // Verify validBefore is in the future (with 8 second buffer for block time)
    if (!allowExpired && now + 8 >= validBefore) {
      return invalid(ErrExpired, payer, `validBefore=${validBefore} now=${now}`);
    }

    const name = requirements.extra?.name;
    const version = requirements.extra?.version;
    if (typeof name !== "string" || name === "") {
      return invalid(ErrMissingTokenName, payer);
    }
    if (typeof version !== "string" || version === "") {
      return invalid(ErrMissingTokenVersion, payer);
    }
    return undefined;
  }

  /**
   * Validate public key and signature.
   *
   * @param payload - Exact Casper payload.
   * @param requirements - Payment requirements.
   * @returns Invalid response or undefined.
   */
  private async validateSignature(
    payload: ExactCasperPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse | undefined> {
    const payer = payload.authorization.from;
    try {
      if (payload.publicKey.slice(0, 2) !== payload.signature.slice(0, 2)) {
        return invalid(
          ErrInvalidSignature,
          payer,
          "public key and signature algorithm tags do not match",
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrInvalidSignature, payer, message);
    }
    let signatureBytes: Uint8Array;
    try {
      signatureBytes = hexToBytes(payload.signature);
      if (signatureBytes.length !== 65) {
        return invalid(ErrInvalidSignature, payer, "signature must be 65 bytes");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrInvalidSignature, payer, message);
    }

    if (!isCanonicalSecp256k1Signature(signatureBytes)) {
      return invalid(ErrNonCanonicalSignature, payer);
    }

    let publicKey: PublicKey;
    try {
      publicKey = PublicKey.fromHex(payload.publicKey);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrInvalidSignature, payer, message);
    }

    if (publicKey.accountHash().toHex() !== payer.slice(2)) {
      return invalid(ErrPublicKeyMismatch, payer, "public key does not match authorization.from");
    }

    const name = requirements.extra?.name as string;
    const version = requirements.extra?.version as string;
    let digest: Uint8Array;
    try {
      digest = buildTransferWithAuthorizationDigest({
        name,
        version,
        network: requirements.network,
        asset: requirements.asset,
        authorization: payload.authorization,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrFailedToHash, payer, message);
    }

    try {
      if (!publicKey.verifySignature(digest, signatureBytes)) {
        return invalid(ErrInvalidSignature, payer, "signature verification failed");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrInvalidSignature, payer, message);
    }

    return undefined;
  }

  /**
   * Get or create a cached RPC client for the given URL.
   *
   * @param rpcUrl - RPC node URL.
   * @returns RPC client.
   */
  private getRpcClient(rpcUrl: string): InstanceType<typeof RpcClient> {
    const existing = this.rpcClients.get(rpcUrl);
    if (existing) {
      return existing;
    }
    const client = new RpcClient(new HttpHandler(rpcUrl));
    this.rpcClients.set(rpcUrl, client);
    return client;
  }

  /**
   * Get or create a cached speculative execution client for the given URL.
   *
   * @param speculativeRpcUrl - Speculative RPC node URL.
   * @returns Speculative execution client.
   */
  private getSpeculativeClient(
    speculativeRpcUrl: string,
  ): ReturnType<typeof SpeculativeClient.newSpeculativeClient> {
    const existing = this.speculativeClients.get(speculativeRpcUrl);
    if (existing) {
      return existing;
    }
    const client = SpeculativeClient.newSpeculativeClient(new HttpHandler(speculativeRpcUrl));
    this.speculativeClients.set(speculativeRpcUrl, client);
    return client;
  }

  /**
   * Validate live preflight requirements.
   *
   * @param payload - Exact Casper payload.
   * @param requirements - Payment requirements.
   * @returns Invalid response or undefined.
   */
  private async validatePreflight(
    payload: ExactCasperPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse | undefined> {
    const payer = payload.authorization.from;
    let networkConfig: NetworkConfig;
    try {
      networkConfig = await this.signer.getNetworkConfig(requirements.network);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrNetworkMismatch, payer, message);
    }

    const speculativeRpcUrl = this.signer.getSpeculativeRpcUrl(requirements.network);
    if (speculativeRpcUrl) {
      return this.validateSpeculativeExecution(payload, requirements, speculativeRpcUrl);
    }

    return this.validateTargetedPreflight(payload, requirements, networkConfig.rpcUrl);
  }

  /**
   * Validate live preflight requirements via targeted RPC reads.
   *
   * @param payload - Exact Casper payload.
   * @param requirements - Payment requirements.
   * @param rpcUrl - RPC node URL.
   * @returns Invalid response or undefined.
   */
  private async validateTargetedPreflight(
    payload: ExactCasperPayload,
    requirements: PaymentRequirements,
    rpcUrl: string,
  ): Promise<VerifyResponse | undefined> {
    const payer = payload.authorization.from;
    const rpcClient = this.getRpcClient(rpcUrl);
    let tokenContractHash: string;

    try {
      const tokenContract = await getActiveContractForToken(rpcClient, requirements.asset);
      tokenContractHash = tokenContract.contractHash;
      const supportsTransferWithAuthorization = (tokenContract.entryPoints ?? []).some(
        entryPoint => entryPoint.name === TRANSFER_WITH_AUTHORIZATION_ENTRY_POINT,
      );
      if (!supportsTransferWithAuthorization) {
        return invalid(
          ErrUnsupportedAsset,
          payer,
          `missing ${TRANSFER_WITH_AUTHORIZATION_ENTRY_POINT}`,
        );
      }
      // CEP-18 balances and CEP-3009 used nonces live in these named dictionaries.
      const namedKeys = new Set((tokenContract.namedKeys ?? []).map(namedKey => namedKey.name));
      const missingDictionary = [BALANCES_DICTIONARY, USED_NONCES_DICTIONARY].find(
        name => !namedKeys.has(name),
      );
      if (missingDictionary) {
        return invalid(ErrUnsupportedAsset, payer, `missing ${missingDictionary} dictionary`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reason =
        error instanceof UnsupportedCasperAssetError ? ErrUnsupportedAsset : ErrPreflightFailed;
      return invalid(reason, payer, message);
    }

    try {
      const balance = await readDictionaryU256OrDefault(
        rpcClient,
        tokenContractHash,
        BALANCES_DICTIONARY,
        dictionaryKeyForAddress(payer),
      );
      if (balance < BigInt(requirements.amount)) {
        return invalid(ErrInsufficientBalance, payer);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrPreflightFailed, payer, message);
    }

    try {
      const usedNonce = await readDictionaryBool(
        rpcClient,
        tokenContractHash,
        USED_NONCES_DICTIONARY,
        dictionaryKeyForUsedNonces(payer, payload.authorization.nonce),
      );
      if (usedNonce) {
        return invalid(ErrAuthorizationUsed, payer, "authorization used or cancelled");
      }
    } catch (error) {
      if (!isMissingDictionaryItem(error)) {
        const message = error instanceof Error ? error.message : String(error);
        return invalid(ErrPreflightFailed, payer, message);
      }
    }

    return undefined;
  }

  /**
   * Validate the authorization with optional speculative execution.
   *
   * @param payload - Exact Casper payload.
   * @param requirements - Payment requirements.
   * @param speculativeRpcUrl - Speculative RPC node URL.
   * @returns Invalid response or undefined.
   */
  private async validateSpeculativeExecution(
    payload: ExactCasperPayload,
    requirements: PaymentRequirements,
    speculativeRpcUrl: string,
  ): Promise<VerifyResponse | undefined> {
    const payer = payload.authorization.from;
    try {
      const transaction = await this.buildTransferWithAuthorizationTransaction(
        payload,
        requirements,
        "deploy",
      );
      await this.signer.signTransaction(transaction, requirements.network);
      const deploy = transaction.getDeploy();
      if (!deploy) {
        return invalid(
          ErrSpeculativeExecutionFailed,
          payer,
          "buildFor1_5 did not produce a deploy",
        );
      }
      const result = await this.getSpeculativeClient(speculativeRpcUrl).speculativeExec(
        "1",
        deploy,
      );
      const v2ErrorMessage = result.executionResult?.errorMessage;
      if (v2ErrorMessage) {
        throw new Error(`speculative execution failed: ${v2ErrorMessage}`);
      }
      if (result.executionResult) {
        return undefined;
      }

      const rawJSON = result.rawJSON === undefined ? "" : `: ${JSON.stringify(result.rawJSON)}`;
      throw new Error(`speculative execution returned an unrecognized response: ${rawJSON}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return invalid(ErrSpeculativeExecutionFailed, payer, message);
    }
  }
}

/**
 * Build runtime args for the transfer_with_authorization entry point.
 *
 * @param payload - Exact Casper payload.
 * @returns Casper runtime args.
 */
function buildTransferWithAuthorizationArgs(payload: ExactCasperPayload) {
  const fromKey = Key.fromBytes(hexToBytes(payload.authorization.from)).result;
  const toKey = Key.fromBytes(hexToBytes(payload.authorization.to)).result;
  const signatureBytes = hexToBytes(payload.signature);
  const nonceBytes = hexToBytes(payload.authorization.nonce);
  const publicKey = PublicKey.fromHex(payload.publicKey);

  return Args.fromMap({
    from: CLValue.newCLKey(fromKey),
    to: CLValue.newCLKey(toKey),
    value: CLValue.newCLUInt256(payload.authorization.value),
    valid_after: CLValue.newCLUint64(Number(payload.authorization.validAfter)),
    valid_before: CLValue.newCLUint64(Number(payload.authorization.validBefore)),
    nonce: CLValue.newCLList(
      CLTypeUInt8,
      Array.from(nonceBytes).map(byte => CLValue.newCLUint8(byte)),
    ),
    public_key: CLValue.newCLPublicKey(publicKey),
    signature: CLValue.newCLList(
      CLTypeUInt8,
      Array.from(signatureBytes).map(byte => CLValue.newCLUint8(byte)),
    ),
  });
}
