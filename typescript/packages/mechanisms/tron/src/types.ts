/** TIP-712 input passed to caller-owned wallets. */
export interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}
export type TransferMethod = "tip3009" | "permit2";
export interface Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}
export interface PermitAuthorization {
  from: string;
  permitted: { token: string; amount: string };
  spender: string;
  nonce: string;
  deadline: string;
  witness: { to: string; validAfter: string };
}
export type ExactTronPayload =
  | { signature: `0x${string}`; authorization: Authorization }
  | { signature: `0x${string}`; permit2Authorization: PermitAuthorization };
export interface ContractCall {
  address: string;
  abi: readonly Record<string, unknown>[];
  functionName: string;
  args: readonly unknown[];
}
/** Signed transaction must be retained before any submission attempt. */
export interface PreparedTransaction {
  txID: string;
  signedTransaction: Record<string, unknown>;
}
export type ConfirmationPolicy = "included" | "solidified";
/** Raw gettransactioninfobyid evidence. Missing fields remain unresolved, never success. */
export interface TransactionInfo {
  id?: string;
  blockNumber?: number;
  receipt?: { result?: string };
  log?: { address: string; topics: string[]; data: string }[];
}
export interface ClientTronSigner {
  address: string;
  readonly network: string;
  signTypedData(data: TypedData): Promise<`0x${string}`>;
}
/** Transport contract: all calls use this signer's configured network. */
export interface FacilitatorTronSigner {
  readonly network: string;
  getAddresses(): readonly string[];
  getChainTime(): Promise<{ timestamp: number; observedAt: number }>;
  /** Check the actual submitting account's activation and resource/funding readiness. */
  isReady(): Promise<boolean>;
  verifyTypedData(
    data: TypedData & { address: string; signature: `0x${string}` },
  ): Promise<boolean>;
  readContract(call: ContractCall): Promise<unknown>;
  /** No submission is permitted while preparing. */
  prepareContract(call: ContractCall): Promise<PreparedTransaction>;
  broadcast(transaction: PreparedTransaction): Promise<void>;
  /** Must read SolidityNode when policy is solidified; never silently fall back. */
  getReceipt(txID: string, policy: ConfirmationPolicy): Promise<TransactionInfo>;
  simulateContract?(call: ContractCall): Promise<"success" | "reverted" | "unavailable">;
}
export interface TimePolicy {
  /** Maximum clock uncertainty relative to a fresh block, seconds (default 5). */
  clockSkewSeconds?: number;
  /** Inclusion margin in seconds, at least 6 (default 6). */
  inclusionMarginSeconds?: number;
  /** Maximum age of observed chain time in seconds (default 30). */
  maxChainTimeAgeSeconds?: number;
}
