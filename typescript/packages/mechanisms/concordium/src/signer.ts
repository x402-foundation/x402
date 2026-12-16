import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import {
  AccountAddress,
  AccountSigner,
  buildBasicAccountSigner,
  TransactionHash,
  CcdAmount,
  AccountInfo,
  Token,
  TokenId,
  isRpcError,
  type BlockItemStatus,
} from "@concordium/web-sdk";
import type { Network } from "@x402/core/types";
import { Transaction } from "@concordium/web-sdk/transactions";
import type { SignableV1Transaction, TransactionInfo, TransactionStatus } from "./types";

/**
 * Client-side signer for building and signing Concordium transactions as sender.
 */
export interface ClientConcordiumSigner {
  accountAddress: AccountAddress.Type;
  signer: AccountSigner;
}

/**
 * gRPC Config interface
 */
export interface GrpcConfig {
  host: string;
  port: number;
  useTls?: boolean;
}

/**
 * Facilitator-side signer for Concordium sponsored transactions.
 *
 * The facilitator:
 *   1. Verifies sender signatures cryptographically (Rule 8)
 *   2. Adds its sponsor signature to the client's partially-signed tx
 *   3. Submits the fully-signed tx to the node
 *   4. Waits for finalization and returns the on-chain outcome
 */
export interface FacilitatorConcordiumSigner {
  /** Sponsor account address (base58check string). */
  getAddress(): string;

  /** CAIP-2 network this signer is connected to. */
  getNetwork(): Network;

  /** Fetches on-chain account info for cryptographic signature verification (Rule 8). */
  getAccountInfo(address: string): Promise<AccountInfo>;

  /** Adds the sponsor signature to a client-signed V1 transaction. */
  addSponsorSignature(tx: SignableV1Transaction): Promise<Transaction.JSON>;

  /** Finalizes and submits a fully-signed transaction. Returns tx hash (hex). */
  submitTransaction(signedTxJSON: Transaction.JSON): Promise<string>;

  /** Waits for finalization and returns on-chain details. */
  waitForFinalization(txHash: string, timeoutMs?: number): Promise<TransactionInfo>;

  /** Returns the sender's PLT balance in smallest units for the given token id. */
  getTokenBalance(address: string, tokenId: string): Promise<bigint | undefined>;

  /** Returns the on-chain PLT decimals/exponent for the given token id. */
  getTokenDecimals(tokenId: string): Promise<number>;
}

/**
 * Creates a `FacilitatorConcordiumSigner` from a sponsor address,
 * a hex-encoded Ed25519 private key, and gRPC connection config.
 *
 * This is the recommended path for facilitator deployments — it matches
 * how every other mechanism (EVM, SVM, AVM, Stellar, Hedera, TVM) reads
 * a private key from an environment variable.
 *
 * @param sponsorAddress - Sponsor account address (base58check string)
 * @param privateKey      - Hex-encoded Ed25519 private key (e.g. from CCD_FACILITATOR_PRIVATE_KEY env var)
 * @param grpcConfig      - gRPC connection parameters, optionally including the CAIP-2 network
 * @returns A FacilitatorConcordiumSigner instance
 *
 * @example
 * ```typescript
 * import { getConcordiumGrpcUrl, parseGrpcUrl } from "@x402/concordium";
 *
 * const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(network));
 *
 * const signer = toConcordiumFacilitatorSigner(
 *   process.env.CCD_FACILITATOR_ADDRESS,
 *   process.env.CCD_FACILITATOR_PRIVATE_KEY,
 *   { host, port, useTls: true },
 * );
 * ```
 */
export function toConcordiumFacilitatorSigner(
  sponsorAddress: string,
  privateKey: string,
  grpcConfig: GrpcConfig & { network?: Network },
): FacilitatorConcordiumSigner;

/**
 * Creates a `FacilitatorConcordiumSigner` from a sponsor address,
 * an already-built account signer, and gRPC connection config.
 *
 * Use this overload when you already have an `AccountSigner` instance.
 *
 * @param sponsorAddress - Sponsor account address (base58check string)
 * @param sponsorSigner  - Pre-built AccountSigner instance
 * @param grpcConfig     - gRPC connection parameters, optionally including the CAIP-2 network
 * @returns A FacilitatorConcordiumSigner instance
 *
 * @example
 * ```typescript
 * import { buildBasicAccountSigner } from "@concordium/web-sdk";
 * import { getConcordiumGrpcUrl, parseGrpcUrl } from "@x402/concordium";
 *
 * const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(network));
 *
 * const signer = toConcordiumFacilitatorSigner(
 *   process.env.CCD_FACILITATOR_ADDRESS!,
 *   buildBasicAccountSigner(process.env.CCD_FACILITATOR_PRIVATE_KEY!),
 *   { host, port, useTls: true },
 * );
 * ```
 */
export function toConcordiumFacilitatorSigner(
  sponsorAddress: string,
  sponsorSigner: AccountSigner,
  grpcConfig: GrpcConfig & { network?: Network },
): FacilitatorConcordiumSigner;

/**
 * Implementation — dispatches to the shared helper after resolving the signer.
 *
 * @param sponsorAddress - Sponsor account address (base58check string)
 * @param signerOrKey    - Either a pre-built AccountSigner or a hex-encoded Ed25519 private key
 * @param grpcConfig     - gRPC connection parameters, optionally including the CAIP-2 network
 * @returns A FacilitatorConcordiumSigner instance
 */
export function toConcordiumFacilitatorSigner(
  sponsorAddress: string,
  signerOrKey: AccountSigner | string,
  grpcConfig: GrpcConfig & { network?: Network },
): FacilitatorConcordiumSigner {
  const sponsorSigner: AccountSigner =
    typeof signerOrKey === "string" ? buildBasicAccountSigner(signerOrKey) : signerOrKey;

  return createFacilitatorSigner(sponsorAddress, sponsorSigner, grpcConfig);
}

const BLOCK_ITEM_STATUS_POLL_MS = 200;

/**
 * Poll interval once the node has the transaction.
 * Finality is on the order of 10s, so this stays well under the default timeout
 * without a status read on every 200ms tick.
 */
const BLOCK_ITEM_STATUS_KNOWN_POLL_MS = 1_000;

/**
 * The transaction reached a finalized block and failed there.
 * A timeout or an RPC error is not this error: those outcomes are still unknown.
 */
export class TransactionOnchainFailureError extends Error {
  /**
   * Creates the error for a transaction that finalized and failed.
   *
   * @param txHash - Transaction hash that failed
   */
  constructor(txHash: string) {
    super(`Transaction ${txHash} failed on-chain`);
    this.name = "TransactionOnchainFailureError";
  }
}

type StatusRead =
  | { kind: "status"; status: BlockItemStatus | undefined }
  | { kind: "error"; error: unknown }
  | { kind: "deadline" };

/**
 * Resolves with the status read when it settles inside `budgetMs`.
 * A late resolution or rejection does not surface after the budget.
 *
 * @param read - In-flight block item status call
 * @param budgetMs - Remaining time before the finalization deadline
 * @returns The status, the RPC error, or `deadline` when the budget expires first
 */
async function readStatusWithinBudget(
  read: Promise<BlockItemStatus | undefined>,
  budgetMs: number,
): Promise<StatusRead> {
  const settled: Promise<StatusRead> = read.then(
    (status): StatusRead => ({ kind: "status", status }),
    (error: unknown): StatusRead => ({ kind: "error", error }),
  );
  if (budgetMs <= 0) {
    return { kind: "deadline" };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<StatusRead>(resolve => {
    timer = setTimeout(() => resolve({ kind: "deadline" }), budgetMs);
  });

  try {
    return await Promise.race([settled, deadline]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Shared internal helper — builds the FacilitatorConcordiumSigner object
 * from a resolved AccountSigner. Both public overloads delegate here.
 *
 * @param sponsorAddress - Sponsor account address (base58check string)
 * @param sponsorSigner  - Resolved AccountSigner instance
 * @param grpcConfig     - gRPC connection parameters, optionally including the CAIP-2 network
 * @returns A FacilitatorConcordiumSigner instance
 */
function createFacilitatorSigner(
  sponsorAddress: string,
  sponsorSigner: AccountSigner,
  grpcConfig: GrpcConfig & { network?: Network },
): FacilitatorConcordiumSigner {
  const sponsorAccount = AccountAddress.fromBase58(sponsorAddress);

  const creds =
    grpcConfig.useTls !== false ? credentials.createSsl() : credentials.createInsecure();

  const grpcClient = new ConcordiumGRPCNodeClient(grpcConfig.host, grpcConfig.port, creds);

  return {
    getAddress(): string {
      return sponsorAccount.toString();
    },

    getNetwork(): Network {
      return grpcConfig.network ?? "ccd:*";
    },

    async getAccountInfo(address: string): Promise<AccountInfo> {
      const accountAddress = AccountAddress.fromBase58(address);
      return grpcClient.getAccountInfo(accountAddress);
    },

    async addSponsorSignature(tx: SignableV1Transaction): Promise<Transaction.JSON> {
      const signable = Transaction.signableFromJSON(tx);

      const sponsored = await Transaction.sponsor(
        signable as Parameters<typeof Transaction.sponsor>[0],
        sponsorSigner,
      );

      return Transaction.toJSON(sponsored);
    },

    async submitTransaction(signedTxJSON: Transaction.JSON): Promise<string> {
      const signable = Transaction.signableFromJSON(signedTxJSON);
      const finalized = Transaction.finalize(signable);

      const txHash = await grpcClient.sendTransaction(finalized);

      return txHash.toString();
    },

    async waitForFinalization(txHash: string, timeoutMs = 60_000): Promise<TransactionInfo> {
      const hash = TransactionHash.fromHexString(txHash);
      const blockStatus = await readBlockItemStatus(grpcClient, hash, timeoutMs);

      const status = blockStatus.status === "finalized" ? "finalized" : "committed";
      const summary = (blockStatus as unknown as Record<string, unknown>).outcome as
        | { summary: Record<string, unknown> }
        | undefined;

      if (!summary?.summary) {
        return { txHash, status, sender: "" };
      }

      const sender: string = (summary.summary.sender as { address?: string })?.address ?? "";

      if (summary.summary.transactionType === "failed") {
        throw new TransactionOnchainFailureError(txHash);
      }

      return parseTransactionSummary(txHash, status, sender, summary.summary);
    },

    async getTokenBalance(address: string, tokenId: string): Promise<bigint | undefined> {
      const token = await Token.fromId(grpcClient, TokenId.fromString(tokenId));
      const balance = await Token.balanceOf(token, AccountAddress.fromBase58(address));
      return balance?.value;
    },

    async getTokenDecimals(tokenId: string): Promise<number> {
      const token = await Token.fromId(grpcClient, TokenId.fromString(tokenId));
      return token.info.state.decimals;
    },
  };
}

/**
 * Polls block item status until the transaction is finalized or the deadline passes.
 * RPC NOT_FOUND means the node has not indexed the transaction yet, and is retried
 * quickly. A known non-final status is retried more slowly.
 * A response counts only when it arrives before the deadline. No read starts after it.
 *
 * @param grpcClient - Node gRPC client
 * @param hash - Transaction hash
 * @param timeoutMs - Maximum wait in milliseconds
 * @returns The finalized status, or the latest non-final status observed before the deadline
 */
async function readBlockItemStatus(
  grpcClient: ConcordiumGRPCNodeClient,
  hash: TransactionHash.Type,
  timeoutMs: number,
): Promise<BlockItemStatus> {
  const txHash = hash.toString();
  const deadline = Date.now() + timeoutMs;
  let latest: BlockItemStatus | undefined;
  let reachedDeadline = false;

  while (Date.now() < deadline && !reachedDeadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }

    const outcome = await readStatusWithinBudget(grpcClient.getBlockItemStatus(hash), remaining);
    let interval = BLOCK_ITEM_STATUS_POLL_MS;

    switch (outcome.kind) {
      case "deadline":
        reachedDeadline = true;
        break;
      case "error":
        if (!isRpcError(outcome.error) || outcome.error.code !== "NOT_FOUND") {
          throw outcome.error;
        }
        break;
      case "status":
        if (!outcome.status) {
          throw new Error(`Transaction ${txHash} not found after finalization`);
        }
        if (outcome.status.status === "finalized") {
          return outcome.status;
        }
        latest = outcome.status;
        interval = BLOCK_ITEM_STATUS_KNOWN_POLL_MS;
        break;
      default: {
        const unreachable: never = outcome;
        throw new Error(`Unhandled block item status read: ${String(unreachable)}`);
      }
    }

    if (reachedDeadline) {
      break;
    }

    const waitMs = Math.min(interval, deadline - Date.now());
    if (waitMs <= 0) {
      break;
    }
    await new Promise(resolve => {
      setTimeout(resolve, waitMs);
    });
  }

  if (latest) {
    return latest;
  }
  throw new Error(`Transaction ${txHash} finalization timed out`);
}

/**
 * Parses on-chain transaction summary into a TransactionInfo object.
 *
 * @param txHash - The transaction hash (hex string)
 * @param status - The finalization status
 * @param sender - The sender account address
 * @param summary - The on-chain transaction summary
 * @returns Parsed transaction info with recipient, amount, and asset details
 */
function parseTransactionSummary(
  txHash: string,
  status: TransactionStatus,
  sender: string,
  summary: Record<string, unknown>,
): TransactionInfo {
  const transactionType = summary.transactionType as string;

  // Native CCD transfer
  if (
    (transactionType === "transfer" || transactionType === "transferWithMemo") &&
    summary.transfer
  ) {
    const transfer = summary.transfer as Record<string, unknown>;
    const amountMicroCcd = transfer.amount
      ? CcdAmount.toMicroCcd(transfer.amount as CcdAmount.Type)
      : 0n;

    return {
      txHash,
      status,
      sender,
      recipient: (transfer.to as { address?: string })?.address,
      amount: amountMicroCcd.toString(),
      asset: "CCD",
    };
  }

  // PLT token transfer
  if (
    transactionType === "tokenUpdate" &&
    Array.isArray(summary.events) &&
    summary.events.length > 0
  ) {
    const transferEvent = (summary.events as Array<Record<string, unknown>>).find(
      e => e.tag === "TokenTransfer",
    );

    if (transferEvent) {
      return {
        txHash,
        status,
        sender,
        recipient: ((transferEvent.to as Record<string, unknown>)?.address as { address?: string })
          ?.address,
        amount: (
          (transferEvent.amount as Record<string, unknown>)?.value as { toString(): string }
        )?.toString(),
        asset: (transferEvent.tokenId as { value?: string })?.value,
      };
    }
  }

  return { txHash, status, sender };
}
