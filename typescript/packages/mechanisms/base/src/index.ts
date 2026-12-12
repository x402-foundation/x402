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
  type ClearingClientConfig,
  type ClearingClientStats,
  type FetchClearingDeploymentOptions,
} from "./clearing/client";
export {
  ClearingEvmScheme as ClearingEvmServerScheme,
  type ClearingServerDeployment,
} from "./clearing/server";
export { CLEARING_CANONICAL_OPERATOR_URLS, CLEARING_SCHEME } from "./clearing/constants";
export type {
  ClearingDeployment,
  ClearingPayload,
  ResolvedClearingDeployment,
} from "./clearing/types";
