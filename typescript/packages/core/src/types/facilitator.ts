import { PaymentPayloadV2, PaymentRequirementsV2 } from "./payments";
import { Network } from "./";

/** Facilitator HTTP operations that can be timed out or authenticated. */
export type FacilitatorOperation = "verify" | "settle" | "supported";

/** Facilitator endpoint paths that accept per-path auth headers. */
export type FacilitatorAuthPath = FacilitatorOperation | "bazaar";

export type VerifyRequest = {
  x402Version: 2;
  paymentPayload: PaymentPayloadV2;
  paymentRequirements: PaymentRequirementsV2;
};

interface VerifyResponseBase {
  payer?: string;
  extensions?: Record<string, unknown>;
  extensionResponses?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/** Successful verification response; error fields are forbidden at compile time. */
export type VerifySuccessResponse = VerifyResponseBase & {
  isValid: true;
  invalidReason?: never;
  invalidMessage?: never;
};

/** Rejected verification response. */
export type VerifyFailureResponse = VerifyResponseBase & {
  isValid: false;
  invalidReason?: string;
  invalidMessage?: string;
};

export type VerifyResponse = VerifySuccessResponse | VerifyFailureResponse;

export type SettleRequest = {
  x402Version: 2;
  paymentPayload: PaymentPayloadV2;
  paymentRequirements: PaymentRequirementsV2;
};

interface SettleResponseBase {
  payer?: string;
  transaction: string;
  network: Network;
  /** Actual amount settled in atomic token units. Present for schemes like `upto` where settlement amount may differ from the authorized maximum. */
  amount?: string;
  extensions?: Record<string, unknown>;
  extensionResponses?: Record<string, unknown>;
  extra?: Record<string, unknown>;
}

/** Successful settlement response; error fields are forbidden at compile time. */
export type SettleSuccessResponse = SettleResponseBase & {
  success: true;
  errorReason?: never;
  errorMessage?: never;
};

/** Failed settlement response. */
export type SettleFailureResponse = SettleResponseBase & {
  success: false;
  errorReason?: string;
  errorMessage?: string;
};

export type SettleResponse = SettleSuccessResponse | SettleFailureResponse;

export type SupportedKind = {
  x402Version: number;
  scheme: string;
  network: Network;
  extra?: Record<string, unknown>;
};

export type SupportedResponse = {
  kinds: SupportedKind[];
  extensions: string[];
  signers: Record<string, string[]>; // CAIP family pattern → Signer addresses
};

/**
 * Error thrown when payment verification fails.
 */
export class VerifyError extends Error {
  readonly invalidReason?: string;
  readonly invalidMessage?: string;
  readonly payer?: string;
  readonly statusCode: number;

  /**
   * Creates a VerifyError from a failed verification response.
   *
   * @param statusCode - HTTP status code from the facilitator
   * @param response - The failed verify response containing failure details
   */
  constructor(statusCode: number, response: VerifyFailureResponse) {
    const reason = response.invalidReason || "unknown reason";
    const message = response.invalidMessage;
    super(message ? `${reason}: ${message}` : reason);
    this.name = "VerifyError";
    this.statusCode = statusCode;
    this.invalidReason = response.invalidReason;
    this.invalidMessage = response.invalidMessage;
    this.payer = response.payer;
  }
}

/**
 * Error thrown when payment settlement fails.
 */
export class SettleError extends Error {
  readonly errorReason?: string;
  readonly errorMessage?: string;
  readonly payer?: string;
  readonly transaction: string;
  readonly network: Network;
  readonly statusCode: number;

  /**
   * Creates a SettleError from a failed settlement response.
   *
   * @param statusCode - HTTP status code from the facilitator
   * @param response - The failed settle response containing error details
   */
  constructor(statusCode: number, response: SettleFailureResponse) {
    const reason = response.errorReason || "unknown reason";
    const message = response.errorMessage;
    super(message ? `${reason}: ${message}` : reason);
    this.name = "SettleError";
    this.statusCode = statusCode;
    this.errorReason = response.errorReason;
    this.errorMessage = response.errorMessage;
    this.payer = response.payer;
    this.transaction = response.transaction;
    this.network = response.network;
  }
}

/**
 * Error thrown when a facilitator returns malformed success payload data.
 */
export class FacilitatorResponseError extends Error {
  /**
   * Creates a FacilitatorResponseError for malformed facilitator responses.
   *
   * @param message - The boundary error message
   */
  constructor(message: string) {
    super(message);
    this.name = "FacilitatorResponseError";
  }
}

/**
 * Error thrown when a facilitator HTTP request exceeds the client's configured timeout.
 *
 * Extends FacilitatorResponseError so HTTP middlewares surface it as a facilitator
 * boundary failure (502) rather than an unhandled runtime error.
 *
 * Note: for settle(), a client-side timeout is an indeterminate outcome — the
 * facilitator may have received and completed the settlement after the client
 * stopped waiting. Callers must not treat this error as proof that settlement
 * did not occur.
 */
export class FacilitatorTimeoutError extends FacilitatorResponseError {
  /** The facilitator operation that timed out ("verify", "settle", "supported", or "bazaar") */
  readonly operation: FacilitatorAuthPath;
  /** The timeout that elapsed, in milliseconds */
  readonly timeoutMs: number;

  /**
   * Creates a FacilitatorTimeoutError.
   *
   * @param operation - The facilitator operation that timed out
   * @param timeoutMs - The configured timeout in milliseconds
   */
  constructor(operation: FacilitatorAuthPath, timeoutMs: number) {
    super(`Facilitator ${operation} request timed out after ${timeoutMs}ms`);
    this.name = "FacilitatorTimeoutError";
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Error thrown when a registered scheme's configuration is incompatible with
 * the capabilities the facilitator advertised for that scheme and network.
 */
export class FacilitatorCapabilityError extends Error {
  /** Human-readable problem lines, one per scheme/network mismatch. */
  readonly problems: string[];

  /**
   * Creates a FacilitatorCapabilityError listing every capability problem.
   *
   * @param problems - Scheme/network problem lines to include in the message
   */
  constructor(problems: string[]) {
    super(`x402 facilitator capability errors:\n${problems.map(e => `  - ${e}`).join("\n")}`);
    this.name = "FacilitatorCapabilityError";
    this.problems = problems;
  }
}

/**
 * Walks an error cause chain to find the first facilitator response error.
 *
 * @param error - The thrown value to inspect
 * @returns The nested facilitator response error, if present
 */
export function getFacilitatorResponseError(error: unknown): FacilitatorResponseError | null {
  let current = error;

  while (current instanceof Error) {
    if (current instanceof FacilitatorResponseError) {
      return current;
    }
    current = current.cause;
  }

  return null;
}
