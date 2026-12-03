import {
  scValToNative,
  Transaction,
  FeeBumpTransaction,
  Address,
  MuxedAccount,
  Operation,
  StrKey,
  xdr,
  rpc,
  TransactionBuilder,
  SignerKey,
  BASE_FEE,
} from "@stellar/stellar-sdk";
import { Api } from "@stellar/stellar-sdk/rpc";
import { STELLAR_WILDCARD_CAIP2 } from "../../constants";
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
   * Settles a payment by submitting the transaction on-chain.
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

    try {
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

      // SDK v16: `fee` is the inclusion buffer only; build() adds sorobanData.resourceFee()
      // from the settle-time simulation, so tx.fee = inclusionFeeStroops + minResourceFee.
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

      if (!confirmResult.success) {
        return {
          success: false,
          network: payload.accepted.network,
          transaction: txHash,
          errorReason: "settle_exact_stellar_transaction_failed",
          payer,
        };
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
      const functionName = invokeContractArgs.functionName.toString();

      const args = invokeContractArgs.args;
      if (contractAddress !== requirements.asset) {
        return { response: invalidVerifyResponse("invalid_exact_stellar_payload_wrong_asset") };
      }

      if (functionName !== "transfer" || args.length !== 3) {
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
   * Polls for transaction confirmation on Soroban.
   *
   * @param server - Soroban RPC server
   * @param txHash - Transaction hash to poll for
   * @param maxPollAttempts - Maximum number of polling attempts (default: 15)
   * @param delayMs - Delay between attempts in milliseconds (default: 1000)
   * @returns Result with success status
   */
  private async pollForTransaction(
    server: rpc.Server,
    txHash: string,
    maxPollAttempts = 15,
    delayMs = 1000,
  ): Promise<{ success: boolean }> {
    for (let i = 0; i < maxPollAttempts; i++) {
      try {
        const txResult = await server.getTransaction(txHash);

        if (txResult.status === "SUCCESS") {
          return { success: true };
        } else if (txResult.status === "FAILED") {
          return { success: false };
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

    // Timeout
    return { success: false };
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
    // Since [CAP-67](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0067.md), a transfer
    // to a muxed address puts the base account in the `to` topic and emits
    // Data: { amount, to_muxed_id }.
    const transferEvents: Array<{
      from: string;
      to: string;
      amount: bigint;
      toMuxedId?: string;
      toMemo: boolean;
    }> = [];

    // Parse events into
    for (const diagnosticEvent of events) {
      try {
        const event = diagnosticEvent.event;

        // Skip non-contract events
        if (event.type.name !== "contract") {
          continue;
        }

        const body = event.body.v0;
        const topics = body.topics;

        // Check if this is a transfer event (first topic is "transfer" symbol)
        if (topics.length < 3) {
          return invalidVerifyResponse(
            "invalid_exact_stellar_payload_event_not_transfer",
            fromAddress,
          );
        }

        const topic = topics[0];
        if (topic.type !== "scvSymbol") {
          return invalidVerifyResponse(
            "invalid_exact_stellar_payload_event_not_transfer",
            fromAddress,
          );
        }

        const symbol = topic.sym.toString();
        if (symbol !== "transfer") {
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

        // Extract from, to, and amount
        const from = scValToNative(topics[1]) as string;
        const to = scValToNative(topics[2]) as string;
        const data = parseTransferEventData(body.data);
        if (!data) {
          return invalidVerifyResponse(
            "invalid_exact_stellar_payload_event_malformed",
            fromAddress,
          );
        }

        transferEvents.push({ from, to, ...data });
      } catch (error: unknown) {
        if (error instanceof Error) {
          console.error("Error parsing diagnostic event:", error.message);
        } else {
          console.error("Error parsing diagnostic event:", String(error));
        }
        return invalidVerifyResponse("unexpected_verify_error", fromAddress);
      }
    }

    // If no transfer events are present, reject.
    if (transferEvents.length === 0) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_no_transfer_events", fromAddress);
    }

    if (transferEvents.length > 1) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_multiple_transfers", fromAddress);
    }

    const transferEvent = transferEvents[0];

    // Validate the transfer matches the expected sender, recipient, and amount
    if (transferEvent.from !== fromAddress) {
      return invalidVerifyResponse("invalid_exact_stellar_payload_event_wrong_from", fromAddress);
    }
    const expectedTo = splitMuxedAddress(toAddress);
    if (
      transferEvent.to !== expectedTo.base ||
      transferEvent.toMuxedId !== expectedTo.muxedId ||
      transferEvent.toMemo
    ) {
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
      // Only address-based credentials are allowed: legacy V1 or CAP-71 V2,
      // which the network accepts from Protocol 28 onward. Source-account and
      // delegated credentials are rejected.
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
      const rootInvocation = auth.rootInvocation;
      if (rootInvocation.subInvocations.length > 0) {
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

/**
 * Reads the data of a SEP-41 transfer event: a bare i128 amount, or the CAP-67
 * map `{ amount, to_muxed_id }`. The map shape is checked entry by entry, so a
 * missing or mistyped field is reported as malformed instead of being cast.
 *
 * CAP-67 allows three types for `to_muxed_id`: u64 for a muxed destination,
 * and string or bytes for a classic transaction memo. Only a u64 is a muxed id;
 * a memo is flagged so it can never satisfy an M... payTo.
 *
 * @param data - The event data
 * @returns The amount, the muxed id when it is a u64, and whether a memo was
 * present; or undefined when the data is not a valid transfer payload
 */
function parseTransferEventData(
  data: xdr.ScVal,
): { amount: bigint; toMuxedId?: string; toMemo: boolean } | undefined {
  if (data.type === "scvI128") {
    return { amount: scValToNative(data) as bigint, toMemo: false };
  }
  if (data.type !== "scvMap") {
    return undefined;
  }

  let amount: bigint | undefined;
  let toMuxedId: string | undefined;
  let toMemo = false;
  for (const entry of data.map ?? []) {
    const key = entry.key;
    if (key.type !== "scvSymbol") {
      return undefined;
    }
    const value = entry.val;
    switch (key.sym.toString()) {
      case "amount":
        if (amount !== undefined || value.type !== "scvI128") {
          return undefined;
        }
        amount = scValToNative(value) as bigint;
        break;
      case "to_muxed_id":
        if (toMuxedId !== undefined || toMemo) {
          return undefined;
        }
        if (value.type === "scvU64") {
          toMuxedId = value.u64.toString();
        } else if (value.type === "scvString" || value.type === "scvBytes") {
          toMemo = true;
        } else {
          return undefined;
        }
        break;
      default:
        return undefined;
    }
  }

  if (amount === undefined) {
    return undefined;
  }
  return { amount, toMuxedId, toMemo };
}

/**
 * Splits an M... address into its base G... account and muxed id.
 * Any other address is returned as is.
 *
 * @param address - The recipient address
 * @returns The base address, and the muxed id for an M... address
 */
function splitMuxedAddress(address: string): { base: string; muxedId?: string } {
  if (!StrKey.isValidMed25519PublicKey(address)) {
    return { base: address };
  }
  const muxed = MuxedAccount.fromAddress(address, "0");
  return { base: muxed.baseAccount().accountId(), muxedId: muxed.id() };
}
