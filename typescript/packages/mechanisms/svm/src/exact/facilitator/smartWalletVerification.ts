/**
 * Smart wallet verification via simulation-based outcome analysis.
 *
 * Instead of parsing proprietary smart wallet instruction formats, this module
 * verifies payment outcomes by inspecting the CPI trace from transaction simulation.
 * Works for any smart wallet program (Squads, Swig, SPL Governance, etc.) that
 * ultimately executes a TransferChecked via CPI.
 */

import { COMPUTE_BUDGET_PROGRAM_ADDRESS } from "@solana-program/compute-budget";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS, findAssociatedTokenPda } from "@solana-program/token-2022";
import {
  decompileTransactionMessage,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  type Address,
  type Transaction,
} from "@solana/kit";
import type { PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { decodeTokenAccount } from "../../payment-channels/tokenAccount";
import type { FacilitatorSvmSigner, SvmInnerInstructionsResult } from "../../signer";
import {
  checkTransactionV1Budget,
  readTransactionV1Config,
  type TransactionV1BudgetViolation,
} from "../../transactionV1";
import { decodeTransactionFromPayload, isAcceptedTransactionVersion } from "../../utils";
import {
  assertFeePayerIsolatedWithAtaCreation,
  deriveLegDestinations,
  matchTransfersToLegs,
  SplitsError,
  TOKEN_PROGRAMS,
  transferPaysLeg,
  verifyExpectedMemo,
  type LegDestinations,
  type PaymentLeg,
} from "../splits";
import * as Errors from "./errors";

const DEFAULT_SMART_WALLET_MAX_COMPUTE_UNITS = 400_000;
const DEFAULT_SMART_WALLET_MAX_PRIORITY_FEE_MICROLAMPORTS = 50_000;

export const IX_SET_COMPUTE_UNIT_LIMIT = 2;
export const IX_SET_COMPUTE_UNIT_PRICE = 3;
export const IX_TOKEN_TRANSFER_CHECKED = 12;

export type SmartWalletLimits = {
  maxComputeUnits?: number;
  maxPriorityFeeMicroLamports?: number;
};

/**
 * {@link FacilitatorSvmSigner} narrowed to the optional caps Path 2
 * (simulation-based smart wallet payment verification) requires at runtime.
 */
export type SmartWalletVerifySigner = FacilitatorSvmSigner & {
  simulateTransactionWithInnerInstructions: NonNullable<
    FacilitatorSvmSigner["simulateTransactionWithInnerInstructions"]
  >;
  getConfirmedTransactionInnerInstructions: NonNullable<
    FacilitatorSvmSigner["getConfirmedTransactionInnerInstructions"]
  >;
  getTokenAccountBalance: NonNullable<FacilitatorSvmSigner["getTokenAccountBalance"]>;
  fetchAddressLookupTables: NonNullable<FacilitatorSvmSigner["fetchAddressLookupTables"]>;
};

const SMART_WALLET_VERIFY_METHODS = [
  "simulateTransactionWithInnerInstructions",
  "getConfirmedTransactionInnerInstructions",
  "getTokenAccountBalance",
  "fetchAddressLookupTables",
] as const satisfies readonly (keyof SmartWalletVerifySigner)[];

/**
 * Assert a facilitator signer exposes every optional cap smart wallet payment
 * verification needs.
 *
 * @param signer - Facilitator signer to validate
 * @param label - Scheme or component name for error messages
 * @throws Error when a required capability is missing
 */
export function assertSmartWalletVerifySigner(
  signer: FacilitatorSvmSigner,
  label = "ExactSvmScheme",
): asserts signer is SmartWalletVerifySigner {
  for (const method of SMART_WALLET_VERIFY_METHODS) {
    if (typeof signer[method] !== "function") {
      throw new Error(`${label} requires ${method} on the signer.`);
    }
  }
}

/**
 * Rejects smart-wallet limits that cannot be compared safely.
 *
 * @param limits - Optional operator-provided compute budget caps
 */
export function assertSmartWalletLimits(limits?: SmartWalletLimits): void {
  assertLimit("smartWalletMaxComputeUnits", limits?.maxComputeUnits, 1);
  assertLimit("smartWalletMaxPriorityFeeMicroLamports", limits?.maxPriorityFeeMicroLamports, 0);
}

/**
 * Rejects a configured limit outside its meaningful integer range.
 *
 * @param name - Option name, used in the error message
 * @param value - Configured value, or undefined when the option is unset
 * @param min - Smallest meaningful value for this option
 */
function assertLimit(name: string, value: number | undefined, min: number): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be a safe integer >= ${min}, received ${value}`);
  }
}

export type TransferCheckedInfo = {
  programId: string;
  amount: bigint;
  source?: string;
  mint: string;
  destination: string;
  authority: string;
};

/**
 * Instruction bytes as kit exposes them (ReadonlyUint8Array) plus a plain
 * Uint8Array. Only length/index/DataView fields are required.
 */
type InstructionDataBytes = {
  readonly [index: number]: number;
  readonly length: number;
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly byteLength: number;
};

export type DecodedInstructionView = {
  programAddress: { toString(): string };
  accounts?: ReadonlyArray<{ address: { toString(): string } }>;
  data?: InstructionDataBytes;
};

/**
 * Pre-decoded transaction view shared by Path 1 and Path 2 so the message is
 * decompiled once per verify, including any resolved address lookup tables.
 */
export type DecodedTransactionView = {
  transaction: Transaction;
  compiled: {
    staticAccounts?: readonly { toString(): string }[];
    addressTableLookups?: ReadonlyArray<{
      lookupTableAddress: { toString(): string };
      writableIndexes: readonly number[];
      readonlyIndexes: readonly number[];
    }>;
  };
  decompiled: {
    instructions?: ReadonlyArray<DecodedInstructionView>;
  };
  resolvedAccountKeys: readonly string[];
};

/**
 * Builds the full loaded-account list: static keys, then writable lookup
 * addresses, then readonly lookup addresses. Inner-instruction indices
 * address this combined list, not static accounts alone.
 *
 * @param compiled - Compiled transaction message
 * @param lookupMap - Resolved ALT address → account list, if any
 * @returns Ordered account keys matching the Solana runtime load order
 */
export function resolveAccountKeys(
  compiled: DecodedTransactionView["compiled"],
  lookupMap?: Record<string, readonly string[]>,
): string[] {
  const keys = (compiled.staticAccounts ?? []).map(a => a.toString());
  const lookups = compiled.addressTableLookups ?? [];
  if (lookups.length === 0) return keys;

  const writable: string[] = [];
  const readonly: string[] = [];
  for (const lookup of lookups) {
    const table = lookupMap?.[lookup.lookupTableAddress.toString()] ?? [];
    for (const idx of lookup.writableIndexes ?? []) {
      if (table[idx]) writable.push(table[idx]);
    }
    for (const idx of lookup.readonlyIndexes ?? []) {
      if (table[idx]) readonly.push(table[idx]);
    }
  }
  return [...keys, ...writable, ...readonly];
}

/**
 * Fail closed on any transaction message version these checks predate. The
 * compute budget and fee-payer isolation checks scan instructions, which a
 * version that relocates its budget (e.g. transaction v1's `message.config`)
 * would let pass vacuously.
 *
 * @param version - The `version` field of the compiled transaction message
 * @throws Error prefixed with `unsupported_transaction_version`
 */
function assertAcceptedTransactionVersion(version: number | string): void {
  if (!isAcceptedTransactionVersion(version)) {
    throw new Error(`${Errors.ErrUnsupportedTransactionVersion}: ${String(version)}`);
  }
}

/**
 * Asserts the fee payer does NOT appear in any instruction's accounts or as a
 * program ID. If the fee payer is never referenced in any instruction, the
 * Solana runtime cannot authorize it for token transfers, account creation,
 * approvals, or any operation that requires a signer in the accounts list.
 * The fee payer only pays the transaction fee automatically.
 *
 * @param transaction - Decoded transaction to inspect
 * @param feePayerAddress - Facilitator fee payer address that must remain isolated
 * @param signer - Optional facilitator signer for resolving Address Lookup Tables
 * @param network - Optional CAIP-2 network identifier for ALT resolution RPC calls
 */
export async function assertFeePayerIsolated(
  transaction: Transaction,
  feePayerAddress: string,
  signer?: FacilitatorSvmSigner,
  network?: string,
): Promise<void> {
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  assertAcceptedTransactionVersion(compiled.version);

  // Check if transaction uses Address Lookup Tables
  const hasALTs =
    "addressTableLookups" in compiled &&
    Array.isArray(compiled.addressTableLookups) &&
    compiled.addressTableLookups.length > 0;

  let decompiled;
  if (hasALTs) {
    // Resolve ALTs before decompiling so all accounts are visible
    if (!signer || !network || typeof signer.fetchAddressLookupTables !== "function") {
      throw new Error(
        `${Errors.ErrSmartWalletAltResolutionUnavailable}: transaction uses Address Lookup Tables ` +
          "but signer does not implement fetchAddressLookupTables",
      );
    }

    const altAddresses = (
      compiled.addressTableLookups as Array<{ lookupTableAddress: string }>
    ).map(l => l.lookupTableAddress.toString());
    const resolved = await signer.fetchAddressLookupTables(altAddresses, network);

    // Convert to the format decompileTransactionMessage expects
    const addressesByLookupTableAddress: Record<string, Array<Address>> = {};
    for (const [key, addresses] of Object.entries(resolved)) {
      addressesByLookupTableAddress[key] = addresses.map(a => a as Address);
    }

    decompiled = decompileTransactionMessage(compiled, { addressesByLookupTableAddress });
  } else {
    decompiled = decompileTransactionMessage(compiled);
  }

  assertFeePayerIsolatedFromInstructions(decompiled.instructions ?? [], feePayerAddress);
}

/**
 * Asserts the fee payer does not appear in already-decompiled instructions.
 *
 * @param instructions - Decompiled top-level instructions
 * @param feePayerAddress - Facilitator fee payer that must remain isolated
 */
export function assertFeePayerIsolatedFromInstructions(
  instructions: ReadonlyArray<DecodedInstructionView>,
  feePayerAddress: string,
): void {
  for (const ix of instructions) {
    if (ix.programAddress.toString() === feePayerAddress) {
      throw new Error(
        `${Errors.ErrSmartWalletFeePayerNotIsolated}: fee payer ${feePayerAddress} invoked as program`,
      );
    }

    const accounts = ix.accounts ?? [];
    for (const account of accounts) {
      if (account.address.toString() === feePayerAddress) {
        throw new Error(
          `${Errors.ErrSmartWalletFeePayerNotIsolated}: fee payer ${feePayerAddress} appears in instruction accounts (program: ${ix.programAddress})`,
        );
      }
    }
  }
}

/**
 * Validates ComputeBudget instructions without enforcing a program allowlist.
 * Caps compute units and priority fees to bound the facilitator's fee exposure.
 *
 * @param transaction - Decoded transaction to inspect
 * @param limits - Optional operator-provided overrides for compute budget caps
 * @param limits.maxComputeUnits - Maximum allowed compute units
 * @param limits.maxPriorityFeeMicroLamports - Maximum allowed priority fee in microlamports
 */
export function validateComputeBudgetLimits(
  transaction: Transaction,
  limits?: SmartWalletLimits,
): void {
  assertSmartWalletLimits(limits);

  const maxCU = limits?.maxComputeUnits ?? DEFAULT_SMART_WALLET_MAX_COMPUTE_UNITS;
  const maxPriorityFee =
    limits?.maxPriorityFeeMicroLamports ?? DEFAULT_SMART_WALLET_MAX_PRIORITY_FEE_MICROLAMPORTS;

  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  assertAcceptedTransactionVersion(compiled.version);
  const decompiled = decompileTransactionMessage(compiled);
  validateComputeBudgetForMessage(compiled, decompiled.instructions ?? [], {
    maxComputeUnits: maxCU,
    maxPriorityFeeMicroLamports: maxPriorityFee,
  });
}

const SMART_WALLET_V1_BUDGET_REASONS: Record<TransactionV1BudgetViolation, string> = {
  priority_fee_bits: Errors.ErrSmartWalletUnsupportedComputeBudget,
  heap_size: Errors.ErrSmartWalletUnsupportedComputeBudget,
  compute_budget_instruction: Errors.ErrSmartWalletUnsupportedComputeBudget,
  compute_unit_limit_missing: Errors.ErrSmartWalletMalformedComputeLimit,
  loaded_accounts_data_size_limit_missing: Errors.ErrSmartWalletMalformedComputeLimit,
  compute_unit_limit_too_high: Errors.ErrSmartWalletComputeUnitsTooHigh,
  priority_fee_too_high: Errors.ErrSmartWalletPriorityFeeTooHigh,
};

/**
 * Validates a message's compute budget under the smart-wallet caps: the
 * ComputeBudget instructions of a legacy or version-0 message, or the config
 * of a version-1 message (which must carry no ComputeBudget instruction).
 *
 * @param compiled - The compiled transaction message
 * @param instructions - Its decompiled top-level instructions
 * @param limits - Resolved compute budget caps (defaults already applied)
 * @param limits.maxComputeUnits - Maximum allowed compute units
 * @param limits.maxPriorityFeeMicroLamports - Maximum allowed price, in microlamports per CU
 */
export function validateComputeBudgetForMessage(
  compiled: unknown,
  instructions: ReadonlyArray<DecodedInstructionView>,
  limits: { maxComputeUnits: number; maxPriorityFeeMicroLamports: number },
): void {
  if ((compiled as { version: number | string }).version !== 1) {
    validateComputeBudgetLimitsFromInstructions(instructions, limits);
    return;
  }
  const violation = checkTransactionV1Budget(
    readTransactionV1Config(compiled),
    instructions.map(ix => ix.programAddress.toString()),
    {
      maxComputeUnits: limits.maxComputeUnits,
      maxPriceMicroLamports: limits.maxPriorityFeeMicroLamports,
    },
  );
  if (violation) {
    throw new Error(`${SMART_WALLET_V1_BUDGET_REASONS[violation]}: transaction v1 ${violation}`);
  }
}

/**
 * Validates ComputeBudget instructions already decompiled from the message.
 *
 * @param instructions - Decompiled top-level instructions
 * @param limits - Resolved compute budget caps (defaults already applied)
 * @param limits.maxComputeUnits - Maximum allowed compute units
 * @param limits.maxPriorityFeeMicroLamports - Maximum allowed priority fee
 */
export function validateComputeBudgetLimitsFromInstructions(
  instructions: ReadonlyArray<DecodedInstructionView>,
  limits: { maxComputeUnits: number; maxPriorityFeeMicroLamports: number },
): void {
  const maxCU = limits.maxComputeUnits;
  const maxPriorityFee = limits.maxPriorityFeeMicroLamports;

  for (const ix of instructions) {
    if (ix.programAddress.toString() !== COMPUTE_BUDGET_PROGRAM_ADDRESS.toString()) continue;
    const data = ix.data;
    if (!data || data.length === 0) {
      throw new Error(`${Errors.ErrSmartWalletMalformedComputeBudget}: empty instruction data`);
    }

    if (data[0] === IX_SET_COMPUTE_UNIT_LIMIT) {
      if (data.length < 5) {
        throw new Error(Errors.ErrSmartWalletMalformedComputeLimit);
      }
      const units = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1, true);
      if (units > maxCU) {
        throw new Error(
          `${Errors.ErrSmartWalletComputeUnitsTooHigh}: ${units} exceeds max ${maxCU}`,
        );
      }
      continue;
    }

    if (data[0] === IX_SET_COMPUTE_UNIT_PRICE) {
      if (data.length < 9) {
        throw new Error(Errors.ErrSmartWalletMalformedComputePrice);
      }
      const microLamports = new DataView(
        data.buffer,
        data.byteOffset,
        data.byteLength,
      ).getBigUint64(1, true);
      if (microLamports > BigInt(maxPriorityFee)) {
        throw new Error(
          `${Errors.ErrSmartWalletPriorityFeeTooHigh}: ${microLamports} exceeds max ${maxPriorityFee}`,
        );
      }
      continue;
    }

    // Only SetComputeUnitLimit (2) and SetComputeUnitPrice (3) are accepted.
    // Other ComputeBudget types (RequestHeapFrame, SetLoadedAccountsDataSizeLimit, etc.)
    // are rejected because they expand execution surface without being necessary
    // for payment outcome verification.
    throw new Error(`${Errors.ErrSmartWalletUnsupportedComputeBudget}: type ${data[0]}`);
  }
}

/**
 * Extracts TransferChecked instructions from simulation inner instructions
 * (CPI trace). Handles both parsed and compiled formats from the Solana RPC.
 *
 * @param innerInstructions - Inner instructions from simulation result
 * @param accountKeys - Static account keys from the compiled transaction message
 * @returns Array of extracted TransferChecked instructions
 */
export function extractTransfersFromInnerInstructions(
  innerInstructions: SvmInnerInstructionsResult["innerInstructions"],
  accountKeys: readonly string[],
): TransferCheckedInfo[] {
  if (!innerInstructions) return [];

  const transfers: TransferCheckedInfo[] = [];

  for (const group of innerInstructions) {
    for (const ix of group.instructions) {
      const ixAny = ix as Record<string, unknown>;

      // Parsed format (jsonParsed encoding)
      const parsed = ixAny.parsed as { type?: string; info?: Record<string, unknown> } | undefined;
      if (parsed && parsed.type === "transferChecked" && parsed.info) {
        const programId = String(ixAny.programId ?? "");
        if (!TOKEN_PROGRAMS.has(programId)) continue;

        const info = parsed.info;
        const tokenAmount = info.tokenAmount as { amount?: string } | undefined;
        const amountStr = tokenAmount?.amount ?? String(info.amount ?? "0");

        transfers.push({
          programId,
          amount: BigInt(amountStr),
          source: info.source as string | undefined,
          mint: String(info.mint ?? ""),
          destination: String(info.destination ?? ""),
          authority: String(info.authority ?? info.owner ?? ""),
        });
        continue;
      }

      // Compiled format (programIdIndex + accounts + data as base58)
      const programIdIndex = ixAny.programIdIndex as number | undefined;
      const accounts = ixAny.accounts as number[] | undefined;
      const dataStr = ixAny.data as string | undefined;
      if (programIdIndex == null || !accounts || !dataStr) continue;

      const programId = accountKeys[programIdIndex];
      if (!programId || !TOKEN_PROGRAMS.has(programId)) continue;

      let data: Uint8Array;
      try {
        data = getBase58Encoder().encode(dataStr) as Uint8Array;
      } catch {
        continue;
      }

      if (data[0] !== IX_TOKEN_TRANSFER_CHECKED) continue;
      if (data.length < 9 || accounts.length < 4) continue;

      const amount = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(
        1,
        true,
      );
      const source = accountKeys[accounts[0]];
      const mint = accountKeys[accounts[1]];
      const destination = accountKeys[accounts[2]];
      const authority = accountKeys[accounts[3]];
      if (!source || !mint || !destination || !authority) continue;

      transfers.push({ programId, amount, source, mint, destination, authority });
    }
  }

  return transfers;
}

/**
 * Extracts TransferChecked instructions invoked at the top level.
 *
 * @param instructions - Decompiled top-level instructions
 * @returns Array of top-level TransferChecked instructions
 */
export function extractTopLevelTransfers(
  instructions: ReadonlyArray<DecodedInstructionView>,
): TransferCheckedInfo[] {
  const transfers: TransferCheckedInfo[] = [];
  for (const ix of instructions) {
    const progId = ix.programAddress.toString();
    if (!TOKEN_PROGRAMS.has(progId)) continue;
    const data = ix.data;
    if (!data || data[0] !== IX_TOKEN_TRANSFER_CHECKED || data.length < 9) continue;
    const accts = ix.accounts ?? [];
    if (accts.length < 4) continue;
    const amount = new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(
      1,
      true,
    );
    transfers.push({
      programId: progId,
      amount,
      source: accts[0].address.toString(),
      mint: accts[1].address.toString(),
      destination: accts[2].address.toString(),
      authority: accts[3].address.toString(),
    });
  }
  return transfers;
}

/**
 * Operator-configurable options for smart wallet verification.
 * Passed through from the ExactSvmScheme constructor.
 */
export type SmartWalletOptions = SmartWalletLimits & {
  enabled: boolean;
};

/**
 * Verify response plus the matched TransferChecked when Path 2 succeeds.
 * Used by settle to fetch one pre-balance and pass the known ATA into
 * post-settlement verification.
 */
export type SmartWalletVerifyResult = VerifyResponse & {
  matchedTransfer?: TransferCheckedInfo;
  /** With splits: the transfer matched to each leg, in leg order. */
  matchedTransfers?: TransferCheckedInfo[];
  /** With splits: transfers invoked at the top level (no CPI to re-confirm). */
  topLevelTransfers?: TransferCheckedInfo[];
};

/**
 * Resolves the wallet whose tokens a transfer spends: the owner of its source
 * token account. The transfer authority differs from it when the owner has
 * delegated the account, e.g. to an allowance program. This is the
 * owner at verification time, not at transfer time.
 *
 * @param signer - Facilitator signer whose RPC reads the source account
 * @param transfer - Matched transfer
 * @param network - CAIP-2 network identifier
 * @returns The source account's owner, or the transfer authority when the account cannot be read
 *   or is not a token account of the transfer's program and mint
 */
async function resolveTransferPayer(
  signer: FacilitatorSvmSigner,
  transfer: TransferCheckedInfo,
  network: string,
): Promise<string> {
  if (!signer.getAccountInfo || !transfer.source) return transfer.authority;
  try {
    const account = await signer.getAccountInfo(transfer.source, network, {
      commitment: "confirmed",
      encoding: "base64",
    });
    if (!account || account.owner !== transfer.programId) return transfer.authority;
    const encoded = Array.isArray(account.data) ? account.data[0] : account.data;
    const data = new Uint8Array(Buffer.from(encoded, "base64"));
    const tokenAccount = decodeTokenAccount(data);
    return tokenAccount?.mint === transfer.mint ? tokenAccount.owner : transfer.authority;
  } catch {
    // The payer is informational; a failed read must not reject a valid payment.
    return transfer.authority;
  }
}

/**
 * Full smart wallet verification pipeline.
 * Called when static verification rejects a transaction due to unknown programs.
 *
 * 1. Assert fee payer isolation
 * 2. Validate compute budget caps
 * 3. Simulate with inner instructions
 * 4. Extract and match TransferChecked from CPI trace
 *
 * @param transactionBase64 - Base64 encoded transaction
 * @param requirements - Payment requirements to verify against
 * @param signer - Facilitator signer (must implement simulation verification caps)
 * @param feePayerAddress - Facilitator fee payer address
 * @param signerAddresses - All facilitator signer addresses (for self-spend protection)
 * @param options - Optional operator-configurable limits
 * @param decoded - Pre-decoded transaction (avoids a second decode/decompile)
 * @param legs - Payment legs when the requirements use splits (§5); each leg
 *   must be paid by exactly one transfer and no other asset transfer may occur
 * @returns Verification result
 */
export async function verifySmartWalletTransaction(
  transactionBase64: string,
  requirements: PaymentRequirements,
  signer: SmartWalletVerifySigner,
  feePayerAddress: string,
  signerAddresses: readonly string[],
  options?: SmartWalletOptions,
  decoded?: DecodedTransactionView,
  legs?: readonly PaymentLeg[],
): Promise<SmartWalletVerifyResult> {
  // Configuration errors must propagate to the operator rather than being
  // reported to the payer as a transaction verification failure.
  assertSmartWalletLimits(options);

  const transaction =
    decoded?.transaction ?? decodeTransactionFromPayload({ transaction: transactionBase64 });
  const instructions = decoded?.decompiled.instructions;

  // 1. Fee payer must not appear in any instruction's accounts. With splits,
  // the bounded CreateIdempotent exception of §2.1.1 applies.
  try {
    if (legs) {
      const markedOwners = new Set(legs.filter(l => l.ataCreationRequired).map(l => l.owner));
      await assertFeePayerIsolatedWithAtaCreation(
        instructions ??
          decompileTransactionMessage(
            getCompiledTransactionMessageDecoder().decode(transaction.messageBytes),
          ).instructions ??
          [],
        feePayerAddress,
        { asset: requirements.asset, markedOwners },
      );
    } else if (instructions) {
      assertFeePayerIsolatedFromInstructions(instructions, feePayerAddress);
    } else {
      await assertFeePayerIsolated(transaction, feePayerAddress, signer, requirements.network);
    }
  } catch (error) {
    if (error instanceof SplitsError) {
      return {
        isValid: false,
        invalidReason: error.reason,
        invalidMessage: error.message,
        payer: "",
      };
    }
    return {
      isValid: false,
      invalidReason:
        error instanceof Error ? error.message : Errors.ErrSmartWalletFeePayerNotIsolated,
      payer: "",
    };
  }

  // 2. Compute budget caps still apply (operator-configurable).
  try {
    if (instructions) {
      const maxCU = options?.maxComputeUnits ?? DEFAULT_SMART_WALLET_MAX_COMPUTE_UNITS;
      const maxPriorityFee =
        options?.maxPriorityFeeMicroLamports ?? DEFAULT_SMART_WALLET_MAX_PRIORITY_FEE_MICROLAMPORTS;
      validateComputeBudgetForMessage(decoded!.compiled, instructions, {
        maxComputeUnits: maxCU,
        maxPriorityFeeMicroLamports: maxPriorityFee,
      });
    } else {
      validateComputeBudgetLimits(transaction, {
        maxComputeUnits: options?.maxComputeUnits,
        maxPriorityFeeMicroLamports: options?.maxPriorityFeeMicroLamports,
      });
    }
  } catch (error) {
    return {
      isValid: false,
      invalidReason:
        error instanceof Error ? error.message : Errors.ErrSmartWalletComputeBudgetViolation,
      payer: "",
    };
  }

  // 3. Simulate with inner instructions.
  let simResult: SvmInnerInstructionsResult;
  try {
    simResult = await signer.simulateTransactionWithInnerInstructions(
      transactionBase64,
      requirements.network,
    );
  } catch (error) {
    return {
      isValid: false,
      invalidReason: `${Errors.ErrSmartWalletSimulationFailed}: ${error instanceof Error ? error.message : String(error)}`,
      payer: "",
    };
  }

  // 4. Extract TransferChecked from top-level instructions and CPI inner instructions.
  const decompiledInstructions =
    instructions ??
    decompileTransactionMessage(
      getCompiledTransactionMessageDecoder().decode(transaction.messageBytes),
    ).instructions ??
    [];
  const accountKeys =
    decoded?.resolvedAccountKeys ??
    (
      getCompiledTransactionMessageDecoder().decode(transaction.messageBytes).staticAccounts ?? []
    ).map(String);

  const memoError = verifyExpectedMemo(decompiledInstructions, requirements);
  if (memoError) {
    return {
      isValid: false,
      invalidReason: memoError,
      payer: "",
    };
  }

  const topLevelTransfers = extractTopLevelTransfers(decompiledInstructions);
  const allTransfers: TransferCheckedInfo[] = [...topLevelTransfers];

  allTransfers.push(
    ...extractTransfersFromInnerInstructions(simResult.innerInstructions, accountKeys),
  );

  // Fee payer must not be the authority on any transfer.
  for (const t of allTransfers) {
    if (signerAddresses.includes(t.authority)) {
      return {
        isValid: false,
        invalidReason: Errors.ErrFeePayerTransferringFunds,
        payer: t.authority,
      };
    }
  }

  // With splits: every asset transfer must pay exactly one leg and every leg
  // must be paid exactly once (§5.3, §5.5).
  if (legs) {
    let matched: TransferCheckedInfo[];
    try {
      const destinations = await deriveLegDestinations(legs, requirements.asset);
      matched = matchTransfersToLegs(allTransfers, destinations, requirements.asset);
    } catch (error) {
      if (error instanceof SplitsError) {
        return {
          isValid: false,
          invalidReason: error.reason,
          invalidMessage: error.message,
          payer: "",
        };
      }
      return {
        isValid: false,
        invalidReason:
          error instanceof Error ? error.message : Errors.ErrSmartWalletTransferMismatch,
        payer: "",
      };
    }
    return {
      isValid: true,
      payer: await resolveTransferPayer(signer, matched[0], requirements.network),
      matchedTransfers: matched,
      topLevelTransfers,
    };
  }

  // Derive expected destination ATAs for both token programs.
  // ATA derivation is a pure local PDA computation (no RPC), so both always succeed.
  // A transfer matches if its destination equals the ATA for its token program.
  const expectedATAs = new Set<string>();
  for (const tokenProgram of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS]) {
    try {
      const [ata] = await findAssociatedTokenPda({
        mint: requirements.asset as Address,
        owner: requirements.payTo as Address,
        tokenProgram: tokenProgram as unknown as Address,
      });
      expectedATAs.add(ata.toString());
    } catch {
      // Invalid address format — skip this program
    }
  }

  if (expectedATAs.size === 0) {
    return {
      isValid: false,
      invalidReason: Errors.ErrSmartWalletCannotDeriveATA,
      payer: "",
    };
  }

  const requiredAmount = BigInt(requirements.amount);
  const matchingTransfers = allTransfers.filter(
    t =>
      t.mint === requirements.asset &&
      expectedATAs.has(t.destination) &&
      t.amount >= requiredAmount,
  );

  if (matchingTransfers.length === 0) {
    if (allTransfers.length === 0) {
      return {
        isValid: false,
        invalidReason: Errors.ErrSmartWalletNoTransferInSimulation,
        payer: "",
      };
    }
    return {
      isValid: false,
      invalidReason: Errors.ErrSmartWalletTransferMismatch,
      payer: allTransfers[0].authority,
    };
  }

  if (matchingTransfers.length > 1) {
    return {
      isValid: false,
      invalidReason: Errors.ErrSmartWalletMultipleMatchingTransfers,
      payer: matchingTransfers[0].authority,
    };
  }

  return {
    isValid: true,
    payer: await resolveTransferPayer(signer, matchingTransfers[0], requirements.network),
    matchedTransfer: matchingTransfers[0],
  };
}

/**
 * Post-settlement verification for smart wallet transactions.
 *
 * After a transaction confirms on-chain, verifies the TransferChecked actually
 * executed by inspecting the confirmed transaction's inner instructions.
 * Falls back to balance-delta checking if the RPC's transaction index has lag.
 *
 * This closes the TOCTOU gap where a malicious program could pass simulation
 * but skip the transfer during on-chain execution.
 *
 * @param signer - Facilitator signer with optional getConfirmedTransactionInnerInstructions
 * @param signature - Confirmed transaction signature
 * @param network - CAIP-2 network identifier
 * @param requirements - Payment requirements (asset, payTo, amount)
 * @param signerAddresses - Facilitator signer addresses
 * @param balanceBefore - Destination ATA balance before settlement (for fallback)
 * @param balanceBeforeTokenProgram - Which token program the balanceBefore was captured from (SPL Token or Token-2022)
 * @param knownDestinationAta - Destination ATA already identified at verify time.
 *   When set, both the inner-instruction match and the balance-delta fallback
 *   query this single account instead of deriving both token-program ATAs.
 * @returns Whether the transfer was verified on-chain
 */
export async function verifyPostSettlement(
  signer: FacilitatorSvmSigner,
  signature: string,
  network: string,
  requirements: PaymentRequirements,
  signerAddresses: string[],
  balanceBefore: bigint | null,
  balanceBeforeTokenProgram?: string | null,
  knownDestinationAta?: string | null,
): Promise<{ verified: boolean; method: "innerInstructions" | "balanceDelta" | "unverified" }> {
  const requiredAmount = BigInt(requirements.amount);

  // Primary path: fetch confirmed transaction and inspect inner instructions.
  // Retry with backoff to handle RPC indexing lag (transaction confirmed but
  // not yet indexed). Same polling pattern as confirmTransaction in the SVM signer.
  if (typeof signer.getConfirmedTransactionInnerInstructions === "function") {
    let confirmed: SvmInnerInstructionsResult | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        confirmed = await signer.getConfirmedTransactionInnerInstructions(signature, network);
        if (confirmed?.innerInstructions) break;
      } catch {
        // RPC error — retry
      }
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }

    try {
      if (confirmed?.innerInstructions) {
        // Reuse the same extraction logic used for simulation results.
        // We pass an empty accountKeys array because the confirmed transaction's
        // inner instructions from jsonParsed encoding are already in parsed format
        // (programId as string, not index), so index-based resolution isn't needed.
        const transfers = extractTransfersFromInnerInstructions(confirmed.innerInstructions, []);

        const expectedATAs = new Set<string>();
        if (knownDestinationAta) {
          expectedATAs.add(knownDestinationAta);
        } else {
          // Derive expected destination ATAs (same logic as in verifySmartWalletTransaction).
          for (const tokenProgram of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022_PROGRAM_ADDRESS]) {
            try {
              const [ata] = await findAssociatedTokenPda({
                mint: requirements.asset as Address,
                owner: requirements.payTo as Address,
                tokenProgram: tokenProgram as unknown as Address,
              });
              expectedATAs.add(ata.toString());
            } catch {
              // Skip invalid address combinations
            }
          }
        }

        const matching = transfers.filter(
          t =>
            t.mint === requirements.asset &&
            expectedATAs.has(t.destination) &&
            t.amount >= requiredAmount &&
            !signerAddresses.includes(t.authority),
        );

        if (matching.length >= 1) {
          return { verified: true, method: "innerInstructions" };
        }

        // Inner instructions fetched but no matching transfer found.
        // The malicious program skipped the CPI. TOCTOU caught.
        return { verified: false, method: "innerInstructions" };
      }
    } catch {
      // getTransaction failed or returned null (indexing lag). Fall through to balance delta.
    }
  }

  // Fallback: balance-delta check.
  // If we recorded balanceBefore and the signer supports getTokenAccountBalance,
  // check whether the destination ATA balance increased by at least the required amount.
  // Try both SPL Token and Token-2022 programs — the payment may use either.
  if (balanceBefore !== null && typeof signer.getTokenAccountBalance === "function") {
    if (knownDestinationAta) {
      try {
        const balanceAfter = await signer.getTokenAccountBalance(knownDestinationAta, network);
        if (balanceAfter !== null) {
          if (balanceAfter - balanceBefore >= requiredAmount) {
            return { verified: true, method: "balanceDelta" };
          }
          return { verified: false, method: "balanceDelta" };
        }
      } catch {
        // Known ATA balance check failed — fall through to unverified.
      }
      return { verified: false, method: "unverified" };
    }

    // If we know which token program was used for balanceBefore, check that one first.
    // Otherwise try both (SPL Token first, then Token-2022).
    const tokenProgramsToCheck = balanceBeforeTokenProgram
      ? [
          balanceBeforeTokenProgram as Address,
          ...(balanceBeforeTokenProgram === TOKEN_PROGRAM_ADDRESS.toString()
            ? [TOKEN_2022_PROGRAM_ADDRESS as unknown as Address]
            : [TOKEN_PROGRAM_ADDRESS as unknown as Address]),
        ]
      : [
          TOKEN_PROGRAM_ADDRESS as unknown as Address,
          TOKEN_2022_PROGRAM_ADDRESS as unknown as Address,
        ];

    let anyBalanceChecked = false;
    for (const tokenProgram of tokenProgramsToCheck) {
      try {
        const [destinationAta] = await findAssociatedTokenPda({
          mint: requirements.asset as Address,
          owner: requirements.payTo as Address,
          tokenProgram,
        });

        const balanceAfter = await signer.getTokenAccountBalance(
          destinationAta.toString(),
          network,
        );

        if (balanceAfter !== null) {
          anyBalanceChecked = true;
          if (balanceAfter - balanceBefore >= requiredAmount) {
            return { verified: true, method: "balanceDelta" };
          }
        }
      } catch {
        // ATA doesn't exist or balance check failed for this token program. Try next.
      }
    }

    if (anyBalanceChecked) {
      // We got balance data but it didn't show sufficient increase.
      return { verified: false, method: "balanceDelta" };
    }
    // All balance checks threw — fall through to unverified.
  }

  // Neither verification method available or both failed.
  // Return unverified — caller decides policy.
  return { verified: false, method: "unverified" };
}

/**
 * Post-settlement verification for split charges (§3.4 with `N + 1` legs).
 *
 * A confirmed transaction executed every top-level instruction, so legs paid
 * by a top-level transfer need no further check. Every other leg must appear
 * in the confirmed CPI trace, or, when the trace is unavailable, show the
 * expected balance delta on its ATA: at least the remainder for the primary
 * leg, exactly the carve-out for a split.
 *
 * @param signer - Facilitator signer
 * @param signature - Confirmed transaction signature
 * @param network - CAIP-2 network identifier
 * @param legs - Payment legs with candidate destination ATAs
 * @param asset - Token mint
 * @param signerAddresses - Facilitator signer addresses (never a valid authority)
 * @param topLevelTransfers - Transfers invoked at the top level of the transaction
 * @param balances - Per-leg ATA and pre-broadcast balance, in leg order, or null
 * @returns Whether every leg was verified on-chain
 */
export async function verifyPostSettlementLegs(
  signer: FacilitatorSvmSigner,
  signature: string,
  network: string,
  legs: readonly LegDestinations[],
  asset: string,
  signerAddresses: readonly string[],
  topLevelTransfers: readonly TransferCheckedInfo[],
  balances: ReadonlyArray<{ ata: string; before: bigint | null }> | null,
): Promise<{
  verified: boolean;
  method: "topLevel" | "innerInstructions" | "balanceDelta" | "unverified";
}> {
  const pays = (t: TransferCheckedInfo, leg: LegDestinations) =>
    t.mint === asset && !signerAddresses.includes(t.authority) && transferPaysLeg(t, leg);

  const pending = legs
    .map((leg, index) => ({ leg, index }))
    .filter(({ leg }) => !topLevelTransfers.some(t => pays(t, leg)));
  if (pending.length === 0) {
    return { verified: true, method: "topLevel" };
  }

  if (typeof signer.getConfirmedTransactionInnerInstructions === "function") {
    let confirmed: SvmInnerInstructionsResult | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        confirmed = await signer.getConfirmedTransactionInnerInstructions(signature, network);
        if (confirmed?.innerInstructions) break;
      } catch {
        // RPC error — retry
      }
      if (attempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
    if (confirmed?.innerInstructions) {
      const inner = extractTransfersFromInnerInstructions(confirmed.innerInstructions, []);
      const verified = pending.every(({ leg }) => inner.some(t => pays(t, leg)));
      return { verified, method: "innerInstructions" };
    }
  }

  if (balances && typeof signer.getTokenAccountBalance === "function") {
    for (const { leg, index } of pending) {
      const entry = balances[index];
      // A null read can mean an RPC failure, even for a sponsored ATA.
      const before = entry?.before ?? null;
      if (!entry || before === null) {
        return { verified: false, method: "unverified" };
      }
      let after: bigint | null;
      try {
        after = await signer.getTokenAccountBalance(entry.ata, network);
      } catch {
        after = null;
      }
      if (after === null) {
        return { verified: false, method: "unverified" };
      }
      const delta = after - before;
      if (leg.isPrimary ? delta < leg.amount : delta !== leg.amount) {
        return { verified: false, method: "balanceDelta" };
      }
    }
    return { verified: true, method: "balanceDelta" };
  }

  return { verified: false, method: "unverified" };
}
