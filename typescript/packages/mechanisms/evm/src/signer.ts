import type { Log } from "viem";

/**
 * ClientEvmSigner - Used by x402 clients to sign payment authorizations.
 *
 * Typically a viem LocalAccount:
 * ```typescript
 * const account = privateKeyToAccount('0x...');
 * ```
 *
 * Or composed via `toClientEvmSigner(account, publicClient)`.
 */
export type ClientEvmSigner = {
  readonly address: `0x${string}`;
  signTypedData(message: {
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
  /**
   * Optional on-chain reads.
   * Required only for extension enrichment (EIP-2612 / ERC-20 approval).
   */
  readContract?(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
  }): Promise<unknown>;
  /**
   * Optional: Signs a raw EIP-1559 transaction without broadcasting.
   * Required for ERC-20 approval gas sponsoring when the token lacks EIP-2612.
   */
  signTransaction?(args: {
    to: `0x${string}`;
    data: `0x${string}`;
    nonce: number;
    gas: bigint;
    maxFeePerGas: bigint;
    maxPriorityFeePerGas: bigint;
    chainId: number;
  }): Promise<`0x${string}`>;
  /**
   * Optional: Gets the current transaction count (nonce) for an address.
   * Required for ERC-20 approval gas sponsoring.
   */
  getTransactionCount?(args: { address: `0x${string}` }): Promise<number>;
  /**
   * Optional: Estimates current gas fees per gas.
   * Required for ERC-20 approval gas sponsoring.
   */
  estimateFeesPerGas?(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  /**
   * Optional probe for whether `readContract` and `getTransactionCount` can reach
   * a chain. When this returns false, those methods are treated as absent and a
   * configured `rpcUrl` is used instead. Signers that omit the probe are trusted.
   */
  hasRpcClient?(): boolean;
};

/**
 * FacilitatorEvmSigner - Used by x402 facilitators to verify and settle payments
 * This is typically a viem PublicClient + WalletClient combination that can
 * read contract state, verify signatures, write transactions, and wait for receipts
 *
 * Supports multiple addresses for load balancing, key rotation, and high availability
 */
export type FacilitatorEvmSigner = {
  /**
   * Get all addresses this facilitator can use for signing
   * Enables dynamic address selection for load balancing and key rotation
   */
  getAddresses(): readonly `0x${string}`[];

  readContract(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    account?: `0x${string}`;
  }): Promise<unknown>;
  verifyTypedData(args: {
    address: `0x${string}`;
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
    signature: `0x${string}`;
  }): Promise<boolean>;
  writeContract(args: {
    address: `0x${string}`;
    abi: readonly unknown[];
    functionName: string;
    args: readonly unknown[];
    gas?: bigint;
    dataSuffix?: `0x${string}`;
  }): Promise<`0x${string}`>;
  /**
   * `eth_estimateGas` for `to` / `data` from `account`, with no gas price and no fee cap.
   * A fee cap makes the node limit the gas it will try to balance / maxFeePerGas.
   * viem's `estimateGas` fills that cap unless called with `prepare: false`.
   *
   * Together with `getBalance` and `estimateFeesPerGas`, this lets exact EIP-3009 settlement
   * report a relayer gas shortfall. That check runs only when `getAddresses()` returns exactly
   * one address: with several, the address that sent the failed broadcast is unknown.
   */
  estimateCallGas?(args: {
    to: `0x${string}`;
    data: `0x${string}`;
    account: `0x${string}`;
  }): Promise<bigint>;
  /** Native balance of `address`, in wei. */
  getBalance?(args: { address: `0x${string}` }): Promise<bigint>;
  /**
   * Fee the signer attaches to the next settlement transaction.
   * A gas shortfall is priced at `maxFeePerGas`.
   */
  estimateFeesPerGas?(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  sendTransaction(args: { to: `0x${string}`; data: `0x${string}` }): Promise<`0x${string}`>;
  waitForTransactionReceipt(args: {
    hash: `0x${string}`;
    /** Milliseconds to wait before giving up; set by {@link toFacilitatorEvmSigner}. */
    timeout?: number;
  }): Promise<{
    status: string;
    logs?: readonly Log[];
  }>;
  getCode(args: { address: `0x${string}` }): Promise<`0x${string}` | undefined>;
  simulateCalls?(args: {
    account: `0x${string}`;
    calls: readonly {
      to: `0x${string}`;
      data?: `0x${string}`;
      abi?: readonly unknown[];
      functionName?: string;
      args?: readonly unknown[];
      gas?: bigint;
    }[];
  }): Promise<{
    results: readonly {
      status: "success" | "failure";
      result?: unknown;
      logs?: readonly Log[];
      data?: `0x${string}`;
      gasUsed?: bigint;
    }[];
  }>;
};

/**
 * Composes a ClientEvmSigner from a local account and a public client.
 *
 * Use this when your signer (e.g., `privateKeyToAccount`) doesn't have
 * `readContract`. The `publicClient` provides the on-chain read capability.
 *
 * Alternatively, use a local account with an explicit public client:
 * ```typescript
 * const account = privateKeyToAccount('0x...');
 * const publicClient = createPublicClient({ chain: baseSepolia, transport: http() });
 * const signer = toClientEvmSigner(account, publicClient);
 * ```
 *
 * @param signer - A signer with `address` and `signTypedData` (and optionally `readContract`)
 * @param publicClient - A client with optional read/nonce/fee helpers
 * @param publicClient.readContract - The readContract method from the public client
 * @param publicClient.getTransactionCount - Optional getTransactionCount for ERC-20 approval
 * @param publicClient.estimateFeesPerGas - Optional estimateFeesPerGas for ERC-20 approval
 * @returns A ClientEvmSigner with any available optional capabilities
 *
 * @example
 * ```typescript
 * const account = privateKeyToAccount("0x...");
 * const publicClient = createPublicClient({ chain: baseSepolia, transport: http() });
 * const signer = toClientEvmSigner(account, publicClient);
 * ```
 */
export function toClientEvmSigner(
  signer: Omit<ClientEvmSigner, "readContract"> & {
    readContract?: ClientEvmSigner["readContract"];
  },
  publicClient?: {
    readContract(args: {
      address: `0x${string}`;
      abi: readonly unknown[];
      functionName: string;
      args?: readonly unknown[];
    }): Promise<unknown>;
    getTransactionCount?(args: { address: `0x${string}` }): Promise<number>;
    estimateFeesPerGas?(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>;
  },
): ClientEvmSigner {
  const readContract = signer.readContract ?? publicClient?.readContract.bind(publicClient);

  const result: ClientEvmSigner = {
    address: signer.address,
    signTypedData: msg => signer.signTypedData(msg),
  };

  if (readContract) {
    result.readContract = readContract;
  }

  // Forward optional capabilities from signer or publicClient
  const signTransaction = signer.signTransaction;
  if (signTransaction) {
    result.signTransaction = args => signTransaction(args);
  }

  const getTransactionCount =
    signer.getTransactionCount ?? publicClient?.getTransactionCount?.bind(publicClient);
  if (getTransactionCount) {
    result.getTransactionCount = args => getTransactionCount(args);
  }

  const estimateFeesPerGas =
    signer.estimateFeesPerGas ?? publicClient?.estimateFeesPerGas?.bind(publicClient);
  if (estimateFeesPerGas) {
    result.estimateFeesPerGas = () => estimateFeesPerGas();
  }

  return result;
}

type FacilitatorEvmReceiptArgs = Parameters<FacilitatorEvmSigner["waitForTransactionReceipt"]>[0];
type FacilitatorEvmReceipt = Awaited<ReturnType<FacilitatorEvmSigner["waitForTransactionReceipt"]>>;

/** viem's own `waitForTransactionReceipt` default, so wrapping is behavior-preserving. */
const DEFAULT_CONFIRMATION_TIMEOUT_MS = 180_000;

/**
 * Converts a viem client with single address to a FacilitatorEvmSigner
 * Wraps the single address in a getAddresses() function for compatibility
 *
 * Every receipt wait the returned signer performs is bounded by `confirmationTimeoutMs`.
 * Facilitators behind a platform request deadline (serverless functions, gateway timeouts)
 * should set it below that deadline, so settlement reports `settlement_pending` with the
 * broadcast hash instead of the process being killed mid-wait.
 *
 * The client's receipt type is preserved, so a viem client (whose receipts always carry `logs`)
 * yields a signer that satisfies `BatchSettlementFacilitatorEvmSigner`.
 *
 * @param client - The client to convert (must have 'address' property)
 * @param options - Optional signer behavior
 * @param options.confirmationTimeoutMs - Receipt-wait bound in milliseconds. Defaults to 180_000.
 * @returns FacilitatorEvmSigner with getAddresses() support
 */
export function toFacilitatorEvmSigner<TReceipt extends FacilitatorEvmReceipt>(
  client: Omit<FacilitatorEvmSigner, "getAddresses" | "waitForTransactionReceipt"> & {
    address: `0x${string}`;
    waitForTransactionReceipt(args: FacilitatorEvmReceiptArgs): Promise<TReceipt>;
  },
  {
    confirmationTimeoutMs = DEFAULT_CONFIRMATION_TIMEOUT_MS,
  }: { confirmationTimeoutMs?: number } = {},
): Omit<FacilitatorEvmSigner, "waitForTransactionReceipt"> & {
  waitForTransactionReceipt(args: FacilitatorEvmReceiptArgs): Promise<TReceipt>;
} {
  return {
    ...client,
    getAddresses: () => [client.address],
    waitForTransactionReceipt: args =>
      client.waitForTransactionReceipt({ ...args, timeout: confirmationTimeoutMs }),
  };
}
