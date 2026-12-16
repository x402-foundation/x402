/**
 * Builds genuinely signed legacy, v0 and v1 transactions for facilitator unit tests.
 * Local Ed25519 verification rejects the placeholder 64-byte signatures the
 * older fixtures used.
 */

import {
  getSetComputeUnitLimitInstruction,
  setTransactionMessageComputeUnitPrice,
} from "@solana-program/compute-budget";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { findAssociatedTokenPda, getTransferCheckedInstruction } from "@solana-program/token-2022";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64Codec,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  partiallySignTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  prependTransactionMessageInstruction,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type KeyPairSigner,
  type TransactionSigner,
} from "@solana/kit";
import { MEMO_PROGRAM_ADDRESS } from "../../../src/constants";

export type MessageSigner = Pick<TransactionSigner, "address" | "signMessages">;

/**
 * Encodes a compiled message with real Ed25519 signatures from `signers`.
 * The fee-payer slot (account 0) may be left as zeros — verify skips that index.
 *
 * @param messageBytes - Compiled transaction message bytes
 * @param signers - Keypairs that must sign (typically every required signer except the fee payer)
 * @param extraSignatures - Optional extra/placeholder signatures (e.g. fee payer zeros)
 * @returns Base64 wire transaction
 */
export async function encodeSignedTransaction(
  messageBytes: Uint8Array,
  signers: readonly MessageSigner[],
  extraSignatures: Record<string, Uint8Array> = {},
): Promise<string> {
  const signatures: Record<string, Uint8Array> = { ...extraSignatures };

  await Promise.all(
    signers.map(async signer => {
      const [dict] = await signer.signMessages([
        { content: messageBytes, signatures: {} } as never,
      ]);
      Object.assign(signatures, dict);
    }),
  );

  return getBase64EncodedWireTransaction({ messageBytes, signatures } as never);
}

/**
 * Placeholder fee-payer signature. Verify skips index 0; settle overwrites it.
 *
 * @param feePayer - Fee payer address
 * @returns Signature map with a 64-byte zero signature
 */
export function placeholderFeePayerSignature(feePayer: Address): Record<string, Uint8Array> {
  return { [feePayer]: new Uint8Array(64) };
}

/**
 * Decode a wire transaction, apply a compiled-message mutation, and re-sign
 * with the payer so signature verification still passes.
 *
 * @param payer - Payer keypair that originally signed the transfer
 * @param transactionBase64 - Base64 wire transaction to mutate
 * @param mutate - In-place compiled-message mutation
 * @returns Base64 wire transaction with the payer signature refreshed
 */
export async function resignMutatedTransaction(
  payer: TransactionSigner & { keyPair: CryptoKeyPair },
  transactionBase64: string,
  mutate: (compiled: {
    instructions: {
      accountIndices?: number[];
      data?: Uint8Array;
      programAddressIndex: number;
    }[];
    staticAccounts: string[];
  }) => void,
): Promise<string> {
  const decoded = getTransactionDecoder().decode(getBase64Codec().encode(transactionBase64));
  const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  const mutable = {
    instructions: compiled.instructions.map(ix => ({
      accountIndices: ix.accountIndices ? [...ix.accountIndices] : undefined,
      data: ix.data ? new Uint8Array(ix.data) : undefined,
      programAddressIndex: ix.programAddressIndex,
    })),
    staticAccounts: [...compiled.staticAccounts],
  };
  mutate(mutable);
  const messageBytes = getCompiledTransactionMessageEncoder().encode({
    ...compiled,
    instructions: mutable.instructions,
    staticAccounts: mutable.staticAccounts as typeof compiled.staticAccounts,
  });
  const signed = await partiallySignTransaction([payer.keyPair], {
    messageBytes,
    signatures: Object.fromEntries(Object.keys(decoded.signatures).map(addr => [addr, null])),
  } as never);
  return getBase64EncodedWireTransaction(signed);
}

const FAKE_BLOCKHASH = {
  blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" as Blockhash,
  lastValidBlockHeight: 1000n,
};

/**
 * Build a minimally valid, unsigned v0 wire transaction for tests that only
 * exercise facilitator co-sign/broadcast behavior.
 *
 * @param feePayer - Static fee-payer address
 * @returns Base64 wire transaction with a placeholder fee-payer signature
 */
export function buildVersion0WireTransaction(feePayer: Address): string {
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    m => setTransactionMessageFeePayer(feePayer, m),
    m => setTransactionMessageLifetimeUsingBlockhash(FAKE_BLOCKHASH, m),
  );
  const messageBytes = getCompiledTransactionMessageEncoder().encode(
    compileTransactionMessage(message),
  );
  return getBase64EncodedWireTransaction({
    messageBytes,
    signatures: placeholderFeePayerSignature(feePayer),
  } as never);
}

/**
 * Build a standard-wallet exact payment: compute budget + TransferChecked + memo.
 * `beforeInstructions` are inserted ahead of the compute-budget instructions and
 * `extraInstructions` are appended after the transfer/memo — reproducing wallets
 * (e.g. Phantom) that inject guard instructions both before and after the
 * payment instructions.
 *
 * @param args - Transfer fields and optional memo text
 * @returns Base64 wire transaction signed by the token authority
 */
export async function buildExactPaymentTransaction(args: {
  amount: bigint;
  feePayer: Address;
  mint: Address;
  payTo: Address;
  payer: MessageSigner;
  beforeInstructions?: Parameters<typeof appendTransactionMessageInstructions>[0];
  extraInstructions?: Parameters<typeof appendTransactionMessageInstructions>[0];
  includeMemo?: boolean;
  memo?: string;
  tokenProgram?: Address;
  /** Message version to compile; defaults to `0`. */
  version?: 0 | "legacy" | 1;
  /**
   * Version-1 message config. Defaults to the client's: 20k CU, a 4 MiB
   * loaded-account-data budget and a 1-lamport priority fee.
   */
  v1Config?: Parameters<typeof setTransactionMessageConfig>[0];
  /** Instructions placed before the transfer (e.g. a smuggled ComputeBudget instruction). */
  leadingInstructions?: Parameters<typeof appendTransactionMessageInstructions>[0];
  /** Lookup tables whose addresses the version-0 message loads by index instead of listing. */
  addressesByLookupTableAddress?: Parameters<
    typeof compressTransactionMessageUsingAddressLookupTables
  >[1];
}): Promise<string> {
  const tokenProgram = args.tokenProgram ?? TOKEN_PROGRAM_ADDRESS;
  const [sourceATA] = await findAssociatedTokenPda({
    mint: args.mint,
    owner: args.payer.address,
    tokenProgram,
  });
  const [destinationATA] = await findAssociatedTokenPda({
    mint: args.mint,
    owner: args.payTo,
    tokenProgram,
  });
  const transferIx = getTransferCheckedInstruction(
    {
      amount: args.amount,
      authority: args.payer,
      destination: destinationATA,
      decimals: 6,
      mint: args.mint,
      source: sourceATA,
    },
    { programAddress: tokenProgram },
  );
  const trailing = [...(args.extraInstructions ?? [])];
  if (args.includeMemo !== false) {
    trailing.unshift({
      programAddress: MEMO_PROGRAM_ADDRESS as Address,
      accounts: [] as const,
      data: new TextEncoder().encode(args.memo ?? "nonce"),
    });
  }
  const before = [...(args.beforeInstructions ?? [])];
  const leading = [...(args.leadingInstructions ?? [])];
  const msg =
    args.version === 1
      ? pipe(
          createTransactionMessage({ version: 1 }),
          m =>
            setTransactionMessageConfig(
              args.v1Config ?? {
                computeUnitLimit: 20_000,
                loadedAccountsDataSizeLimit: 4_194_304,
                priorityFeeLamports: 1n,
              },
              m,
            ),
          m => setTransactionMessageFeePayer(args.feePayer, m),
          m =>
            appendTransactionMessageInstructions(
              [...before, ...leading, transferIx, ...trailing],
              m,
            ),
          m => setTransactionMessageLifetimeUsingBlockhash(FAKE_BLOCKHASH, m),
        )
      : pipe(
          createTransactionMessage({ version: args.version ?? 0 }),
          m => setTransactionMessageComputeUnitPrice(1, m),
          m => setTransactionMessageFeePayer(args.feePayer, m),
          m =>
            prependTransactionMessageInstruction(
              getSetComputeUnitLimitInstruction({ units: 20_000 }),
              m,
            ),
          m => appendTransactionMessageInstructions([...leading, transferIx, ...trailing], m),
          m => before.reduceRight((acc, ix) => prependTransactionMessageInstruction(ix, acc), m),
          m => setTransactionMessageLifetimeUsingBlockhash(FAKE_BLOCKHASH, m),
        );
  const compiled = args.addressesByLookupTableAddress
    ? compileTransactionMessage(
        compressTransactionMessageUsingAddressLookupTables(
          msg as Parameters<typeof compressTransactionMessageUsingAddressLookupTables>[0],
          args.addressesByLookupTableAddress,
        ) as typeof msg,
      )
    : compileTransactionMessage(msg);
  const messageBytes = getCompiledTransactionMessageEncoder().encode(compiled);
  return encodeSignedTransaction(
    messageBytes,
    [args.payer],
    placeholderFeePayerSignature(args.feePayer),
  );
}

/**
 * Build a structurally valid, partially signed transaction-v1 wire payload:
 * inline compute and loaded-account-data budgets, no Compute Budget
 * instructions, one Memo instruction that requires `payer`'s signature. The
 * fee-payer slot is left unsigned, as a client submits it. Verifiers that
 * only accept legacy and version 0 must refuse it at the version gate.
 *
 * @param args - Fee payer address and the client signer
 * @param args.feePayer - Fee payer address (left unsigned)
 * @param args.payer - Client keypair that signs the memo
 * @returns Base64 wire transaction with a version-1 message
 */
export async function buildVersion1WireTransaction(args: {
  feePayer: Address;
  payer: KeyPairSigner;
}): Promise<string> {
  const msg = pipe(
    createTransactionMessage({ version: 1 }),
    m =>
      setTransactionMessageConfig(
        { computeUnitLimit: 10_000, loadedAccountsDataSizeLimit: 65_536 },
        m,
      ),
    m => setTransactionMessageFeePayer(args.feePayer, m),
    m => setTransactionMessageLifetimeUsingBlockhash(FAKE_BLOCKHASH, m),
    m =>
      appendTransactionMessageInstructions(
        [
          {
            programAddress: MEMO_PROGRAM_ADDRESS as Address,
            accounts: [
              {
                address: args.payer.address,
                role: AccountRole.READONLY_SIGNER,
                signer: args.payer,
              },
            ],
            data: new TextEncoder().encode("v1"),
          },
        ],
        m,
      ),
  );
  const signed = await partiallySignTransactionMessageWithSigners(msg);
  return getBase64EncodedWireTransaction(signed);
}
