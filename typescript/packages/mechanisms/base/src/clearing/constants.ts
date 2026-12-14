import type { Network } from "@x402/core/types";
import type { ResolvedClearingDeployment } from "./types";

/** Scheme identifier for offchain clearing payments. */
export const CLEARING_SCHEME = "clearing";

const BASE_SEPOLIA_DEPLOYMENT: ResolvedClearingDeployment = {
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  operator: "0x6473E0E83Eb43fA19c144f09d08D5165F64F30F2",
  feeAccount: "0xdAe9B270DE0B9101De8f4d59Dd06F95f954B5d2D",
  operatorUrl: "https://sepolia.micropayments.base.org",
  epochSeconds: 60,
  settlement: "0x8De03F800104B52a9105475d1213E2e614f8C561",
  salt: "0x5f9c788a171080bf102b13f5570772a9dc22a6cb941d1f92314b39824eb0dcca",
};

/** Canonical Base clearing deployments keyed by CAIP-2 network identifier. */
export const CLEARING_CANONICAL_DEPLOYMENTS: Readonly<
  Partial<Record<Network, ResolvedClearingDeployment>>
> = {
  [BASE_SEPOLIA_DEPLOYMENT.network]: BASE_SEPOLIA_DEPLOYMENT,
};

/** Canonical Base clearing operator base URLs keyed by CAIP-2 network identifier. */
export const CLEARING_CANONICAL_OPERATOR_URLS: Readonly<Partial<Record<Network, string>>> = {
  [BASE_SEPOLIA_DEPLOYMENT.network]: BASE_SEPOLIA_DEPLOYMENT.operatorUrl,
};

/** EIP-712 domain name bound into every clearing state signature. */
export const CLEARING_DOMAIN_NAME = "Base Micropayments";

/** EIP-712 domain version bound into every clearing state signature. */
export const CLEARING_DOMAIN_VERSION = "1";

/** Primary EIP-712 type signed by payers. */
export const CLEARING_STATE_PRIMARY_TYPE = "State";

/** EIP-712 type definitions for a clearing state. */
export const CLEARING_STATE_TYPES = {
  State: [
    { name: "epoch", type: "uint64" },
    { name: "account", type: "address" },
    { name: "payments", type: "bytes32" },
    { name: "previous", type: "bytes32" },
  ],
} as const;

/** Primary EIP-712 type signed by accounts requesting a clearing withdrawal. */
export const CLEARING_WITHDRAWAL_PRIMARY_TYPE = "Withdrawal";

/** EIP-712 type definitions for a clearing withdrawal. */
export const CLEARING_WITHDRAWAL_TYPES = {
  Withdrawal: [
    { name: "epoch", type: "uint64" },
    { name: "account", type: "address" },
    { name: "amount", type: "uint64" },
    { name: "tag", type: "uint64" },
  ],
} as const;

/** Exact EIP-712 domain type fields expected from operator prepare responses. */
export const CLEARING_DOMAIN_TYPE_FIELDS = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
  { name: "salt", type: "bytes32" },
] as const;

/** Namespace suffix for operator state acknowledgements. */
export const CLEARING_ACK_SUFFIX = "_COMMONWARE_CLEARING_BAJILLION_ACKNOWLEDGEMENT";

/** Maximum unsigned 64-bit integer value. */
export const CLEARING_MAX_U64 = (1n << 64n) - 1n;

/** Maximum unsigned 32-bit integer value. */
export const CLEARING_MAX_U32 = 0xffffffff;

/** Maximum timeout in milliseconds accepted by Node's 32-bit timer (`2^31 - 1`). */
export const CLEARING_MAX_TIMEOUT_MS = 2_147_483_647;

/** Maximum Merkle opening siblings accepted per receipt. */
export const CLEARING_MAX_SIBLINGS = 32;

/** Root of an empty clearing payment map. */
export const CLEARING_EMPTY_ROOT: `0x${string}` =
  "0xd4f280154cb1f1ecee668774e73759cdff911f869b36bb77a89b2e1d91166e63";

/** Zero EVM address. */
export const CLEARING_ZERO_ADDRESS: `0x${string}` = "0x0000000000000000000000000000000000000000";

/** Zero 32-byte hash. */
export const CLEARING_ZERO_BYTES32: `0x${string}` =
  "0x0000000000000000000000000000000000000000000000000000000000000000";

/** Operator HTTP route for preparing dual-epoch payment states. */
export const CLEARING_PREPARE_PATH = "/v1/payments:prepare";

/** Operator HTTP route for reading the current open epoch and fee rule. */
export const CLEARING_CURRENT_EPOCH_PATH = "/v1/epochs/current";

/** Operator HTTP route for reading deployment parameters. */
export const CLEARING_DEPLOYMENT_PATH = "/v1/deployment";

/** Operator HTTP route prefix for reading account state (`GET /v1/accounts/{address}`). */
export const CLEARING_ACCOUNTS_PATH = "/v1/accounts";

/** Operator HTTP route for creating and polling withdrawals (`POST/GET /v1/withdrawals`). */
export const CLEARING_WITHDRAWALS_PATH = "/v1/withdrawals";

/** Operator HTTP route prefix for reading epoch payouts (`GET /v1/epochs/{epoch}/payouts/{account}`). */
export const CLEARING_EPOCHS_PATH = "/v1/epochs";

/** Protocol fee rule limits for version-1 clearing fees. */
export const CLEARING_FEE_RULE_VERSION = 1;
export const CLEARING_MICRO_PER_UNIT = 1_000_000n;
export const CLEARING_MAX_FLAT_MICRO = 1_000_000_000n;
export const CLEARING_MAX_RATE_PPM = 200_000;
export const CLEARING_MAX_MIN_MICRO = 1_000_000_000n;
export const CLEARING_MAX_MAX_MICRO = 10_000_000_000n;

/** Maximum recipients per payer in one epoch (63 sellers plus fee account). */
export const CLEARING_MAX_EPOCH_RECIPIENTS = 64;

/** Optional access key header sent to operators that require one. */
export const CLEARING_KEY_HEADER = "Micropayments-Key";

/** Operator response header identifying structured protocol refusals. */
export const CLEARING_REFUSAL_HEADER = "X-Micropayments-Refusal";

/** Default maximum time in milliseconds before an unanswered payment becomes unresolved. */
export const CLEARING_DEFAULT_IN_FLIGHT_LIMIT_MS = 60_000;

/** Hard cap on simultaneously open unresolved authorizations per deployment before signing pauses. */
export const CLEARING_MAX_UNRESOLVED = 16;

/** Maximum operator HTTP response body size in bytes (16 MiB). */
export const CLEARING_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Maximum binary `entryReceipt` size in bytes (104 state + 130 sigs + 49 entry/opening + 32*32 siblings). */
export const CLEARING_MAX_ENTRY_RECEIPT_BYTES = 1307;

/** Default HTTP timeout in milliseconds for operator prepare and deployment requests. */
export const CLEARING_DEFAULT_OPERATOR_TIMEOUT_MS = 15_000;
