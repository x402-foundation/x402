import type { Money } from "@x402/core/types";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";
import { findDefaultAsset, type ClientEvmSigner } from "@x402/evm";
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  hexToBytes,
  http,
  parseAbi,
  type Chain,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { base, baseSepolia } from "viem/chains";
import {
  CLEARING_DOMAIN_NAME,
  CLEARING_DOMAIN_VERSION,
  CLEARING_MAX_U64,
  CLEARING_WITHDRAWAL_PRIMARY_TYPE,
  CLEARING_WITHDRAWAL_TYPES,
} from "../constants";
import { ClearingOperatorClient, ClearingOperatorError } from "../operator";
import { deploymentChainId } from "../signature";
import {
  type ClearingAccountView,
  type ClearingDeployment,
  type ClearingPayout,
  type ClearingWithdrawal,
  type ClearingWithdrawalRequest,
  type ResolvedClearingDeployment,
  parseStrictAddress,
  validateSignatureBytes,
} from "../types";

const ERC20_APPROVE_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const SETTLEMENT_DEPOSIT_ABI = parseAbi(["function deposit(uint64 amount)"]);
const SETTLEMENT_WITHDRAW_PAYOUT_ABI = parseAbi([
  "function withdrawPayout(uint64 epoch, bytes proof)",
]);

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const TERMINAL_WITHDRAWAL_FAILURE_STATUSES = new Set([
  "failed",
  "rejected",
  "cancelled",
  "canceled",
  "expired",
]);

const KNOWN_CHAINS: ReadonlyMap<bigint, Chain> = new Map<bigint, Chain>([
  [8453n, base],
  [84532n, baseSepolia],
]);

/** Minimal public client interface needed to wait for onchain transaction confirmations. */
export interface ClearingPublicClient {
  waitForTransactionReceipt(parameters: { hash: `0x${string}` }): Promise<{ status: string }>;
}

/** Minimal wallet client interface needed to submit clearing contract transactions. */
export interface ClearingWalletClient {
  account?: { address: `0x${string}` } | `0x${string}`;
  chain?: Chain;
  writeContract(parameters: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    account?: unknown;
    chain?: Chain | null;
  }): Promise<`0x${string}`>;
}

/** Shared onchain RPC and polling options for clearing ledger operations. */
export interface ClearingLedgerOptions {
  /** Pre-configured viem wallet client (or compatible signer) for submitting transactions. */
  walletClient?: WalletClient | ClearingWalletClient;
  /** Pre-configured viem public client (or compatible client) for awaiting transaction receipts. */
  publicClient?: PublicClient | ClearingPublicClient;
  /** Optional viem `LocalAccount` used when constructing a wallet client from `rpcUrl`. */
  account?: LocalAccount;
  /** Optional JSON-RPC endpoint URL used to create viem clients when not provided directly. */
  rpcUrl?: string;
  /** Optional viem chain definition for custom/devnet chains. */
  chain?: Chain;
  /** Optional token decimals for non-default assets; derived automatically for default assets. */
  decimals?: number;
  /** Poll interval in milliseconds while awaiting operator state updates (default 5,000). */
  pollIntervalMs?: number;
  /** Optional AbortSignal to cancel operator polling and HTTP requests. */
  signal?: AbortSignal;
}

/** Options for depositing into a clearing settlement contract. */
export interface ClearingDepositOptions extends ClearingLedgerOptions {
  /** Wait until operator `open.spendable` increases by the deposited amount (default `true`). */
  waitForSpendable?: boolean;
}

/** Result of a clearing deposit operation. */
export interface ClearingDepositResult {
  /** Deposited amount in atomic token units. */
  amount: bigint;
  /** ERC-20 `approve` transaction hash. */
  approveTxHash: `0x${string}`;
  /** Settlement contract `deposit` transaction hash. */
  depositTxHash: `0x${string}`;
  /** Observed operator `open.spendable` balance after the deposit, when `waitForSpendable` is true. */
  spendable?: bigint;
}

/** Options for withdrawing from a clearing deployment. */
export interface ClearingWithdrawOptions extends ClearingLedgerOptions {
  /** Optional uint64 withdrawal tag (default `0n`). */
  tag?: bigint;
}

/** Result of a clearing withdrawal and onchain payout claim. */
export interface ClearingWithdrawResult {
  /** Operator-assigned withdrawal identifier. */
  id: string;
  /** Closed epoch whose payout was claimed. */
  epoch: string;
  /** Released payout amount in atomic token units. */
  released: bigint;
  /** Settlement contract `withdrawPayout` transaction hash. */
  claimTxHash: `0x${string}`;
}

/** Parameters for standalone `depositClearing`. */
export interface DepositClearingParams extends ClearingDepositOptions {
  deployment: ResolvedClearingDeployment;
  operator: ClearingOperatorClient;
  signer: ClientEvmSigner;
  amount: Money | bigint;
}

/** Parameters for standalone `withdrawClearing`. */
export interface WithdrawClearingParams extends ClearingWithdrawOptions {
  deployment: ResolvedClearingDeployment;
  operator: ClearingOperatorClient;
  signer: ClientEvmSigner;
  amountOrAll: "all" | Money | bigint;
}

/**
 * Checks whether a `ClientEvmSigner` is a viem `LocalAccount` capable of signing transactions.
 *
 * @param signer - Candidate signer object
 * @returns True when `signer` is a viem `LocalAccount`
 */
function isLocalAccount(signer: ClientEvmSigner): signer is ClientEvmSigner & LocalAccount {
  const candidate = signer as unknown as { type?: unknown; signTransaction?: unknown };
  return candidate.type === "local" && typeof candidate.signTransaction === "function";
}

/**
 * Resolves token decimals for a clearing deployment, rejecting conflicting overrides.
 *
 * @param deployment - Pinned clearing deployment
 * @param decimalsOverride - Optional caller-supplied decimals override
 * @returns Token decimal precision
 */
function resolveLedgerDecimals(deployment: ClearingDeployment, decimalsOverride?: number): number {
  const known = findDefaultAsset(deployment.asset, deployment.network);
  if (
    known !== undefined &&
    decimalsOverride !== undefined &&
    decimalsOverride !== known.decimals
  ) {
    throw new Error(
      `clearing ledger: decimals (${decimalsOverride}) disagrees with known asset (${known.decimals})`,
    );
  }
  const resolved = decimalsOverride ?? known?.decimals;
  if (resolved === undefined || !Number.isInteger(resolved) || resolved < 0 || resolved > 18) {
    throw new Error("clearing ledger: decimals must be provided for non-default assets");
  }
  return resolved;
}

/**
 * Parses a human-readable `Money` value or atomic `bigint` into a positive `uint64` token amount.
 *
 * @param amount - Human-readable `Money` (e.g. `"$5"`, `"1.5 USDC"`, `2.5`) or atomic `bigint`
 * @param decimals - Token decimal precision
 * @returns Positive atomic amount within `[1, 2^64 - 1]`
 */
export function parseClearingLedgerAmount(amount: Money | bigint, decimals: number): bigint {
  let atomic: bigint;
  if (typeof amount === "bigint") {
    atomic = amount;
  } else {
    const { amount: decimalStr, symbol } = parseMoney(amount);
    if (symbol !== undefined && symbol !== "USDC") {
      throw new Error("clearing ledger: amount must be in USD or USDC");
    }
    if ((decimalStr.split(".")[1] ?? "").length > decimals) {
      throw new Error(`clearing ledger: amount has more than ${decimals} decimal places`);
    }
    atomic = BigInt(convertToTokenAmount(decimalStr, decimals));
  }
  if (atomic <= 0n) {
    throw new Error("clearing ledger: amount must be greater than zero");
  }
  if (atomic > CLEARING_MAX_U64) {
    throw new Error("clearing ledger: amount exceeds uint64 range");
  }
  return atomic;
}

/**
 * Builds the EIP-712 typed data payload for signing a clearing `Withdrawal` message.
 *
 * @param deployment - Pinned clearing deployment
 * @param message - Withdrawal message fields
 * @param message.epoch - Open epoch number
 * @param message.account - Checksummed EVM account address
 * @param message.amount - Atomic withdrawal amount (`CLEARING_MAX_U64` for `"all"`)
 * @param message.tag - Unsigned 64-bit withdrawal tag
 * @returns EIP-712 typed data object compatible with `ClientEvmSigner.signTypedData`
 */
export function buildWithdrawalTypedData(
  deployment: ClearingDeployment,
  message: {
    epoch: bigint;
    account: `0x${string}`;
    amount: bigint;
    tag: bigint;
  },
): {
  domain: {
    name: string;
    version: string;
    chainId: number | bigint;
    verifyingContract: `0x${string}`;
    salt: `0x${string}`;
  };
  types: typeof CLEARING_WITHDRAWAL_TYPES;
  primaryType: typeof CLEARING_WITHDRAWAL_PRIMARY_TYPE;
  message: {
    epoch: bigint;
    account: `0x${string}`;
    amount: bigint;
    tag: bigint;
  };
} {
  const chainIdBig = deploymentChainId(deployment.network);
  const chainId = chainIdBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(chainIdBig) : chainIdBig;
  return {
    domain: {
      name: CLEARING_DOMAIN_NAME,
      version: CLEARING_DOMAIN_VERSION,
      chainId,
      verifyingContract: deployment.settlement,
      salt: deployment.salt,
    },
    types: CLEARING_WITHDRAWAL_TYPES,
    primaryType: CLEARING_WITHDRAWAL_PRIMARY_TYPE,
    message,
  };
}

/**
 * Resolves a viem `Chain` definition for the given deployment.
 *
 * @param deployment - Pinned clearing deployment
 * @param explicitChain - Optional caller-supplied chain
 * @param rpcUrl - Optional RPC URL used when synthesizing a custom chain
 * @returns Resolved `Chain`, or `undefined` when no custom chain is required
 */
function resolveChain(
  deployment: ClearingDeployment,
  explicitChain?: Chain,
  rpcUrl?: string,
): Chain | undefined {
  if (explicitChain) {
    return explicitChain;
  }
  const chainIdBig = deploymentChainId(deployment.network);
  const known = KNOWN_CHAINS.get(chainIdBig);
  if (known) {
    return known;
  }
  if (rpcUrl && chainIdBig <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return defineChain({
      id: Number(chainIdBig),
      name: deployment.network,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    });
  }
  return undefined;
}

/**
 * Resolves the `(publicClient, walletClient, chain)` tuple needed for onchain clearing transactions.
 *
 * @param deployment - Pinned clearing deployment
 * @param signer - Clearing client signer (used directly when it is a viem `LocalAccount`)
 * @param options - Caller-provided viem clients or RPC options
 * @returns Resolved public client, wallet client, and optional chain
 */
function resolveClients(
  deployment: ClearingDeployment,
  signer: ClientEvmSigner,
  options: ClearingLedgerOptions,
): {
  publicClient: ClearingPublicClient;
  walletClient: ClearingWalletClient;
  chain?: Chain;
} {
  const rpcUrl = options.rpcUrl?.trim() || undefined;
  const chain = resolveChain(deployment, options.chain, rpcUrl);

  let walletClient: ClearingWalletClient;
  if (options.walletClient) {
    walletClient = options.walletClient as ClearingWalletClient;
  } else {
    const localAccount = options.account ?? (isLocalAccount(signer) ? signer : undefined);
    if (!localAccount) {
      throw new Error(
        "clearing ledger: walletClient or a viem LocalAccount (via signer or options.account) is required",
      );
    }
    const effectiveRpcUrl = rpcUrl ?? chain?.rpcUrls.default.http[0];
    if (!effectiveRpcUrl) {
      throw new Error("clearing ledger: rpcUrl or walletClient is required");
    }
    walletClient = createWalletClient({
      account: localAccount,
      chain,
      transport: http(effectiveRpcUrl),
    }) as unknown as ClearingWalletClient;
  }

  let publicClient: ClearingPublicClient;
  if (options.publicClient) {
    publicClient = options.publicClient as ClearingPublicClient;
  } else {
    const effectiveRpcUrl = rpcUrl ?? chain?.rpcUrls.default.http[0];
    if (!effectiveRpcUrl) {
      throw new Error("clearing ledger: publicClient or rpcUrl is required");
    }
    publicClient = createPublicClient({
      chain,
      transport: http(effectiveRpcUrl),
    }) as unknown as ClearingPublicClient;
  }

  return { publicClient, walletClient, chain };
}

/**
 * Sleeps for `ms` milliseconds, rejecting immediately if `signal` aborts.
 *
 * @param ms - Delay in milliseconds
 * @param signal - Optional AbortSignal
 * @returns Promise resolving after the delay
 */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error("clearing ledger: operation aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("clearing ledger: operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits for an onchain transaction receipt and throws if the transaction reverted.
 *
 * @param publicClient - Public client used to await the receipt
 * @param hash - Transaction hash
 * @returns Confirmed transaction hash
 */
async function confirmTransaction(
  publicClient: ClearingPublicClient,
  hash: `0x${string}`,
): Promise<`0x${string}`> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`clearing ledger: transaction ${hash} reverted`);
  }
  return hash;
}

/**
 * Normalizes and validates a 65-byte ECDSA signature returned by `ClientEvmSigner.signTypedData`.
 *
 * @param rawSig - Raw signature string
 * @returns Canonical 65-byte signature hex string
 */
function normalizeSignature(rawSig: unknown): `0x${string}` {
  if (typeof rawSig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(rawSig)) {
    throw new Error("clearing ledger: signer returned an invalid signature");
  }
  const bytes = hexToBytes(rawSig as `0x${string}`);
  if (bytes[64] === 0 || bytes[64] === 1) {
    bytes[64] += 27;
  }
  validateSignatureBytes(bytes);
  return bytesToHex(bytes);
}

/**
 * Resolves a validated positive polling interval in milliseconds.
 *
 * @param pollIntervalMs - Optional caller-supplied poll interval
 * @returns Validated poll interval in milliseconds
 */
function resolvePollIntervalMs(pollIntervalMs?: number): number {
  const interval = pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(interval) || interval < 0) {
    throw new Error("clearing ledger: pollIntervalMs must be a non-negative number");
  }
  return interval;
}

/**
 * Reads an account's open epoch view (`epoch`, `spendable`, `received`, `deploymentId`)
 * from the clearing operator's `GET /v1/accounts/{address}`.
 *
 * @param operator - Clearing operator HTTP client
 * @param address - EVM account address
 * @param signal - Optional AbortSignal to cancel the request
 * @returns Open epoch account view
 */
export async function getClearingAccount(
  operator: ClearingOperatorClient,
  address: `0x${string}`,
  signal?: AbortSignal,
): Promise<ClearingAccountView> {
  return operator.getAccount(parseStrictAddress(address), signal);
}

/**
 * Deposits ERC-20 tokens into the clearing settlement contract (`approve` + `deposit(uint64)`)
 * and optionally waits for operator `open.spendable` to reflect the deposit.
 *
 * @param params - Deployment, operator client, signer, deposit amount, and RPC/polling options
 * @returns Transaction hashes, atomic amount, and optional updated spendable balance
 */
export async function depositClearing(
  params: DepositClearingParams,
): Promise<ClearingDepositResult> {
  const payer = parseStrictAddress(params.signer.address);
  const decimals = resolveLedgerDecimals(params.deployment, params.decimals);
  const atomicAmount = parseClearingLedgerAmount(params.amount, decimals);
  const waitForSpendable = params.waitForSpendable ?? true;
  const pollIntervalMs = resolvePollIntervalMs(params.pollIntervalMs);
  const { publicClient, walletClient, chain } = resolveClients(
    params.deployment,
    params.signer,
    params,
  );

  let targetSpendable: bigint | undefined;
  if (waitForSpendable) {
    const before = await params.operator.getAccount(payer, params.signal);
    targetSpendable = BigInt(before.spendable) + atomicAmount;
  }

  const writeBase = {
    ...(walletClient.account !== undefined ? { account: walletClient.account } : {}),
    ...(walletClient.chain !== undefined
      ? { chain: walletClient.chain }
      : chain !== undefined
        ? { chain }
        : {}),
  };

  const approveTxHash = await walletClient.writeContract({
    ...writeBase,
    address: params.deployment.asset,
    abi: ERC20_APPROVE_ABI,
    functionName: "approve",
    args: [params.deployment.settlement, atomicAmount],
  });
  await confirmTransaction(publicClient, approveTxHash);

  const depositTxHash = await walletClient.writeContract({
    ...writeBase,
    address: params.deployment.settlement,
    abi: SETTLEMENT_DEPOSIT_ABI,
    functionName: "deposit",
    args: [atomicAmount],
  });
  await confirmTransaction(publicClient, depositTxHash);

  if (!waitForSpendable || targetSpendable === undefined) {
    return {
      amount: atomicAmount,
      approveTxHash,
      depositTxHash,
    };
  }

  for (;;) {
    const current = await params.operator.getAccount(payer, params.signal);
    const spendable = BigInt(current.spendable);
    if (spendable >= targetSpendable) {
      return {
        amount: atomicAmount,
        approveTxHash,
        depositTxHash,
        spendable,
      };
    }
    await sleepWithSignal(pollIntervalMs, params.signal);
  }
}

/**
 * Polls `GET /v1/withdrawals/{id}` until the withdrawal reaches `status === "ready"`.
 *
 * @param operator - Clearing operator HTTP client
 * @param withdrawalId - Operator-assigned withdrawal identifier
 * @param pollIntervalMs - Delay between poll attempts in milliseconds
 * @param signal - Optional AbortSignal
 * @returns Ready `ClearingWithdrawal`
 */
async function waitForWithdrawalReady(
  operator: ClearingOperatorClient,
  withdrawalId: string,
  pollIntervalMs: number,
  signal?: AbortSignal,
): Promise<ClearingWithdrawal> {
  for (;;) {
    try {
      const withdrawal = await operator.getWithdrawal(withdrawalId, signal);
      if (withdrawal.status === "ready") {
        return withdrawal;
      }
      if (TERMINAL_WITHDRAWAL_FAILURE_STATUSES.has(withdrawal.status.toLowerCase())) {
        throw new Error(
          `clearing ledger: withdrawal ${withdrawalId} ended in status ${withdrawal.status}`,
        );
      }
    } catch (err) {
      const retryable =
        err instanceof ClearingOperatorError &&
        (err.code === "transport_error" || err.status === 503);
      if (!retryable) {
        throw err;
      }
    }
    await sleepWithSignal(pollIntervalMs, signal);
  }
}

/**
 * Polls `GET /v1/epochs/{epoch}/payouts/{account}` until the epoch payout proof is available.
 *
 * @param operator - Clearing operator HTTP client
 * @param epoch - Closed epoch decimal string
 * @param account - Checksummed EVM account address
 * @param pollIntervalMs - Delay between poll attempts in milliseconds
 * @param signal - Optional AbortSignal
 * @returns Validated `ClearingPayout` proof bundle
 */
async function waitForPayout(
  operator: ClearingOperatorClient,
  epoch: string,
  account: `0x${string}`,
  pollIntervalMs: number,
  signal?: AbortSignal,
): Promise<ClearingPayout> {
  for (;;) {
    try {
      return await operator.getPayout(epoch, account, signal);
    } catch (err) {
      const retryable =
        err instanceof ClearingOperatorError &&
        (err.code === "transport_error" ||
          err.code === "unknown_epoch" ||
          err.status === 503 ||
          err.status === 404);
      if (!retryable) {
        throw err;
      }
    }
    await sleepWithSignal(pollIntervalMs, signal);
  }
}

/**
 * Signs an EIP-712 `Withdrawal` request, submits it to `POST /v1/withdrawals`, waits until the
 * withdrawal is `ready`, fetches the epoch payout proof, and claims it onchain via
 * `settlement.withdrawPayout(uint64, bytes)`.
 *
 * @param params - Deployment, operator client, signer, withdrawal amount or `"all"`, and RPC/polling options
 * @returns Withdrawal identifier, epoch, released atomic amount, and claim transaction hash
 */
export async function withdrawClearing(
  params: WithdrawClearingParams,
): Promise<ClearingWithdrawResult> {
  const payer = parseStrictAddress(params.signer.address);
  const pollIntervalMs = resolvePollIntervalMs(params.pollIntervalMs);
  const tag = params.tag ?? 0n;
  if (tag < 0n || tag > CLEARING_MAX_U64) {
    throw new Error("clearing ledger: tag must be a uint64");
  }

  const withdrawAll =
    typeof params.amountOrAll === "string" && params.amountOrAll.trim().toLowerCase() === "all";
  const amount = withdrawAll
    ? CLEARING_MAX_U64
    : parseClearingLedgerAmount(
        params.amountOrAll,
        resolveLedgerDecimals(params.deployment, params.decimals),
      );

  const { publicClient, walletClient, chain } = resolveClients(
    params.deployment,
    params.signer,
    params,
  );

  const open = await params.operator.getAccount(payer, params.signal);
  const spendable = BigInt(open.spendable);
  if (spendable === 0n) {
    throw new Error("clearing ledger: spendable balance is zero; nothing to withdraw");
  }
  if (!withdrawAll && spendable < amount) {
    throw new Error(
      `clearing ledger: only ${open.spendable} atomic units spendable; requested ${amount.toString()}`,
    );
  }

  const typedData = buildWithdrawalTypedData(params.deployment, {
    epoch: BigInt(open.epoch),
    account: payer,
    amount,
    tag,
  });
  const rawSig = await params.signer.signTypedData({
    domain: { ...typedData.domain },
    types: { Withdrawal: [...typedData.types.Withdrawal] },
    primaryType: typedData.primaryType,
    message: { ...typedData.message },
  });
  const signature = normalizeSignature(rawSig);

  const requestBody: ClearingWithdrawalRequest = withdrawAll
    ? {
        account: payer,
        withdrawal: {
          action: "all",
          deployment: open.deploymentId,
          epoch: open.epoch,
          tag: tag.toString(),
        },
        signature,
      }
    : {
        account: payer,
        withdrawal: {
          action: "amount",
          deployment: open.deploymentId,
          amount: amount.toString(),
          epoch: open.epoch,
          tag: tag.toString(),
        },
        signature,
      };

  const requested = await params.operator.requestWithdrawal(requestBody, params.signal);
  const ready =
    requested.status === "ready"
      ? requested
      : await waitForWithdrawalReady(params.operator, requested.id, pollIntervalMs, params.signal);

  const released = BigInt(ready.released);
  if (released === 0n) {
    throw new Error("clearing ledger: withdrawal released zero");
  }

  const payout = await waitForPayout(
    params.operator,
    ready.epoch,
    ready.account,
    pollIntervalMs,
    params.signal,
  );

  const writeBase = {
    ...(walletClient.account !== undefined ? { account: walletClient.account } : {}),
    ...(walletClient.chain !== undefined
      ? { chain: walletClient.chain }
      : chain !== undefined
        ? { chain }
        : {}),
  };

  const claimTxHash = await walletClient.writeContract({
    ...writeBase,
    address: params.deployment.settlement,
    abi: SETTLEMENT_WITHDRAW_PAYOUT_ABI,
    functionName: "withdrawPayout",
    args: [BigInt(payout.epoch), payout.proof],
  });
  await confirmTransaction(publicClient, claimTxHash);

  return {
    id: ready.id,
    epoch: payout.epoch,
    released,
    claimTxHash,
  };
}
