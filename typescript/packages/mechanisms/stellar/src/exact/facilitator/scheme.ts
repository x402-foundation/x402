import {
  scValToNative,
  Transaction,
  FeeBumpTransaction,
  Address,
  Operation,
  xdr,
  rpc,
  TransactionBuilder,
  SignerKey,
  BASE_FEE,
  hash,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import {
  InMemoryPendingSettlementStore,
  type PendingSettlementStore,
} from "@x402/core/facilitator";
import { STELLAR_WILDCARD_CAIP2 } from "../../constants";
import { ErrSettlementPending } from "../../errors";
import { gatherAuthEntrySignatureStatus, getAddressCredentials } from "../../shared";
import { ExactStellarPayloadV2 } from "../../types";
import {
  getEstimatedLedgerCloseTimeSeconds,
  getRpcClient,
  getNetworkPassphrase,
  isStellarNetwork,
  RpcConfig,
} from "../../utils";
import type { FacilitatorStellarSigner } from "../../signer";
import type {
  Network,
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";

const DEFAULT_TIMEOUT_SECONDS = 60;
const SUPPORTED_X402_VERSION = 2;
const DEFAULT_MAX_TRANSACTION_FEE_STROOPS = 50_000;
const SIGNATURE_EXPIRATION_LEDGER_TOLERANCE = 2;

/**
 * Returns a round-robin selector for choosing which signer to use.
 * Each invocation returns a new selector with its own counter.
 *
 * @returns A function that selects the next address from the given array on each call
 */
const roundRobinSelectSigner = (): ((addresses: readonly string[]) => string) => {
  let index = 0;
  return addrs => addrs[index++ % addrs.length];
};

/**
 * Helper to create a `VerifyResponse` with `isValid: false`.
 *
 * @param reason - The error reason code
 * @param payer - Optional payer address
 * @param message - Optional human-readable detail for invalidMessage
 * @returns a `VerifyResponse` with `isValid: false` and the provided reason and (optional) payer
 */
export function invalidVerifyResponse(
  reason: string,
  payer?: string,
  message?: string,
): VerifyResponse {
  return { isValid: false, invalidReason: reason, payer, invalidMessage: message };
}

/**
 * Helper to create a `VerifyResponse` with `isValid: true`.
 *
 * @param payer - The payer address
 * @returns a `VerifyResponse` with `isValid: true` and the provided payer
 */
export function validVerifyResponse(payer: string): VerifyResponse {
  return { isValid: true, payer };
}

type VerifyResult = {
  response: VerifyResponse;
  /** Present only when simulation succeeded (used by settle to derive the fee + fresh Soroban data). */
  simResponse?: Api.SimulateTransactionSuccessResponse;
};

/**
 * Stellar facilitator implementation for the Exact payment scheme.
 */
export class ExactStellarScheme implements SchemeNetworkFacilitator {
  readonly scheme = "exact";
  readonly caipFamily = STELLAR_WILDCARD_CAIP2;

  public readonly signingAddresses: ReadonlySet<string>;
  public readonly areFeesSponsored: boolean;
  public readonly rpcConfig?: RpcConfig;
  public readonly maxTransactionFeeStroops: number;
  public readonly inclusionFeeStroops: number;
  public readonly feeBumpSigner?: FacilitatorStellarSigner;
  private readonly signerMap: Map<string, FacilitatorStellarSigner>;
  private readonly selectSigner: (addresses: readonly string[]) => string;
  /**
   * Addresses the facilitator-safety checks must treat as facilitator-controlled.
   * Deliberately a separate set from `signingAddresses`: that set also backs
   * signer *selection* (`signerMap.get(...)` in `settle()`), and `feeBumpSigner`
   * has no entry in `signerMap`, so merging it into `signingAddresses` directly
   * would let round-robin selection pick an address `settle()` can't sign with.
   */
  private readonly facilitatorSafetyAddresses: ReadonlySet<string>;
  private readonly pendingStore: PendingSettlementStore;

  /**
   * Creates a new ExactStellarScheme instance.
   *
   * @param signers - One or more Stellar signers managed by the facilitator for settlement
   * @param options - Configuration options
   * @param options.rpcConfig - Optional configuration with custom RPC and Horizon URLs
   * @param options.areFeesSponsored - Indicates if fees are sponsored (default: true). The spec
   *   currently only supports `true`; setting `false` here still constructs successfully, but the
   *   official client rejects any payment built against the resulting `areFeesSponsored: false`.
   * @param options.maxTransactionFeeStroops - Safety ceiling in stroops; verify rejects if the simulation-derived fee exceeds this (default: 50_000)
   * @param options.inclusionFeeStroops - Inclusion fee bid in stroops for the settlement transaction and the fee bump, on top of the resource fee (default: 100).
   *   Mainnet often needs more than the minimum for Soroban transactions to be included.
   * @param options.selectSigner - Callback to select which signer to use (default: round-robin)
   * @param options.feeBumpSigner - Optional signer used as fee source in a fee bump transaction wrapper.
   *   When provided, settle() wraps the inner transaction (signed by the selected signer) in a
   *   FeeBumpTransaction where the feeBumpSigner pays the fees, decoupling fee payment from sequence number management.
   * @param options.pendingSettlementStore - Store used to remember a broadcast-but-unconfirmed transaction so a retried settle reconciles against it instead of broadcasting a second one (default: a fresh in-memory store on this instance)
   * @returns ExactStellarScheme instance
   */
  constructor(
    signers: FacilitatorStellarSigner[],
    {
      rpcConfig,
      areFeesSponsored = true,
      maxTransactionFeeStroops = DEFAULT_MAX_TRANSACTION_FEE_STROOPS,
      inclusionFeeStroops = Number(BASE_FEE),
      selectSigner = roundRobinSelectSigner(),
      feeBumpSigner,
      pendingSettlementStore,
    }: {
      /** Optional configuration with custom RPC and Horizon URLs */
      rpcConfig?: RpcConfig;
      /** Indicates if fees are sponsored (default: true). See the constructor's own @param doc above: `false` is accepted here but not yet usable end-to-end. */
      areFeesSponsored?: boolean;
      /** Safety ceiling in stroops; verify rejects if the simulation-derived fee exceeds this (default: 50_000) */
      maxTransactionFeeStroops?: number;
      /** Inclusion fee bid in stroops for the settlement transaction and the fee bump (default: 100) */
      inclusionFeeStroops?: number;
      /** Optional callback to select which signer to use. Receives addresses array, returns selected address. Defaults to round-robin. */
      selectSigner?: (addresses: readonly string[]) => string;
      /** Optional signer used as fee source in a fee bump transaction wrapper. Decouples fee payment from sequence number management. */
      feeBumpSigner?: FacilitatorStellarSigner;
      /** Lets a retried settle for the same payload reconcile against an already-broadcast transaction instead of re-verifying and re-sending (see {@link PendingSettlementStore}). Defaults to a fresh in-memory store shared across all settle calls on this scheme instance. */
      pendingSettlementStore?: PendingSettlementStore;
    } = {},
  ) {
    // Validate signers and store their data
    if (!signers || signers.length === 0) {
      throw new Error("At least one signer is required");
    }
    this.signerMap = new Map(signers.map(s => [s.address, s]));
    this.signingAddresses = new Set(this.signerMap.keys());

    // Apply configuration options (with defaults)
    this.rpcConfig = rpcConfig;
    this.areFeesSponsored = areFeesSponsored ?? true;
    this.maxTransactionFeeStroops = maxTransactionFeeStroops ?? DEFAULT_MAX_TRANSACTION_FEE_STROOPS;
    this.inclusionFeeStroops = inclusionFeeStroops ?? Number(BASE_FEE);
    this.selectSigner = selectSigner ?? roundRobinSelectSigner();
    this.feeBumpSigner = feeBumpSigner;
    this.pendingStore = pendingSettlementStore ?? new InMemoryPendingSettlementStore();
    this.facilitatorSafetyAddresses = this.feeBumpSigner
      ? new Set([...this.signingAddresses, this.feeBumpSigner.address])
      : this.signingAddresses;
  }

  /**
   * Get mechanism-specific extra data for the supported kinds endpoint.
   * For Stellar, returns `areFeesSponsored` indicating to clients if they can expect fees to be sponsored.
   * As of now, the spec only supports `areFeesSponsored: true`.
   *
   * @param _ - The network identifier (unused, offset is network-agnostic)
   * @returns Extra data with the `areFeesSponsored` flag
   */
  getExtra(_: Network): Record<string, unknown> | undefined {
    return {
      areFeesSponsored: this.areFeesSponsored,
    };
  }

  /**
   * Get signer addresses used by this facilitator.
   * For Stellar, returns all facilitator addresses including the fee bump signer when configured.
   *
   * @param _ - The network identifier (unused for Stellar)
   * @returns Array containing all facilitator addresses
   */
  getSigners(_: string): string[] {
    const signers = [...this.signingAddresses];
    if (this.feeBumpSigner && !this.signingAddresses.has(this.feeBumpSigner.address)) {
      signers.push(this.feeBumpSigner.address);
    }
    return signers;
  }

  /**
   * Verifies a payment payload.
   *
   * @param payload - The payment payload to verify
   * @param requirements - The payment requirements
   * @returns Promise resolving to verification response
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    return (await this._verify(payload, requirements)).response;
  }

  /**
   * Settles a payment by submitting the transaction onchain.
   *
   * @param payload - The payment payload to settle
   * @param requirements - The payment requirements
   * @returns Promise resolving to settlement response
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const server = getRpcClient(requirements.network, this.rpcConfig);
    const networkPassphrase = getNetworkPassphrase(requirements.network);
    let payer: string | undefined;
    let txHash: string | undefined;

    // Keyed on a hash of the transaction the client signed: it covers the payer's
    // auth entry and nonce, and is unaffected by how the facilitator rebuilds the tx.
    const pendingKey = this.pendingKeyOf(payload, networkPassphrase);

    try {
      // Pending-settlement fast path: a prior settle for this exact payload broadcast
      // successfully but confirmation polling ran out of attempts. Reconcile against the
      // already-broadcast transaction instead of re-verifying and broadcasting a second
      // one: the second broadcast carries the same auth entry (same nonce), can only be
      // rejected by the chain, and would report that rejection as a terminal failure for
      // a payment that actually settled.
      if (pendingKey) {
        const cachedTxHash = await this.pendingStore.get(pendingKey);
        if (cachedTxHash) {
          // Remove before reconciling (rather than after) so a concurrent retry of the
          // same payload misses here instead of reconciling the same transaction twice.
          await this.pendingStore.delete(pendingKey);
          return await this.reconcilePendingSettlement(
            pendingKey,
            cachedTxHash,
            payload,
            requirements,
          );
        }
      }

      // Step 1: Verify payment before settlement
      const { response: verifyResult, simResponse } = await this._verify(payload, requirements);

      if (!verifyResult.isValid) {
        return {
          success: false,
          network: payload.accepted.network,
          transaction: "",
          errorReason: verifyResult.invalidReason ?? "verification_failed",
          errorMessage: verifyResult.invalidMessage,
          payer: verifyResult.payer,
        };
      }

      if (!simResponse) {
        return {
          success: false,
          network: payload.accepted.network,
          transaction: "",
          errorReason: "unexpected_settle_error",
          payer: verifyResult.payer,
        };
      }

      payer = verifyResult.payer!;

      // Step 2: Parse transaction envelope to extract the operation
      const stellarPayload = payload.payload as ExactStellarPayloadV2;
      const transaction = new Transaction(stellarPayload.transaction, networkPassphrase);
      const sorobanData = simResponse.transactionData.build();

      // Step 3: Extract operation
      const invokeOp = transaction.operations[0] as Operation.InvokeHostFunction;

      // Step 4: Rebuild transaction with facilitator as source and simulation-derived fee
      const signer = this.signerMap.get(this.selectSigner([...this.signingAddresses]));
      if (!signer) {
        return {
          success: false,
          network: payload.accepted.network,
          transaction: "",
          errorReason: "settle_exact_stellar_signer_selection_failed",
          payer,
        };
      }
      const facilitatorAccount = await server.getAccount(signer.address);

      // `fee` is the inclusion buffer. build() adds sorobanData.resourceFee from the settle simulation.
      const rebuiltTx = new TransactionBuilder(facilitatorAccount, {
        fee: String(this.inclusionFeeStroops),
        networkPassphrase,
        ledgerbounds: transaction.ledgerBounds,
        memo: transaction.memo,
        minAccountSequence: transaction.minAccountSequence,
        minAccountSequenceAge: transaction.minAccountSequenceAge,
        minAccountSequenceLedgerGap: transaction.minAccountSequenceLedgerGap,
        extraSigners: transaction.extraSigners?.map(signerKey =>
          SignerKey.encodeSignerKey(signerKey),
        ),
        sorobanData,
      })
        .setTimeout(requirements.maxTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)
        .addOperation(Operation.invokeHostFunction(invokeOp))
        .build();

      // Step 5: Sign inner transaction with the selected signer's key
      const { signedTxXdr, error: signError } = await signer.signTransaction(rebuiltTx.toXdr(), {
        networkPassphrase,
      });

      if (signError) {
        return {
          success: false,
          network: payload.accepted.network,
          transaction: "",
          errorReason: "settle_exact_stellar_transaction_signing_failed",
          payer,
        };
      }

      // Step 6: Optionally wrap in a fee bump transaction
      let txToSubmit: Transaction | FeeBumpTransaction;

      if (this.feeBumpSigner) {
        const signedInnerTx = TransactionBuilder.fromXdr(
          signedTxXdr,
          networkPassphrase,
        ) as Transaction;

        const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
          this.feeBumpSigner.address,
          // Same inclusion-only base fee; SDK adds the inner tx resource fee.
          String(this.inclusionFeeStroops),
          signedInnerTx,
          networkPassphrase,
        );

        const { signedTxXdr: signedFeeBumpXdr, error: feeBumpSignError } =
          await this.feeBumpSigner.signTransaction(feeBumpTx.toXdr(), { networkPassphrase });

        if (feeBumpSignError) {
          return {
            success: false,
            network: payload.accepted.network,
            transaction: "",
            errorReason: "settle_exact_stellar_fee_bump_signing_failed",
            payer,
          };
        }

        txToSubmit = TransactionBuilder.fromXdr(
          signedFeeBumpXdr,
          networkPassphrase,
        ) as FeeBumpTransaction;
      } else {
        txToSubmit = TransactionBuilder.fromXdr(signedTxXdr, networkPassphrase) as Transaction;
      }

      // Step 7: Submit transaction to network
      const sendResult = await server.sendTransaction(txToSubmit);

      if (sendResult.status !== "PENDING") {
        // TRY_AGAIN_LATER means nothing reached a ledger and nothing was spent, so
        // the caller can safely retry. Every other non-PENDING status (e.g. ERROR)
        // is terminal for this payload and must not be retried as-is.
        const isRetryable = sendResult.status === "TRY_AGAIN_LATER";
        const errorResultCode = sendResult.errorResult?.result.type;
        return {
          success: false,
          network: payload.accepted.network,
          transaction: "",
          errorReason: isRetryable
            ? "settle_exact_stellar_transaction_submission_retryable"
            : "settle_exact_stellar_transaction_submission_failed",
          errorMessage: `Soroban RPC sendTransaction returned status ${sendResult.status}${
            errorResultCode ? ` (${errorResultCode})` : ""
          }`,
          payer,
          extra: {
            rpcStatus: sendResult.status,
            retryable: isRetryable,
            latestLedger: sendResult.latestLedger,
            ...(errorResultCode ? { errorResultCode } : {}),
          },
        };
      }

      // Step 8: Poll for transaction confirmation
      txHash = sendResult.hash;
      const maxPollAttempts = requirements.maxTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      const confirmResult = await this.pollForTransaction(server, txHash, maxPollAttempts);

      if (confirmResult.status === "failed") {
        return {
          success: false,
          network: payload.accepted.network,
          transaction: txHash,
          errorReason: "settle_exact_stellar_transaction_failed",
          payer,
        };
      }

      if (confirmResult.status === "pending") {
        if (!pendingKey) {
          return {
            success: false,
            network: payload.accepted.network,
            transaction: txHash,
            errorReason: ErrSettlementPending,
            payer,
          };
        }
        return await this.recordPendingOrTerminal(
          pendingKey,
          txHash,
          payer,
          payload.accepted.network,
        );
      }

      // Step 9: Return success
      return {
        success: true,
        transaction: txHash,
        network: payload.accepted.network,
        payer: payer,
      };
    } catch (error) {
      console.error("Unexpected settlement error:", error);
      return {
        success: false,
        network: payload.accepted.network,
        transaction: txHash || "",
        errorReason: "unexpected_settle_error",
        payer,
      };
    }
  }

  /**
   * Internal verification that also returns the simulation result for settlement.
   *
   * @param payload - The payment payload to verify
   * @param requirements - The payment requirements
   * @returns Verification response and optional simulation result
   */
  private async _verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResult> {
    let fromAddress: string | undefined;
    try {
      // Step 1: Validate protocol version, scheme, and network
      if (payload.x402Version !== SUPPORTED_X402_VERSION) {
        return { response: invalidVerifyResponse("invalid_x402_version") };
      }

      if (payload.accepted.scheme !== "exact" || requirements.scheme !== "exact") {
        return { response: invalidVerifyResponse("unsupported_scheme") };
      }

      if (requirements.network !== payload.accepted.network) {
        return { response: invalidVerifyResponse("network_mismatch") };
      }
      if (!isStellarNetwork(requirements.network)) {
        return { response: invalidVerifyResponse("invalid_network") };
      }

      const networkPassphrase = getNetworkPassphrase(requirements.network);
      const server = getRpcClient(requirements.network, this.rpcConfig);

      // Step 2: Parse and decode transaction
      const stellarPayload = payload.payload as ExactStellarPayloadV2;
      if (!stellarPayload || typeof stellarPayload.transaction !== "string") {
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_malformed") };
      }

      let transaction: Transaction;
      try {
        transaction = new Transaction(stellarPayload.transaction, networkPassphrase);
      } catch (error) {
        console.error("Error parsing transaction:", error);
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_malformed") };
      }

      // Step 3: Validate transaction structure
      if (transaction.operations.length !== 1) {
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_wrong_operation") };
      }

      const operation = transaction.operations[0];
      if (operation.type !== "invokeHostFunction") {
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_wrong_operation") };
      }

      if (
        this.facilitatorSafetyAddresses.has(operation.source ?? "") ||
        this.facilitatorSafetyAddresses.has(transaction.source)
      ) {
        return {
          response: invalidVerifyResponse("invalid_exact_stellar_payload_unsafe_tx_or_op_source"),
        };
      }

      // Step 4: Extract and validate contract invocation details
      const invokeOp = operation as Operation.InvokeHostFunction;
      const func = invokeOp.func;

      if (!func || func.type !== "hostFunctionTypeInvokeContract") {
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_wrong_operation") };
      }

      // Step 5: Validate contract address and function name
      const invokeContractArgs = func.invokeContract;
      const contractAddress = Address.fromScAddress(invokeContractArgs.contractAddress).toString();

      const args = invokeContractArgs.args;
      if (contractAddress !== requirements.asset) {
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_wrong_asset") };
      }

      if (invokeContractArgs.functionName.toString() !== "transfer" || args.length !== 3) {
        return {
          response: invalidVerifyResponse("invalid_exact_stellar_payload_wrong_function_name"),
        };
      }

      // Step 6: Extract and validate transfer arguments
      fromAddress = scValToNative(args[0]) as string;
      const toAddress = scValToNative(args[1]) as string;
      const amount = scValToNative(args[2]) as bigint;

      if (this.facilitatorSafetyAddresses.has(fromAddress)) {
        return {
          response: invalidVerifyResponse("invalid_exact_stellar_payload_facilitator_is_payer"),
        };
      }

      if (toAddress !== requirements.payTo) {
        return {
          response: invalidVerifyResponse(
            "invalid_exact_stellar_payload_wrong_recipient",
            fromAddress,
          ),
        };
      }

      const expectedAmount = BigInt(requirements.amount);
      if (amount !== expectedAmount) {
        return {
          response: invalidVerifyResponse(
            "invalid_exact_stellar_payload_wrong_amount",
            fromAddress,
          ),
        };
      }

      // Step 7: Re-simulate to ensure transaction will succeed
      const simResponse = await server.simulateTransaction(transaction);
      if (!Api.isSimulationSuccess(simResponse)) {
        const errorMsg = simResponse.error ? `: ${simResponse.error}` : "";
        console.error("Simulation error:", errorMsg);
        return {
          response: invalidVerifyResponse(
            "invalid_exact_stellar_payload_simulation_failed",
            fromAddress,
          ),
        };
      }

      // Step 8: Validate the simulation-derived settlement fee against the safety ceiling
      const minResourceFee = parseInt(simResponse.minResourceFee, 10);
      const settlementFeeStroops = minResourceFee + this.inclusionFeeStroops;
      if (settlementFeeStroops > this.maxTransactionFeeStroops) {
        return {
          response: invalidVerifyResponse(
            "invalid_exact_stellar_payload_fee_exceeds_maximum",
            fromAddress,
            `simulation-derived fee ${settlementFeeStroops} stroops exceeds ceiling ${this.maxTransactionFeeStroops} stroops`,
          ),
        };
      }

      // Step 9: Validate simulation events for expected transfer only.
      const eventValidation = this.validateSimulationEvents(
        simResponse.events,
        fromAddress,
        requirements.payTo,
        expectedAmount,
        requirements.asset,
      );
      if (eventValidation) {
        return { response: eventValidation };
      }

      const latestLedger = await server.getLatestLedger();
      const currentLedger = latestLedger.sequence;
      const maxTimeoutSeconds = requirements.maxTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      const estimatedLedgerSeconds = await getEstimatedLedgerCloseTimeSeconds(
        requirements.network,
        this.rpcConfig,
      );
      const maxLedgerOffset = Math.ceil(maxTimeoutSeconds / estimatedLedgerSeconds);
      const maxLedger = currentLedger + maxLedgerOffset;

      // Step 10: Validate auth entries (structure, credential type, expiration, facilitator safety, and signature status).
      const authValidation = this.validateAuthEntries(
        invokeOp,
        this.facilitatorSafetyAddresses,
        fromAddress,
        maxLedger,
        transaction,
        simResponse,
      );
      if (authValidation) {
        return { response: authValidation };
      }

      return { response: validVerifyResponse(fromAddress), simResponse };
    } catch (error) {
      console.error("Unexpected verification error:", error);
      return { response: invalidVerifyResponse("unexpected_verify_error", fromAddress) };
    }
  }

  /**
   * Derives the pending-settlement key for a payload: the SHA-256 of the
   * transaction XDR the client signed. That transaction carries the payer's auth
   * entry (and its nonce), so the key identifies the payment independently of the
   * transaction the facilitator rebuilds for settlement.
   *
   * @param payload - The payment payload to derive the key from
   * @param networkPassphrase - The network passphrase the transaction is bound to
   * @returns The key, or undefined when the payload transaction cannot be decoded
   *   (which only disables the fast path; verify still reports the malformed payload)
   */
  private pendingKeyOf(payload: PaymentPayload, networkPassphrase: string): string | undefined {
    try {
      const stellarPayload = payload.payload as ExactStellarPayloadV2;
      if (!stellarPayload || typeof stellarPayload.transaction !== "string") {
        return undefined;
      }
      // Parsing validates the XDR before it is hashed.
      new Transaction(stellarPayload.transaction, networkPassphrase);
      return Buffer.from(hash(stellarPayload.transaction)).toString("hex");
    } catch {
      return undefined;
    }
  }

  /**
   * Best-effort extraction of the payer address from the payload transaction, for
   * the `payer` field of a reconciled settle response. The payload already
   * broadcast successfully, so a decode failure here must not block reconciliation.
   *
   * @param payload - The payment payload
   * @param networkPassphrase - The network passphrase the transaction is bound to
   * @returns The payer address, or undefined when it cannot be extracted
   */
  private payerOfPayload(payload: PaymentPayload, networkPassphrase: string): string | undefined {
    try {
      const stellarPayload = payload.payload as ExactStellarPayloadV2;
      const transaction = new Transaction(stellarPayload.transaction, networkPassphrase);
      const invokeOp = transaction.operations[0] as Operation.InvokeHostFunction | undefined;
      const func = invokeOp?.func;
      if (!func || func.type !== "hostFunctionTypeInvokeContract") {
        return undefined;
      }
      const args = func.invokeContract.args;
      if (args.length !== 3) {
        return undefined;
      }
      return scValToNative(args[0]) as string;
    } catch {
      return undefined;
    }
  }

  /**
   * Persists `txHash` under `key` in the pending-settlement store so a subsequent
   * settle attempt for the same payload reconciles against it instead of
   * re-verifying and re-broadcasting, then returns the `settlement_pending`
   * response carrying that hash.
   *
   * If the store write itself fails, a later retry has no record to reconcile
   * against, so returning `settlement_pending` would let it blindly re-verify and
   * broadcast a second transaction. In that case this returns a terminal failure
   * (`settle_exact_stellar_transaction_failed`) that still carries `txHash` for
   * manual reconciliation.
   *
   * @param key - Pending-settlement key for this payload
   * @param txHash - The broadcast transaction hash to persist and report
   * @param payer - The payer address
   * @param network - Network the transaction was broadcast to
   * @returns The settlement_pending or terminal SettleResponse
   */
  private async recordPendingOrTerminal(
    key: string,
    txHash: string,
    payer: string | undefined,
    network: PaymentRequirements["network"],
  ): Promise<SettleResponse> {
    try {
      await this.pendingStore.set(key, txHash);
    } catch (storeError) {
      return {
        success: false,
        network,
        transaction: txHash,
        errorReason: "settle_exact_stellar_transaction_failed",
        errorMessage: `settlement_pending, but failed to persist for retry: ${
          storeError instanceof Error ? storeError.message : String(storeError)
        }`,
        payer,
      };
    }
    return {
      success: false,
      network,
      transaction: txHash,
      errorReason: ErrSettlementPending,
      payer,
    };
  }

  /**
   * Reconciles a retried settle against a transaction a prior attempt already
   * broadcast: polls the cached hash only, without re-verifying or broadcasting.
   *
   * @param key - Pending-settlement key for this payload
   * @param cachedTxHash - The transaction hash the prior attempt broadcast
   * @param payload - The payment payload
   * @param requirements - The payment requirements
   * @returns The reconciled settlement response
   */
  private async reconcilePendingSettlement(
    key: string,
    cachedTxHash: string,
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const network = payload.accepted.network;
    const server = getRpcClient(network, this.rpcConfig);
    const payer = this.payerOfPayload(payload, getNetworkPassphrase(network));
    const maxPollAttempts = requirements.maxTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;

    const confirmResult = await this.pollForTransaction(server, cachedTxHash, maxPollAttempts);

    if (confirmResult.status === "failed") {
      return {
        success: false,
        network,
        transaction: cachedTxHash,
        errorReason: "settle_exact_stellar_transaction_failed",
        payer,
      };
    }

    if (confirmResult.status === "pending") {
      return await this.recordPendingOrTerminal(key, cachedTxHash, payer, network);
    }

    try {
      await this.pendingStore.delete(key);
    } catch {
      // Best-effort cleanup; the confirmed settlement below is correct regardless
      // and must not be masked by a storage hiccup. A stale entry merely lingers
      // until TTL expiry.
    }

    return {
      success: true,
      transaction: cachedTxHash,
      network,
      payer,
    };
  }

  /**
   * Polls for transaction confirmation on Soroban.
   *
   * @param server - Soroban RPC server
   * @param txHash - Transaction hash to poll for
   * @param maxPollAttempts - Maximum number of polling attempts (default: 15)
   * @param delayMs - Delay between attempts in milliseconds (default: 1000)
   * @returns Confirmation status: "success", "failed" when the ledger reports FAILED, or
   *   "pending" when the poll budget ran out before a final status was observed
   */
  private async pollForTransaction(
    server: rpc.Server,
    txHash: string,
    maxPollAttempts = 15,
    delayMs = 1000,
  ): Promise<{ status: "success" | "failed" | "pending" }> {
    for (let i = 0; i < maxPollAttempts; i++) {
      try {
        const txResult = await server.getTransaction(txHash);

        if (txResult.status === "SUCCESS") {
          return { status: "success" };
        } else if (txResult.status === "FAILED") {
          return { status: "failed" };
        }

        // Transaction still pending, wait and retry
        await new Promise(resolve => setTimeout(resolve, delayMs));
      } catch (error: unknown) {
        if (error instanceof Error && !error.message.includes("NOT_FOUND")) {
          console.warn(`Poll attempt ${i} failed:`, error);
        }
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    // Timeout: the transaction may still be included in a later ledger
    return { status: "pending" };
  }

  /**
   * Validates simulation events for transfer correctness.
   * Ensures there is exactly one token transfer event, the transfer matches the
   * expected sender, recipient, amount, and asset (contract address), and the
   * facilitator address is not involved in the transfer.
   *
   * @param events - The array of DiagnosticEvent objects from the simulation
   * @param fromAddress - The payer's address
   * @param toAddress - The recipient's address
   * @param expectedAmount - The expected transfer amount
   * @param expectedAsset - The expected token contract address
   * @returns undefined if the validation succeeds, otherwise an invalid VerifyResponse
   */
  private validateSimulationEvents(
    events: xdr.DiagnosticEvent[],
    fromAddress: string,
    toAddress: string,
    expectedAmount: bigint,
    expectedAsset: string,
  ): VerifyResponse | undefined {
    // Soroban token transfer events follow the [CAP-46](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0046-06.md) format:
    // Topic: ["transfer", from, to], Data: amount
    const transferEvents: Array<{
      from: string;
      to: string;
      amount: bigint;
    }> = [];

    for (const diagnosticEvent of events) {
      try {
        const event = diagnosticEvent.event;

        if (event.type.name !== "contract") {
          continue;
        }

        const body = event.body.v0;
        const topics = body.topics;

        const topic = topics[0];
        if (
          topics.length < 3 ||
          topic.type !== "scvSymbol" ||
          topic.sym.toString() !== "transfer"
        ) {
          return invalidVerifyResponse(
            "invalid_exact_stellar_payload_event_not_transfer",
            fromAddress,
          );
        }

        const contractIdHash = event.contractId;
        if (!contractIdHash)
          return invalidVerifyResponse(
            "invalid_exact_stellar_payload_event_missing_contract_id",
            fromAddress,
          );
        const eventContractAddress = Address.fromScAddress(
          xdr.ScAddress.scAddressTypeContract(contractIdHash),
        ).toString();
        if (eventContractAddress !== expectedAsset) {
          return invalidVerifyResponse(
            "invalid_exact_stellar_payload_event_wrong_asset",
            fromAddress,
          );
        }

        const from = scValToNative(topics[1]) as string;
        const to = scValToNative(topics[2]) as string;
        const amount = scValToNative(body.data) as bigint;

        transferEvents.push({ from, to, amount });
      } catch (error: unknown) {
        if (error instanceof Error) {
          console.error("Error parsing diagnostic event:", error.message);
        } else {
          console.error("Error parsing diagnostic event:", String(error));
        }
        return invalidVerifyResponse("unexpected_verify_error", fromAddress);
      }
    }

    if (transferEvents.length === 0) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_no_transfer_events", fromAddress);
    }

    if (transferEvents.length > 1) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_multiple_transfers", fromAddress);
    }

    const transferEvent = transferEvents[0];

    if (transferEvent.from !== fromAddress) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_event_wrong_from", fromAddress);
    }
    if (transferEvent.to !== toAddress) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_event_wrong_to", fromAddress);
    }
    if (transferEvent.amount !== expectedAmount) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_event_wrong_amount", fromAddress);
    }

    return undefined;
  }

  /**
   * Validates authorization entries: structure, credential type, expiration,
   * facilitator safety, no sub-invocations, and that the payer has signed and
   * no other signatures are pending (per simulation).
   *
   * @param invokeOp - The invoke host function operation
   * @param facilitatorAddresses - Set of all facilitator addresses
   * @param fromAddress - The payer's address (for error reporting)
   * @param maxLedger - The maximum allowed expiration ledger
   * @param transaction - The full transaction (for signature status)
   * @param simResponse - The simulation result (used to interpret auth entry signatures)
   * @returns Invalid VerifyResponse when validation fails
   */
  private validateAuthEntries(
    invokeOp: Operation.InvokeHostFunction,
    facilitatorAddresses: ReadonlySet<string>,
    fromAddress: string,
    maxLedger: number,
    transaction: Transaction,
    simResponse: Api.SimulateTransactionSuccessResponse,
  ): VerifyResponse | undefined {
    if (!invokeOp.auth || invokeOp.auth.length === 0) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_no_auth_entries", fromAddress);
    }

    for (const auth of invokeOp.auth) {
      // Only V1 and CAP-71 V2 address credentials. Source-account and delegated arms are rejected.
      const addressCredentials = getAddressCredentials(auth.credentials);
      if (!addressCredentials) {
        return invalidVerifyResponse(
          "invalid_exact_stellar_payload_unsupported_credential_type",
          fromAddress,
        );
      }

      const authAddress = Address.fromScAddress(addressCredentials.address).toString();

      // Facilitator must not appear in auth entries
      if (facilitatorAddresses.has(authAddress)) {
        return invalidVerifyResponse(
          "invalid_exact_stellar_payload_facilitator_in_auth",
          fromAddress,
        );
      }

      // Check signature expiration is within allowed window (with ledger tolerance for RPC skew)
      const expirationLedger = addressCredentials.signatureExpirationLedger;
      if (expirationLedger > maxLedger + SIGNATURE_EXPIRATION_LEDGER_TOLERANCE) {
        return invalidVerifyResponse(
          "invalid_exact_stellar_signature_expiration_too_far",
          fromAddress,
        );
      }

      // No sub-invocations allowed
      if (auth.rootInvocation.subInvocations.length > 0) {
        return invalidVerifyResponse(
          "invalid_exact_stellar_payload_has_subinvocations",
          fromAddress,
        );
      }
    }

    const authStatus = gatherAuthEntrySignatureStatus({
      transaction,
      simulationResponse: simResponse,
    });
    if (!authStatus.alreadySigned.includes(fromAddress)) {
      return invalidVerifyResponse(
        "invalid_exact_stellar_payload_missing_payer_signature",
        fromAddress,
      );
    }
    if (authStatus.pendingSignature.length > 0) {
      return invalidVerifyResponse(
        "invalid_exact_stellar_payload_unexpected_pending_signatures",
        fromAddress,
      );
    }

    return undefined;
  }
}
