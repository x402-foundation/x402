import type { Money } from "@x402/core/types";
import type { ClientEvmSigner } from "@x402/evm";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseAbi,
  type Chain,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { base, baseSepolia } from "viem/chains";
import {
  CLEARING_MAX_TIMEOUT_MS,
  CLEARING_MAX_U64,
  CLEARING_WITHDRAWAL_PRIMARY_TYPE,
  CLEARING_WITHDRAWAL_TYPES,
} from "../constants";
import { ClearingOperatorClient, ClearingOperatorError } from "../operator";
import { buildClearingDomain, deploymentChainId, resolveClearingDecimals } from "../signature";
import {
  type ClearingAccountView,
  type ClearingDeployment,
  type ClearingPayout,
  type ClearingWithdrawal,
  type ClearingWithdrawalRequest,
  type ResolvedClearingDeployment,
  normalizeSignerSignature,
  parseClearingMoneyUnits,
  parseStrictAddress,
} from "../types";

const ERC20_APPROVE_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const SETTLEMENT_DEPOSIT_ABI = parseAbi(["function deposit(uint64 amount)"]);
const SETTLEMENT_WITHDRAW_PAYOUT_ABI = parseAbi([
  "function withdrawPayout(uint64 epoch, bytes proof)",
]);

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_DEPOSIT_WAIT_TIMEOUT_MS = 120_000;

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
  /**
   * Optional JSON-RPC endpoint URL used to create viem clients when not provided directly.
   * When omitted on Base (`eip155:8453`) or Base Sepolia (`eip155:84532`), falls back to viem's
   * default public RPC; pass a dedicated `rpcUrl` or viem clients in production.
   */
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
  /** Maximum time in milliseconds to wait for `open.spendable` after deposit confirms (default 120,000). */
  waitTimeoutMs?: number;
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
  return (
    "type" in signer &&
    signer.type === "local" &&
    "signTransaction" in signer &&
    typeof signer.signTransaction === "function"
  );
}

/**
 * Parses a human-readable `Money` value or atomic `bigint` into a positive `uint64` token amount.
 *
 * @param amount - Human-readable `Money` (e.g. `"$5"`, `"1.5 USDC"`, `2.5`) or atomic `bigint`
 * @param decimals - Token decimal precision
 * @returns Positive atomic amount within `[1, 2^64 - 1]`
 */
export function parseClearingLedgerAmount(amount: Money | bigint, decimals: number): bigint {
  const atomic =
    typeof amount === "bigint"
      ? amount
      : BigInt(parseClearingMoneyUnits(amount, decimals, "clearing ledger", "amount"));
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
  return {
    domain: buildClearingDomain(deployment),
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
  const effectiveRpcUrl = rpcUrl ?? chain?.rpcUrls.default.http[0];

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
 * Submits a contract write transaction, awaits its receipt, and throws if it reverted.
 *
 * @param clients - Resolved public/wallet clients and optional chain
 * @param clients.publicClient - Public client used to await the receipt
 * @param clients.walletClient - Wallet client used to submit the transaction
 * @param clients.chain - Optional fallback chain
 * @param request - Contract write parameters
 * @param request.address - Target contract address
 * @param request.abi - Target contract ABI
 * @param request.functionName - Contract function name
 * @param request.args - Optional contract function arguments
 * @returns Confirmed transaction hash
 */
async function writeAndConfirm(
  clients: {
    publicClient: ClearingPublicClient;
    walletClient: ClearingWalletClient;
    chain?: Chain;
  },
  request: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
  },
): Promise<`0x${string}`> {
  const resolvedChain = clients.walletClient.chain ?? clients.chain;
  const hash = await clients.walletClient.writeContract({
    ...(clients.walletClient.account !== undefined
      ? { account: clients.walletClient.account }
      : {}),
    ...(resolvedChain !== undefined ? { chain: resolvedChain } : {}),
    ...request,
  });
  const receipt = await clients.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`clearing ledger: transaction ${hash} reverted`);
  }
  return hash;
}

const MAX_TRANSIENT_BACKOFF_MS = 60_000;

/**
 * Computes the retry delay for transient operator failures with capped exponential backoff
 * and `Retry-After` support.
 *
 * @param pollIntervalMs - Base poll interval in milliseconds
 * @param consecutiveFailures - Number of consecutive transient failures
 * @param err - Caught error
 * @returns Delay in milliseconds bounded by `CLEARING_MAX_TIMEOUT_MS`
 */
function transientRetryDelayMs(
  pollIntervalMs: number,
  consecutiveFailures: number,
  err: unknown,
): number {
  const backoffMs = Math.min(
    MAX_TRANSIENT_BACKOFF_MS,
    pollIntervalMs * 2 ** Math.min(consecutiveFailures - 1, 4),
  );
  const retryAfterMs =
    err instanceof ClearingOperatorError && err.retryAfterSeconds !== undefined
      ? err.retryAfterSeconds * 1000
      : 0;
  return Math.min(CLEARING_MAX_TIMEOUT_MS, Math.max(backoffMs, retryAfterMs));
}

/**
 * Resolves and validates a polling interval in milliseconds.
 *
 * @param pollIntervalMs - Optional caller-supplied poll interval
 * @returns Validated poll interval in milliseconds
 */
function resolvePollIntervalMs(pollIntervalMs?: number): number {
  const interval = pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (!Number.isFinite(interval) || interval < 0 || interval > CLEARING_MAX_TIMEOUT_MS) {
    throw new Error("clearing ledger: pollIntervalMs must be a non-negative number");
  }
  return interval;
}

/**
 * Resolves and validates a deposit spendable wait timeout in milliseconds.
 *
 * @param waitTimeoutMs - Optional caller-supplied timeout
 * @returns Validated timeout in milliseconds
 */
function resolveWaitTimeoutMs(waitTimeoutMs?: number): number {
  const timeout = waitTimeoutMs ?? DEFAULT_DEPOSIT_WAIT_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > CLEARING_MAX_TIMEOUT_MS) {
    throw new Error("clearing ledger: waitTimeoutMs must be a positive number");
  }
  return timeout;
}

/**
 * Polls `GET /v1/accounts/{address}` after onchain deposit confirmation until `open.spendable`
 * reaches `targetSpendable`, retrying transient 503 and transport errors up to `waitTimeoutMs`.
 * Any failure after confirmation includes both onchain transaction hashes in the error message.
 *
 * @param params - Operator client, account, target spendable, confirmed tx hashes, and polling bounds
 * @param params.operator - Clearing operator HTTP client
 * @param params.payer - Checksummed EVM account address
 * @param params.targetSpendable - Minimum expected `open.spendable` atomic balance
 * @param params.approveTxHash - Confirmed ERC-20 `approve` transaction hash
 * @param params.depositTxHash - Confirmed settlement `deposit` transaction hash
 * @param params.pollIntervalMs - Base delay between poll attempts in milliseconds
 * @param params.waitTimeoutMs - Maximum time to wait in milliseconds
 * @param params.signal - Optional AbortSignal
 * @returns Observed `open.spendable` balance once it meets or exceeds `targetSpendable`
 */
async function waitForSpendableBalance(params: {
  operator: ClearingOperatorClient;
  payer: `0x${string}`;
  targetSpendable: bigint;
  approveTxHash: `0x${string}`;
  depositTxHash: `0x${string}`;
  pollIntervalMs: number;
  waitTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<bigint> {
  const {
    operator,
    payer,
    targetSpendable,
    approveTxHash,
    depositTxHash,
    pollIntervalMs,
    waitTimeoutMs,
    signal,
  } = params;
  const txContext = `approveTxHash=${approveTxHash}, depositTxHash=${depositTxHash}`;
  const deadline = Date.now() + waitTimeoutMs;
  let transientFailures = 0;

  for (;;) {
    let delayMs = pollIntervalMs;
    try {
      const current = await operator.getAccount(payer, signal);
      transientFailures = 0;
      const spendable = BigInt(current.spendable);
      if (spendable >= targetSpendable) {
        return spendable;
      }
    } catch (err) {
      const retryable =
        !signal?.aborted &&
        err instanceof ClearingOperatorError &&
        (err.code === "transport_error" || err.status === 503);
      if (!retryable) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `clearing ledger: deposit confirmed onchain (${txContext}) but failed while waiting for spendable balance: ${detail}`,
        );
      }
      transientFailures += 1;
      delayMs = transientRetryDelayMs(pollIntervalMs, transientFailures, err);
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(
        `clearing ledger: deposit confirmed onchain (${txContext}) but spendable balance did not reach ${targetSpendable.toString()} within ${waitTimeoutMs}ms`,
      );
    }

    try {
      await sleepWithSignal(Math.min(delayMs, remainingMs), signal);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `clearing ledger: deposit confirmed onchain (${txContext}) but failed while waiting for spendable balance: ${detail}`,
      );
    }
  }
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
  const decimals = resolveClearingDecimals(params.deployment, params.decimals, "clearing ledger");
  const atomicAmount = parseClearingLedgerAmount(params.amount, decimals);
  const waitForSpendable = params.waitForSpendable ?? true;
  const pollIntervalMs = resolvePollIntervalMs(params.pollIntervalMs);
  const waitTimeoutMs = resolveWaitTimeoutMs(params.waitTimeoutMs);
  const clients = resolveClients(params.deployment, params.signer, params);

  let targetSpendable: bigint | undefined;
  if (waitForSpendable) {
    const before = await params.operator.getAccount(payer, params.signal);
    targetSpendable = BigInt(before.spendable) + atomicAmount;
  }

  const approveTxHash = await writeAndConfirm(clients, {
    address: params.deployment.asset,
    abi: ERC20_APPROVE_ABI,
    functionName: "approve",
    args: [params.deployment.settlement, atomicAmount],
  });

  const depositTxHash = await writeAndConfirm(clients, {
    address: params.deployment.settlement,
    abi: SETTLEMENT_DEPOSIT_ABI,
    functionName: "deposit",
    args: [atomicAmount],
  });

  if (targetSpendable === undefined) {
    return {
      amount: atomicAmount,
      approveTxHash,
      depositTxHash,
    };
  }

  const spendable = await waitForSpendableBalance({
    operator: params.operator,
    payer,
    targetSpendable,
    approveTxHash,
    depositTxHash,
    pollIntervalMs,
    waitTimeoutMs,
    signal: params.signal,
  });

  return {
    amount: atomicAmount,
    approveTxHash,
    depositTxHash,
    spendable,
  };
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
  let transientFailures = 0;
  for (;;) {
    let delayMs = pollIntervalMs;
    try {
      const withdrawal = await operator.getWithdrawal(withdrawalId, signal);
      transientFailures = 0;
      if (withdrawal.status === "ready") {
        return withdrawal;
      }
    } catch (err) {
      const retryable =
        err instanceof ClearingOperatorError &&
        (err.code === "transport_error" || err.status === 503);
      if (!retryable) {
        throw err;
      }
      transientFailures += 1;
      delayMs = transientRetryDelayMs(pollIntervalMs, transientFailures, err);
    }
    await sleepWithSignal(delayMs, signal);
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
  let transientFailures = 0;
  for (;;) {
    let delayMs = pollIntervalMs;
    try {
      return await operator.getPayout(epoch, account, signal);
    } catch (err) {
      const isTransientError =
        err instanceof ClearingOperatorError &&
        (err.code === "transport_error" || err.status === 503);
      const isPendingEpoch = err instanceof ClearingOperatorError && err.code === "unknown_epoch";
      if (!isTransientError && !isPendingEpoch) {
        throw err;
      }
      if (isTransientError) {
        transientFailures += 1;
        delayMs = transientRetryDelayMs(pollIntervalMs, transientFailures, err);
      } else {
        transientFailures = 0;
      }
    }
    await sleepWithSignal(delayMs, signal);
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
        resolveClearingDecimals(params.deployment, params.decimals, "clearing ledger"),
      );

  const clients = resolveClients(params.deployment, params.signer, params);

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
  const signature = normalizeSignerSignature(
    rawSig,
    "clearing ledger: signer returned an invalid signature",
  );

  const baseWithdrawal = {
    deployment: open.deploymentId,
    epoch: open.epoch,
    tag: tag.toString(),
  };
  const requestBody: ClearingWithdrawalRequest = {
    account: payer,
    withdrawal: withdrawAll
      ? { action: "all", ...baseWithdrawal }
      : { action: "amount", amount: amount.toString(), ...baseWithdrawal },
    signature,
  };

  const requested = await params.operator.requestWithdrawal(requestBody, params.signal);
  const ready =
    requested.status === "ready"
      ? requested
      : await waitForWithdrawalReady(params.operator, requested.id, pollIntervalMs, params.signal);

  const released = ready.released === null ? 0n : BigInt(ready.released);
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

  const claimTxHash = await writeAndConfirm(clients, {
    address: params.deployment.settlement,
    abi: SETTLEMENT_WITHDRAW_PAYOUT_ABI,
    functionName: "withdrawPayout",
    args: [BigInt(payout.epoch), payout.proof],
  });

  return {
    id: ready.id,
    epoch: payout.epoch,
    released,
    claimTxHash,
  };
}
