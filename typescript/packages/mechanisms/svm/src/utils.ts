import { sha256 } from "@noble/hashes/sha256";
import {
  ErrInvalidPayloadTransaction,
  ErrUnsupportedTransactionVersion,
} from "./exact/facilitator/errors";
import {
  isAddress,
  getBase58Encoder,
  getBase64Decoder,
  getBase64Encoder,
  getTransactionDecoder,
  getCompiledTransactionMessageDecoder,
  getInstructionsFromCompiledTransactionMessage,
  type Address,
  type Blockhash,
  type Transaction,
  createSolanaRpc,
  devnet,
  testnet,
  mainnet,
  type RpcDevnet,
  type SolanaRpcApiDevnet,
  type RpcTestnet,
  type SolanaRpcApiTestnet,
  type RpcMainnet,
  type SolanaRpcApiMainnet,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { TOKEN_2022_PROGRAM_ADDRESS } from "@solana-program/token-2022";
import type { PendingSettlementStore } from "@x402/core/facilitator";
import type { Network, PaymentRequirements, SettleResponse } from "@x402/core/types";
import {
  ACCEPTED_TRANSACTION_VERSIONS,
  ADVERTISED_TRANSACTION_VERSIONS,
  CLIENT_SUPPORTED_TRANSACTION_VERSIONS,
  SVM_ADDRESS_REGEX,
  DEVNET_RPC_URL,
  TESTNET_RPC_URL,
  MAINNET_RPC_URL,
  SOLANA_MAINNET_CAIP2,
  SOLANA_DEVNET_CAIP2,
  SOLANA_TESTNET_CAIP2,
  normalizeNetwork,
} from "./constants";
import { DEFAULT_ASSETS, findDefaultAsset, getDefaultAsset } from "./defaultAssets";
import type { ExactSvmPayloadV1 } from "./types";
import { SLOT_COMMITMENT } from "./payment-channels/commitments";
import type { BuildableTransactionVersion } from "./transactionV1";

export { normalizeNetwork } from "./constants";

/**
 * Validate Solana address format
 *
 * The regex gates the charset and length; `isAddress` additionally requires the
 * base58 to decode to 32 bytes, which the regex alone allows through. Anything
 * looser accepts strings no Solana runtime (or the Go SDK's decoder) would.
 *
 * @param address - Base58 encoded address string
 * @returns true if address is valid, false otherwise
 */
export function validateSvmAddress(address: string): boolean {
  return SVM_ADDRESS_REGEX.test(address) && isAddress(address);
}

/**
 * Compute a stable, immutable cache key for a decoded transaction by hashing its
 * message bytes. The fee-payer signature (slot 0) is overwritten by the facilitator
 * before broadcast, so an attacker can randomize those bytes to bypass a wire-bytes
 * cache key. The message is what every signer commits to, making its hash a reliable
 * payment identity.
 *
 * @param transaction - Decoded transaction whose message bytes to hash
 * @returns Base64-encoded SHA-256 hash of the transaction message bytes
 */
export function transactionMessageHash(transaction: Transaction): string {
  return getBase64Decoder().decode(sha256(Uint8Array.from(transaction.messageBytes)));
}

/**
 * Decode a base64 encoded transaction from an SVM payload
 *
 * @param svmPayload - The SVM payload containing a base64 encoded transaction
 * @returns Decoded Transaction object
 */
export function decodeTransactionFromPayload(svmPayload: ExactSvmPayloadV1): Transaction {
  try {
    const base64Encoder = getBase64Encoder();
    const transactionBytes = base64Encoder.encode(svmPayload.transaction);
    const transactionDecoder = getTransactionDecoder();
    return transactionDecoder.decode(transactionBytes);
  } catch (error) {
    console.error("Error decoding transaction:", error);
    throw new Error(ErrInvalidPayloadTransaction);
  }
}

/**
 * Read a wire transaction's message version from its raw bytes, without
 * trusting an SDK decoder. Legacy and version 0 transactions start with the
 * compact-u16 signature count (always below 0x80 within the size limit), then
 * the signatures, then the message, whose first byte carries the version
 * prefix when its high bit is set. Version 1 (SIMD-0385) puts the message
 * first, so its first byte is the version byte itself (`0x81`).
 *
 * Verifiers call this before decoding so a newer format is reported as
 * `unsupported_transaction_version` whether the installed decoder rejects it,
 * misreads it, or decodes it.
 *
 * @param transactionBase64 - The base64-encoded wire transaction
 * @returns The message version, or undefined when the bytes are too short to tell
 */
export function peekWireTransactionVersion(
  transactionBase64: string,
): number | "legacy" | undefined {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(getBase64Encoder().encode(transactionBase64));
  } catch {
    return undefined;
  }
  if (bytes.length === 0) return undefined;
  if (bytes[0] & 0x80) return bytes[0] & 0x7f;
  const prefixOffset = 1 + 64 * bytes[0];
  if (prefixOffset >= bytes.length) return undefined;
  const prefix = bytes[prefixOffset];
  return prefix & 0x80 ? prefix & 0x7f : "legacy";
}

/**
 * Whether a decoded transaction message's version is in a facilitator's
 * accepted set. Verifiers call this before any signature or instruction check
 * so a version whose compute budget lives somewhere they do not read cannot
 * pass the compute-budget checks vacuously, and so a version the operator
 * does not accept is refused before any instruction is inspected.
 *
 * A legacy message is policed as version 0: it is accepted exactly when
 * version 0 is (the deprecated legacy tolerance of the SVM schemes).
 *
 * @param version - The `version` field of a compiled or decompiled transaction message
 * @param accepted - The facilitator's accepted versions; defaults to {@link ADVERTISED_TRANSACTION_VERSIONS}
 * @returns Whether the version is accepted
 */
export function isAcceptedTransactionVersion(
  version: number | string,
  accepted: readonly number[] = ADVERTISED_TRANSACTION_VERSIONS,
): boolean {
  if (version === "legacy") return accepted.includes(0);
  return ACCEPTED_TRANSACTION_VERSIONS.includes(version) && accepted.includes(version as number);
}

/**
 * Validate a facilitator's `transactionVersions` option: the message versions
 * it accepts and advertises as `extra.transactionVersions`.
 *
 * @param versions - The configured versions, or undefined for the default
 * @returns The accepted versions, deduplicated and ascending
 * @throws Error when the list is empty or holds anything but 0 and 1
 */
export function normalizeAcceptedTransactionVersions(
  versions: readonly number[] | undefined,
): readonly BuildableTransactionVersion[] {
  if (versions === undefined)
    return ADVERTISED_TRANSACTION_VERSIONS as BuildableTransactionVersion[];
  if (versions.length === 0 || versions.some(version => version !== 0 && version !== 1)) {
    throw new Error(
      `transactionVersions must be a non-empty list of 0 and/or 1 (got ${JSON.stringify(versions)})`,
    );
  }
  return [...new Set(versions)].sort((a, b) => a - b) as BuildableTransactionVersion[];
}

/**
 * Pick the transaction message version a client builds from the versions the
 * facilitator advertised in `extra.transactionVersions`: the highest version
 * shared by that advertisement and the versions the client (and its signer)
 * can build.
 *
 * @param extra - The `extra` field of the payment requirements
 * @param supported - Versions the client can build; defaults to {@link CLIENT_SUPPORTED_TRANSACTION_VERSIONS}
 * @returns The highest mutually supported transaction message version
 * @throws Error prefixed with `unsupported_transaction_version` when the sets do not intersect
 */
export function resolveTransactionVersion(
  extra: Record<string, unknown> | undefined,
  supported: readonly number[] = CLIENT_SUPPORTED_TRANSACTION_VERSIONS,
): BuildableTransactionVersion {
  const advertised = extra && "transactionVersions" in extra ? extra.transactionVersions : [0];
  if (!Array.isArray(advertised)) {
    throw new Error(`${ErrUnsupportedTransactionVersion}: transactionVersions must be an array`);
  }
  // The field holds only the integers 0 and 1. Any other entry, including
  // Wallet Standard's "legacy" or a stringified version, invalidates the
  // whole field rather than being skipped.
  const invalidIndex = advertised.findIndex(version => version !== 0 && version !== 1);
  if (invalidIndex !== -1) {
    throw new Error(
      `${ErrUnsupportedTransactionVersion}: transactionVersions entries must be the integers 0 or 1 (got ${JSON.stringify(advertised[invalidIndex]) ?? "undefined"})`,
    );
  }
  const selected = selectHighestMutuallySupportedTransactionVersion(
    advertised,
    normalizeClientTransactionVersions(supported),
  );
  if (selected !== undefined) {
    return selected as BuildableTransactionVersion;
  }
  throw new Error(
    `${ErrUnsupportedTransactionVersion}: facilitator accepts none of the transaction versions this client can build (advertised ${JSON.stringify(advertised)})`,
  );
}

/**
 * Validate a client's `transactionVersions` option.
 *
 * @param versions - The versions the client may build, or undefined for the default
 * @returns The validated versions
 * @throws Error when the list is empty or holds anything but 0 and 1
 */
export function normalizeClientTransactionVersions(
  versions: readonly number[] | undefined,
): readonly BuildableTransactionVersion[] {
  if (versions === undefined) return CLIENT_SUPPORTED_TRANSACTION_VERSIONS;
  if (versions.length === 0 || versions.some(version => version !== 0 && version !== 1)) {
    throw new Error(
      `transactionVersions must be a non-empty list of 0 and/or 1 (got ${JSON.stringify(versions)})`,
    );
  }
  return versions as readonly BuildableTransactionVersion[];
}

/**
 * Select the maximum numeric version present in both version sets.
 *
 * @param advertised - Versions accepted by the facilitator
 * @param supported - Versions the client can construct
 * @returns Highest mutual version, or undefined when the sets do not intersect
 */
export function selectHighestMutuallySupportedTransactionVersion(
  advertised: readonly unknown[],
  supported: readonly number[],
): number | undefined {
  const mutual = supported.filter(version => advertised.includes(version));
  return mutual.length > 0 ? Math.max(...mutual) : undefined;
}

/**
 * Extract the token sender (owner of the source token account) from a TransferChecked instruction.
 * Works without resolving Address Lookup Tables: an owner loaded from a table is not found.
 *
 * @param transaction - The decoded transaction
 * @returns The token payer address as a base58 string
 */
export function getTokenPayerFromTransaction(transaction: Transaction): string {
  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  // Blank placeholders stand in for lookup-table accounts so their indices resolve.
  const lookups = "addressTableLookups" in compiled ? (compiled.addressTableLookups ?? []) : [];
  const blanks = (count: number) => Array<Address>(count).fill("" as Address);
  const instructions = getInstructionsFromCompiledTransactionMessage(compiled, {
    writable: blanks(lookups.reduce((sum, lookup) => sum + lookup.writableIndexes.length, 0)),
    readonly: blanks(lookups.reduce((sum, lookup) => sum + lookup.readonlyIndexes.length, 0)),
  });

  for (const ix of instructions) {
    const programAddress = ix.programAddress.toString();

    // Check if this is a token program instruction
    if (
      programAddress === TOKEN_PROGRAM_ADDRESS.toString() ||
      programAddress === TOKEN_2022_PROGRAM_ADDRESS.toString()
    ) {
      const accounts = ix.accounts ?? [];
      // TransferChecked account order: [source, mint, destination, owner, ...]
      if (accounts.length >= 4) {
        const ownerAddress = accounts[3].address.toString();
        if (ownerAddress) return ownerAddress;
      }
    }
  }

  return "";
}

/**
 * Create an RPC client for the specified network
 *
 * @param network - Network identifier (CAIP-2 or V1 format)
 * @param customRpcUrl - Optional custom RPC URL
 * @returns RPC client for the specified network
 */
export function createRpcClient(
  network: Network,
  customRpcUrl?: string,
):
  | RpcDevnet<SolanaRpcApiDevnet>
  | RpcTestnet<SolanaRpcApiTestnet>
  | RpcMainnet<SolanaRpcApiMainnet> {
  const caip2Network = normalizeNetwork(network);

  switch (caip2Network) {
    case SOLANA_DEVNET_CAIP2: {
      const url = customRpcUrl || DEVNET_RPC_URL;
      return createSolanaRpc(devnet(url)) as RpcDevnet<SolanaRpcApiDevnet>;
    }
    case SOLANA_TESTNET_CAIP2: {
      const url = customRpcUrl || TESTNET_RPC_URL;
      return createSolanaRpc(testnet(url)) as RpcTestnet<SolanaRpcApiTestnet>;
    }
    case SOLANA_MAINNET_CAIP2: {
      const url = customRpcUrl || MAINNET_RPC_URL;
      return createSolanaRpc(mainnet(url)) as RpcMainnet<SolanaRpcApiMainnet>;
    }
    default:
      throw new Error(`Unsupported network: ${network}`);
  }
}

/**
 * Resolve the transaction-lifetime blockhash for a payment.
 *
 * Prefers a server-provided blockhash carried in the 402 challenge
 * (`extra.recentBlockhash` + `extra.lastValidBlockHeight`) so the client needn't
 * make its own RPC round-trip. Falls back to fetching one from `rpc` when the
 * challenge omits it or contains a malformed value.
 *
 * @param rpc - RPC client used for the fallback fetch
 * @param requirements - The payment requirements (challenge) being paid
 * @returns The blockhash and its last-valid block height
 */
export async function resolveBlockhash(
  rpc: ReturnType<typeof createRpcClient>,
  requirements: PaymentRequirements,
): Promise<{ blockhash: Blockhash; lastValidBlockHeight: bigint }> {
  const provided = requirements.extra?.recentBlockhash;
  if (typeof provided === "string" && provided !== "") {
    try {
      if (getBase58Encoder().encode(provided).length === 32) {
        const lastValid = requirements.extra?.lastValidBlockHeight;
        let lastValidBlockHeight = 0n;
        if (typeof lastValid === "string" && /^\d+$/.test(lastValid)) {
          lastValidBlockHeight = BigInt(lastValid);
        } else if (
          typeof lastValid === "number" &&
          Number.isSafeInteger(lastValid) &&
          lastValid >= 0
        ) {
          lastValidBlockHeight = BigInt(lastValid);
        }

        return { blockhash: provided as Blockhash, lastValidBlockHeight };
      }
    } catch {
      // Invalid optional hints are ignored; fetch a usable blockhash below.
    }
  }

  const { value } = await rpc.getLatestBlockhash().send();
  return value;
}

/**
 * Resolve the channel open-slot anchor (`open_slot` PDA seed) for a payment.
 *
 * Prefers a server-provided slot carried in the 402 challenge
 * (`extra.recentSlot`) so the client needn't make its own RPC round-trip. Falls
 * back to `rpc.getSlot({ commitment: SLOT_COMMITMENT })` when the challenge
 * omits it or contains a malformed value. Finalized commitment keeps
 * `openSlot <= clock.slot` true when the open lands, matching the facilitator.
 *
 * @param rpc - RPC client used for the fallback fetch
 * @param requirements - The payment requirements (challenge) being paid
 * @returns The open slot as a u64 bigint
 */
export async function resolveOpenSlot(
  rpc: ReturnType<typeof createRpcClient>,
  requirements: PaymentRequirements,
): Promise<bigint> {
  const provided = requirements.extra?.recentSlot;
  if (provided !== undefined && provided !== null) {
    try {
      let parsed: bigint;
      if (typeof provided === "bigint") {
        parsed = provided;
      } else if (typeof provided === "number") {
        if (!Number.isSafeInteger(provided) || provided < 0) {
          throw new Error("extra.recentSlot must be a non-negative safe integer");
        }
        parsed = BigInt(provided);
      } else if (typeof provided === "string" && /^\d+$/.test(provided)) {
        parsed = BigInt(provided);
      } else {
        throw new Error("extra.recentSlot must be an unsigned integer");
      }
      if (parsed > (1n << 64n) - 1n) {
        throw new Error("extra.recentSlot must fit in u64");
      }
      return parsed;
    } catch {
      // Invalid optional hints are ignored; fetch a usable slot below.
    }
  }

  return await rpc.getSlot({ commitment: SLOT_COMMITMENT }).send();
}

/**
 * Get the default USDC mint address for a network
 *
 * @param network - Network identifier (CAIP-2 or V1 format)
 * @returns USDC mint address for the network
 */
export function getUsdcAddress(network: Network): string {
  return getDefaultAsset(network).asset;
}

/**
 * Get the mint address for a supported stablecoin on a network.
 *
 * @param symbol - Stablecoin symbol
 * @param network - Network identifier (CAIP-2 or V1 format)
 * @returns Mint address for the symbol and network
 */
export function getStablecoinAddress(symbol: string, network: Network): string {
  return getDefaultAsset(network, symbol).asset;
}

/**
 * Resolve a stablecoin symbol to a mint address. Unknown values are returned as-is.
 *
 * @param currency - Stablecoin symbol or raw mint address
 * @param network - Network identifier (CAIP-2 or V1 format)
 * @returns Mint address, undefined for SOL, or the original currency for unknown mints
 */
export function resolveStablecoinMint(currency: string, network: Network): string | undefined {
  const normalized = currency.toUpperCase();
  if (normalized === "SOL") return undefined;
  try {
    return getDefaultAsset(network, currency).asset;
  } catch {
    return currency;
  }
}

/**
 * Return the supported stablecoin symbol for a symbol or known mint address.
 *
 * @param currency - Stablecoin symbol or raw mint address
 * @returns Supported stablecoin symbol if recognized
 */
export function getStablecoinSymbol(currency: string): string | undefined {
  const normalized = currency.toUpperCase();
  for (const assets of Object.values(DEFAULT_ASSETS)) {
    if (!assets) continue;
    const match = assets.find(
      entry => entry.symbol.toUpperCase() === normalized || entry.asset === currency,
    );
    if (match) return match.symbol;
  }
}

/**
 * Return the known token program for a supported stablecoin symbol or mint.
 * Unknown values default to SPL Token.
 *
 * @param currency - Stablecoin symbol or raw mint address
 * @param network - Network identifier (CAIP-2 or V1 format)
 * @returns SPL Token or Token-2022 program address
 */
export function getStablecoinTokenProgram(currency: string, network: Network): string {
  const resolvedMint = resolveStablecoinMint(currency, network);
  if (!resolvedMint) return TOKEN_PROGRAM_ADDRESS.toString();
  const byMint = findDefaultAsset(resolvedMint, network);
  if (byMint) return byMint.tokenProgram;
  try {
    return getDefaultAsset(network, currency).tokenProgram;
  } catch {
    return TOKEN_PROGRAM_ADDRESS.toString();
  }
}

/**
 * Thrown by a {@link PendingSettlementStore}-aware confirmation wait (e.g.
 * `FacilitatorSvmSigner.confirmTransaction`) when the transaction reached the
 * chain and failed there — a definite onchain rejection, not a
 * confirmation-wait timeout whose outcome is still unknown. Callers must
 * treat this as terminal: release any dedup/pending-settlement lock and
 * report a failure instead of `settlement_pending`. Any other confirmation
 * error (timeout or otherwise) is treated conservatively as non-terminal,
 * since a fresh broadcast while the original might still land risks a
 * double-spend.
 */
export class TransactionOnchainFailureError extends Error {
  /**
   * Create the error for a transaction that reached the chain and failed there.
   *
   * @param message - Description of the onchain failure, e.g. the decoded transaction error
   */
  constructor(message: string) {
    super(message);
    this.name = "TransactionOnchainFailureError";
  }
}

/**
 * Persists `signature` under `key` in `store` so a subsequent settle attempt
 * for the same payload can reconcile against it instead of re-broadcasting,
 * then returns the `settlement_pending` response carrying `error`'s message.
 *
 * If the store write itself fails, a later retry has no record to reconcile
 * against — returning `settlement_pending` regardless would let it blindly
 * re-verify/re-broadcast and risk a double-send. In that case this instead
 * returns a terminal failure (`terminalReason`), preserving `signature` for
 * manual reconciliation.
 *
 * @param store - The pending-settlement store to update
 * @param key - Deterministic key for this payload (e.g. a signature or channel id)
 * @param signature - The broadcast signature to persist and report
 * @param payer - The payer address
 * @param network - Network the transaction was broadcast to
 * @param pendingReason - Error reason to report when the store write succeeds
 * @param terminalReason - Error reason to report when the store write fails
 * @param error - The confirmation-wait error that triggered this call
 * @returns The settlement_pending or terminal SettleResponse
 */
export async function recordPendingOrTerminal(
  store: PendingSettlementStore,
  key: string,
  signature: string,
  payer: string,
  network: Network,
  pendingReason: string,
  terminalReason: string,
  error: unknown,
): Promise<SettleResponse> {
  try {
    await store.set(key, signature);
  } catch (storeError) {
    return {
      success: false,
      errorReason: terminalReason,
      errorMessage: `settlement_pending, but failed to persist for retry: ${
        storeError instanceof Error ? storeError.message : String(storeError)
      }`,
      transaction: signature,
      network,
      payer,
    };
  }
  return {
    success: false,
    errorReason: pendingReason,
    errorMessage: error instanceof Error ? error.message : String(error),
    transaction: signature,
    network,
    payer,
  };
}

// Re-export from core for backward compatibility
export { convertToTokenAmount, numberToDecimalString } from "@x402/core/utils";
