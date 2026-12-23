import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  parseTransferCheckedInstruction as parseTransferCheckedInstructionToken,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  findAssociatedTokenPda,
  parseTransferCheckedInstruction as parseTransferCheckedInstruction2022,
  TOKEN_2022_PROGRAM_ADDRESS,
} from "@solana-program/token-2022";
import {
  decompileTransactionMessage,
  getCompiledTransactionMessageDecoder,
  type Address,
} from "@solana/kit";
import type {
  PaymentPayload,
  PaymentRequirements,
  SchemeNetworkFacilitator,
  SettleResponse,
  VerifyResponse,
} from "@x402/core/types";
import type { PaymentPayloadV1, PaymentRequirementsV1 } from "@x402/core/types/v1";
import {
  LIGHTHOUSE_PROGRAM_ADDRESS,
  MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
  MEMO_PROGRAM_ADDRESS,
} from "../../../constants";
import {
  ErrTransactionSizeExceeded,
  ErrUnsupportedTransactionVersion,
  TRANSACTION_V1_BUDGET_REASONS,
} from "../../facilitator/errors";
import { SettlementCache } from "../../../settlement-cache";
import type { FacilitatorSvmSigner } from "../../../signer";
import type { ExactSvmPayloadV1 } from "../../../types";
import {
  decodeTransactionFromPayload,
  getTokenPayerFromTransaction,
  isAcceptedTransactionVersion,
  normalizeAcceptedTransactionVersions,
  peekWireTransactionVersion,
  transactionMessageHash,
} from "../../../utils";
import {
  checkTransactionV1Budget,
  readTransactionV1Config,
  transactionSizeExceeded,
} from "../../../transactionV1";
import { staticTransferIndex } from "../../facilitator/scheme";
import { verifyRequiredSignatures } from "../../facilitator/signatureVerification";
import { assertFeePayerIsolatedFromInstructions } from "../../facilitator/smartWalletVerification";

const compiledMessageDecoder = getCompiledTransactionMessageDecoder();

const IX_TOKEN_TRANSFER_CHECKED = 12;

/**
 * Configuration options for ExactSvmSchemeV1.
 */
export type ExactSvmSchemeV1Options = {
  /**
   * Transaction message versions this facilitator accepts, advertised as
   * `extra.transactionVersions` in `/supported`. A message of any other
   * version is rejected with `unsupported_transaction_version`; a legacy
   * message is accepted exactly when version 0 is. Narrow it to `[0]` for a
   * sponsor whose signer or RPC does not yet handle version 1.
   *
   * Default: `[0, 1]`
   */
  transactionVersions?: readonly (0 | 1)[];
};

/**
 * SVM facilitator implementation for the Exact payment scheme (V1).
 */
export class ExactSvmSchemeV1 implements SchemeNetworkFacilitator {
  readonly scheme = "exact";
  readonly caipFamily = "solana:*";

  private readonly settlementCache: SettlementCache;
  private readonly transactionVersions: readonly (0 | 1)[];

  /**
   * Creates a new ExactSvmFacilitatorV1 instance.
   *
   * @param signer - The SVM RPC client for facilitator operations
   * @param settlementCache - Optional shared settlement cache (one is created if omitted)
   * @param options - Optional facilitator configuration
   * @returns ExactSvmFacilitatorV1 instance
   */
  constructor(
    private readonly signer: FacilitatorSvmSigner,
    settlementCache?: SettlementCache,
    options?: ExactSvmSchemeV1Options,
  ) {
    this.settlementCache = settlementCache ?? new SettlementCache();
    this.transactionVersions = normalizeAcceptedTransactionVersions(options?.transactionVersions);
  }

  /**
   * Get mechanism-specific extra data for the supported kinds endpoint.
   * For SVM, this includes a randomly selected fee payer address.
   * Random selection distributes load across multiple signers.
   *
   * @param _ - The network identifier (unused for SVM)
   * @returns Extra data with feePayer address
   */
  getExtra(_: string): Record<string, unknown> | undefined {
    // Randomly select from available signers to distribute load
    const addresses = this.signer.getAddresses();
    const randomIndex = Math.floor(Math.random() * addresses.length);

    return {
      feePayer: addresses[randomIndex],
      transactionVersions: [...this.transactionVersions],
    };
  }

  /**
   * Get signer addresses used by this facilitator.
   * For SVM, returns all available fee payer addresses.
   *
   * @param _ - The network identifier (unused for SVM)
   * @returns Array of fee payer addresses
   */
  getSigners(_: string): string[] {
    return [...this.signer.getAddresses()];
  }

  /**
   * Verifies a payment payload (V1).
   *
   * @param payload - The payment payload to verify
   * @param requirements - The payment requirements
   * @returns Promise resolving to verification response
   */
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    const requirementsV1 = requirements as unknown as PaymentRequirementsV1;
    const payloadV1 = payload as unknown as PaymentPayloadV1;
    const exactSvmPayload = payload.payload as ExactSvmPayloadV1;

    // Step 1: Validate Payment Requirements
    if (payloadV1.scheme !== "exact" || requirements.scheme !== "exact") {
      return {
        isValid: false,
        invalidReason: "unsupported_scheme",
        payer: "",
      };
    }

    if (payloadV1.network !== requirements.network) {
      return {
        isValid: false,
        invalidReason: "network_mismatch",
        payer: "",
      };
    }

    if (!requirementsV1.extra?.feePayer || typeof requirementsV1.extra.feePayer !== "string") {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_missing_fee_payer",
        payer: "",
      };
    }

    // Verify that the requested feePayer is managed by this facilitator
    const signerAddresses = this.signer.getAddresses().map(addr => addr.toString());
    if (!signerAddresses.includes(requirementsV1.extra.feePayer)) {
      return {
        isValid: false,
        invalidReason: "fee_payer_not_managed_by_facilitator",
        payer: "",
      };
    }

    // Step 2: Parse and Validate Transaction Structure
    // Read the version from the raw bytes first so a newer wire format is
    // reported as unsupported however the installed decoder handles it.
    const wireVersion = peekWireTransactionVersion(exactSvmPayload.transaction);
    if (
      wireVersion !== undefined &&
      !isAcceptedTransactionVersion(wireVersion, this.transactionVersions)
    ) {
      return {
        isValid: false,
        invalidReason: ErrUnsupportedTransactionVersion,
        payer: "",
      };
    }

    let transaction;
    try {
      transaction = decodeTransactionFromPayload(exactSvmPayload);
    } catch {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_transaction_could_not_be_decoded",
        payer: "",
      };
    }

    let compiled;
    try {
      compiled = compiledMessageDecoder.decode(transaction.messageBytes);
    } catch {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_transaction_could_not_be_decoded",
        payer: "",
      };
    }

    // Reject any message version this verifier does not model before touching
    // signatures or instructions (its compute budget checks read the
    // ComputeBudget instructions of legacy and version 0 messages and the
    // config of version 1 messages).
    if (!isAcceptedTransactionVersion(compiled.version, this.transactionVersions)) {
      return {
        isValid: false,
        invalidReason: ErrUnsupportedTransactionVersion,
        payer: "",
      };
    }

    // Size limit of the message version (§1.5): 1232 bytes for legacy and
    // version 0, 4096 for version 1. The decoder accepts larger payloads.
    if (transactionSizeExceeded(exactSvmPayload.transaction, compiled.version)) {
      return {
        isValid: false,
        invalidReason: ErrTransactionSizeExceeded,
        payer: "",
      };
    }

    const signatureCheck = await verifyRequiredSignatures(
      transaction,
      compiled,
      requirementsV1.extra.feePayer,
    );
    if (!signatureCheck.ok) {
      return {
        isValid: false,
        invalidReason: signatureCheck.invalidReason,
        payer: "",
      };
    }

    let decompiled;
    try {
      decompiled = decompileTransactionMessage(compiled);
    } catch {
      // v1 has no ALT resolution; reject lookup-table transactions cleanly
      // rather than throwing out of verify().
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_transaction_could_not_be_decoded",
        payer: "",
      };
    }
    const instructions = decompiled.instructions ?? [];
    const transferIndex = staticTransferIndex(compiled.version);

    if (compiled.version === 1) {
      const violation = checkTransactionV1Budget(
        readTransactionV1Config(compiled),
        (instructions as ReadonlyArray<{ programAddress: Address }>).map(ix =>
          ix.programAddress.toString(),
        ),
        { maxPriceMicroLamports: MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS },
      );
      if (violation) {
        return {
          isValid: false,
          invalidReason: TRANSACTION_V1_BUDGET_REASONS[violation],
          payer: "",
        };
      }
    }

    // Allow the transfer plus up to three optional instructions:
    // - transfer alone
    // - + Lighthouse or Memo
    // - + Lighthouse + Lighthouse or Memo
    // - + Lighthouse + Lighthouse + Memo
    // See: https://github.com/x402-foundation/x402/issues/828
    if (instructions.length < transferIndex + 1 || instructions.length > transferIndex + 4) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_transaction_instructions_length",
        payer: "",
      };
    }

    // Step 3: Verify Compute Budget Instructions
    if (transferIndex === 2) {
      try {
        this.verifyComputeLimitInstruction(instructions[0] as never);
        this.verifyComputePriceInstruction(instructions[1] as never);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return {
          isValid: false,
          invalidReason: errorMessage,
          payer: "",
        };
      }
    }

    const payer = getTokenPayerFromTransaction(transaction);
    if (!payer) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_no_transfer_instruction",
        payer: "",
      };
    }

    // Step 4: Verify Transfer Instruction
    const transferIx = instructions[transferIndex];
    const programAddress = transferIx.programAddress.toString();

    if (
      programAddress !== TOKEN_PROGRAM_ADDRESS.toString() &&
      programAddress !== TOKEN_2022_PROGRAM_ADDRESS.toString()
    ) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_no_transfer_instruction",
        payer,
      };
    }

    // parseTransferCheckedInstruction does not assert discriminator 12.
    const ixData = transferIx.data;
    if (!ixData || ixData.length < 10 || ixData[0] !== IX_TOKEN_TRANSFER_CHECKED) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_no_transfer_instruction",
        payer,
      };
    }

    // Parse the transfer instruction using the appropriate library helper
    let parsedTransfer;
    try {
      if (programAddress === TOKEN_PROGRAM_ADDRESS.toString()) {
        parsedTransfer = parseTransferCheckedInstructionToken(transferIx as never);
      } else {
        parsedTransfer = parseTransferCheckedInstruction2022(transferIx as never);
      }
    } catch {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_no_transfer_instruction",
        payer,
      };
    }

    // A compiled message has no per-instruction signer flag: any instruction that
    // lists the fee payer gets it as a writable signer, so no instruction may.
    try {
      assertFeePayerIsolatedFromInstructions(instructions, requirementsV1.extra.feePayer);
    } catch {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_transaction_fee_payer_transferring_funds",
        payer,
      };
    }

    // Verify that the facilitator's signers are not transferring their own funds
    // SECURITY: Prevent facilitator from signing away their own tokens
    const authorityAddress = parsedTransfer.accounts.authority.address.toString();
    if (signerAddresses.includes(authorityAddress)) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_transaction_fee_payer_transferring_funds",
        payer,
      };
    }

    // Verify mint address matches requirements
    const mintAddress = parsedTransfer.accounts.mint.address.toString();
    if (mintAddress !== requirements.asset) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_mint_mismatch",
        payer,
      };
    }

    // Verify destination ATA matches expected ATA for payTo address
    const destATA = parsedTransfer.accounts.destination.address.toString();
    try {
      const [expectedDestATA] = await findAssociatedTokenPda({
        mint: requirements.asset as Address,
        owner: requirements.payTo as Address,
        tokenProgram:
          programAddress === TOKEN_PROGRAM_ADDRESS.toString()
            ? (TOKEN_PROGRAM_ADDRESS as Address)
            : (TOKEN_2022_PROGRAM_ADDRESS as Address),
      });

      if (destATA !== expectedDestATA.toString()) {
        return {
          isValid: false,
          invalidReason: "invalid_exact_svm_payload_recipient_mismatch",
          payer,
        };
      }
    } catch {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_recipient_mismatch",
        payer,
      };
    }

    // Verify transfer amount exactly matches requirements
    const amount = parsedTransfer.data.amount;
    if (amount !== BigInt(requirementsV1.maxAmountRequired)) {
      return {
        isValid: false,
        invalidReason: "invalid_exact_svm_payload_amount_mismatch",
        payer,
      };
    }

    // Step 5: Verify optional instructions (if present)
    // Allowed optional programs: Lighthouse (wallet protection) and Memo (uniqueness)
    const optionalInstructions = instructions.slice(transferIndex + 1);
    const invalidReasonByIndex = [
      "invalid_exact_svm_payload_unknown_fourth_instruction",
      "invalid_exact_svm_payload_unknown_fifth_instruction",
      "invalid_exact_svm_payload_unknown_sixth_instruction",
    ];

    for (let i = 0; i < optionalInstructions.length; i += 1) {
      const programAddress = optionalInstructions[i].programAddress.toString();
      if (
        programAddress === LIGHTHOUSE_PROGRAM_ADDRESS ||
        programAddress === MEMO_PROGRAM_ADDRESS
      ) {
        continue;
      }

      return {
        isValid: false,
        invalidReason:
          invalidReasonByIndex[i] ?? "invalid_exact_svm_payload_unknown_optional_instruction",
        payer,
      };
    }

    // Step 5b: Verify memo content matches extra.memo when present
    const expectedMemo = requirementsV1.extra?.memo as string | undefined;
    if (expectedMemo) {
      const memoInstructions = optionalInstructions.filter(
        ix => ix.programAddress.toString() === MEMO_PROGRAM_ADDRESS,
      );
      if (memoInstructions.length !== 1) {
        return {
          isValid: false,
          invalidReason: "invalid_exact_svm_payload_memo_count",
          payer,
        };
      }
      const memoData = memoInstructions[0].data;
      const actualMemo = memoData ? new TextDecoder().decode(new Uint8Array(memoData)) : "";
      if (actualMemo !== expectedMemo) {
        return {
          isValid: false,
          invalidReason: "invalid_exact_svm_payload_memo_mismatch",
          payer,
        };
      }
    }

    // Step 6: Simulate Transaction
    // CRITICAL: Simulation proves transaction will succeed (catches insufficient balance, invalid accounts, etc)
    // Signatures are verified locally; the fee-payer slot is unsigned until settle.
    try {
      // Simulate to verify transaction would succeed
      await this.signer.simulateTransaction(exactSvmPayload.transaction, requirements.network);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        isValid: false,
        invalidReason: "transaction_simulation_failed",
        invalidMessage: errorMessage,
        payer,
      };
    }

    return {
      isValid: true,
      invalidReason: undefined,
      payer,
    };
  }

  /**
   * Settles a payment by submitting the transaction (V1).
   * Ensures the correct signer is used based on the feePayer specified in requirements.
   *
   * @param payload - The payment payload to settle
   * @param requirements - The payment requirements
   * @returns Promise resolving to settlement response
   */
  async settle(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    const payloadV1 = payload as unknown as PaymentPayloadV1;
    const exactSvmPayload = payload.payload as ExactSvmPayloadV1;

    // Decode the transaction to compute the message hash used as the cache key.
    // Must remain synchronous (before any await) so concurrent settle calls for
    // the same payment are caught before any async work begins.
    let txKey: string | undefined;
    let decodedTx: ReturnType<typeof decodeTransactionFromPayload> | undefined;
    try {
      decodedTx = decodeTransactionFromPayload(exactSvmPayload);
      txKey = transactionMessageHash(decodedTx);
    } catch {
      txKey = undefined;
    }
    if (decodedTx) {
      try {
        const compiled = compiledMessageDecoder.decode(decodedTx.messageBytes);
        if (!isAcceptedTransactionVersion(compiled.version, this.transactionVersions)) {
          return {
            success: false,
            network: payloadV1.network,
            transaction: "",
            errorReason: ErrUnsupportedTransactionVersion,
            payer: "",
          };
        }
      } catch {
        // Verification below owns the canonical malformed-message error. Keep
        // the cache key so decode stubs and future decoder failures do not
        // accidentally disable deduplication.
      }
    }

    // Duplicate settlement check keyed on message hash (immune to mutable fee-payer sig at slot 0).
    if (txKey && this.settlementCache.isDuplicate(txKey)) {
      let payer = "";
      try {
        payer = getTokenPayerFromTransaction(decodedTx!) || "";
      } catch {
        payer = "";
      }
      return {
        success: false,
        network: payloadV1.network,
        transaction: "",
        errorReason: "duplicate_settlement",
        payer,
      };
    }

    const valid = await this.verify(payload, requirements);
    if (!valid.isValid) {
      if (txKey) {
        this.settlementCache.delete(txKey);
      }
      return {
        success: false,
        network: payloadV1.network,
        transaction: "",
        errorReason: valid.invalidReason ?? "verification_failed",
        errorMessage: valid.invalidMessage,
        payer: valid.payer || "",
      };
    }

    txKey ??= transactionMessageHash(decodeTransactionFromPayload(exactSvmPayload));

    try {
      // Extract feePayer from requirements (already validated in verify)
      const feePayer = requirements.extra.feePayer as Address;

      // Sign transaction with the feePayer's signer
      const fullySignedTransaction = await this.signer.signTransaction(
        exactSvmPayload.transaction,
        feePayer,
        requirements.network,
      );

      // Send transaction to network
      const signature = await this.signer.sendTransaction(
        fullySignedTransaction,
        requirements.network,
      );

      // Wait for confirmation
      await this.signer.confirmTransaction(signature, requirements.network);

      return {
        success: true,
        transaction: signature,
        network: payloadV1.network,
        payer: valid.payer,
      };
    } catch (error) {
      // Allow retry before TTL; blockhash may still be valid.
      this.settlementCache.delete(txKey);
      console.error("Failed to settle transaction:", error);
      return {
        success: false,
        errorReason: "transaction_failed",
        transaction: "",
        network: payloadV1.network,
        payer: valid.payer || "",
      };
    }
  }

  /**
   * Verify compute limit instruction
   *
   * @param instruction - The compute limit instruction
   * @param instruction.programAddress - Program address
   * @param instruction.data - Instruction data bytes
   */
  private verifyComputeLimitInstruction(instruction: {
    programAddress: Address;
    data?: Readonly<Uint8Array>;
  }): void {
    const programAddress = instruction.programAddress.toString();

    if (
      programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS.toString() ||
      !instruction.data ||
      instruction.data[0] !== 2
    ) {
      throw new Error(
        "invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction",
      );
    }

    try {
      parseSetComputeUnitLimitInstruction(instruction as never);
    } catch {
      throw new Error(
        "invalid_exact_svm_payload_transaction_instructions_compute_limit_instruction",
      );
    }
  }

  /**
   * Verify compute price instruction
   *
   * @param instruction - The compute price instruction
   * @param instruction.programAddress - Program address
   * @param instruction.data - Instruction data bytes
   */
  private verifyComputePriceInstruction(instruction: {
    programAddress: Address;
    data?: Readonly<Uint8Array>;
  }): void {
    const programAddress = instruction.programAddress.toString();

    if (
      programAddress !== COMPUTE_BUDGET_PROGRAM_ADDRESS.toString() ||
      !instruction.data ||
      instruction.data[0] !== 3
    ) {
      throw new Error(
        "invalid_exact_svm_payload_transaction_instructions_compute_price_instruction",
      );
    }

    try {
      const parsedInstruction = parseSetComputeUnitPriceInstruction(instruction as never);

      // Check if price exceeds maximum (5 lamports per compute unit)
      if (parsedInstruction.data.microLamports > BigInt(MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS)) {
        throw new Error(
          "invalid_exact_svm_payload_transaction_instructions_compute_price_instruction_too_high",
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("too_high")) {
        throw error;
      }
      throw new Error(
        "invalid_exact_svm_payload_transaction_instructions_compute_price_instruction",
      );
    }
  }
}
