/**
 * @module @x402/base - x402 Payment Protocol Base Implementation
 *
 * Implements Base-specific payment schemes such as `clearing`.
 */

// Clearing scheme
export {
  ClearingEvmScheme,
  PaymentInFlightError,
  ClearingOperatorError,
  fetchClearingDeployment,
  buildWithdrawalTypedData,
  depositClearing,
  getClearingAccount,
  parseClearingLedgerAmount,
  withdrawClearing,
  type ClearingClientOptions,
  type ClearingClientStats,
  type ClearingDepositOptions,
  type ClearingDepositResult,
  type ClearingLedgerOptions,
  type ClearingPublicClient,
  type ClearingWalletClient,
  type ClearingWithdrawOptions,
  type ClearingWithdrawResult,
  type DepositClearingParams,
  type FetchClearingDeploymentOptions,
  type WithdrawClearingParams,
} from "./clearing/client";
export {
  ClearingEvmScheme as ClearingEvmServerScheme,
  type ClearingServerDeployment,
  type ClearingServerOptions,
} from "./clearing/server";
export {
  CLEARING_CANONICAL_DEPLOYMENTS,
  CLEARING_CANONICAL_OPERATOR_URLS,
  CLEARING_SCHEME,
} from "./clearing/constants";
export type {
  ClearingAccountView,
  ClearingDeployment,
  ClearingPayload,
  ClearingPayout,
  ClearingWithdrawal,
  ClearingWithdrawalStatus,
  ResolvedClearingDeployment,
} from "./clearing/types";
