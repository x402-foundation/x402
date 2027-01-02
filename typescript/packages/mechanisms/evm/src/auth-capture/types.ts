/**
 * auth-capture wire-format types.
 *
 * Spec-level field names (captureAuthorizer, captureDeadline, refundDeadline,
 * feeRecipient) live here at the extra/wire layer. The onchain PaymentInfo
 * struct keeps the canonical Solidity field names (operator, authorizationExpiry,
 * refundExpiry, feeReceiver) so the EIP-712 typehash stays byte-identical with
 * the AuthCaptureEscrow contract.
 *
 * Salt is NOT in extra. It is generated client-side per signing call and rides
 * on the payload alongside the signature. When salt binding is on, `saltNonce`
 * is added beside `salt`.
 */

import type { PendingSettlementStore } from "@x402/core/facilitator";
import { isAddress, isHex, maxUint120, size, type TypedData } from "viem";
import { isUint256DecimalString, type AssetTransferMethod } from "../types";
import type {
  AuthCaptureDelegatedAuthStorage,
  DelegatedSettleContext,
  OnDelegatedAuthStorageError,
} from "./facilitator/delegatedAuth";

export type AuthCapturePaymentFlow = "escrow" | "authorization";
export type AuthCaptureCaptureMode = "sync" | "deferred";
export type AuthCaptureOperatorType = "delegated" | "custom" | "policy";

export interface AuthorizerSigner {
  address: `0x${string}`;
  signTypedData(params: {
    domain: Record<string, unknown>;
    types: TypedData;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
}

/**
 * Who produces `authorizerSignature` for a published `receiverAuthorizer`:
 * - `self`: the scheme's `receiverAuthorizerSigner`, which signs locally.
 * - `delegated`: a non-zero authorizer the server holds no key for; payloads go out unsigned
 *   and the facilitator signs after authenticating the request out of band.
 * - `collect-only`: the zero address; the facilitator relays no lifecycle.
 */
export type AuthorizerMode = "self" | "delegated" | "collect-only";

type AuthCaptureLifecycleExtra =
  | {
      paymentFlow?: "escrow";
      captureMode?: AuthCaptureCaptureMode;
      receiverAuthorizer?: `0x${string}`;
    }
  | { paymentFlow: "authorization"; captureMode?: never; receiverAuthorizer?: `0x${string}` };

type AuthCaptureDeadlineExtra =
  | {
      captureDeadline: number;
      refundDeadline: number;
      captureDeadlineSeconds?: never;
      refundDeadlineSeconds?: never;
    }
  | {
      captureDeadlineSeconds: number;
      refundDeadlineSeconds: number;
      captureDeadline?: never;
      refundDeadline?: never;
    };

type AuthCaptureMerchantFeesExtra = {
  feeRecipient: `0x${string}`;
  minFeeBps: number;
  maxFeeBps: number;
  name: string;
  version: string;
  policy?: `0x${string}`;
  assetTransferMethod?: AssetTransferMethod;
};

type AuthCaptureDelegatedRouteExtra = AuthCaptureMerchantFeesExtra & {
  operatorType?: "delegated";
  /** Omitted for delegated routes when the facilitator advertises it on `/supported` extra. */
  captureAuthorizer?: `0x${string}`;
};

type AuthCaptureCustomRouteExtra = AuthCaptureMerchantFeesExtra & {
  operatorType: "custom";
  captureAuthorizer: `0x${string}`;
  /** Collect-only: the facilitator relays no lifecycle, so sync has nothing to finalize with. */
  captureMode?: "deferred";
};

/**
 * Merchant-authored route extra. Correlated optionals are unions so forbidden
 * combinations (captureMode on an authorization route, sync capture on a custom
 * operator, mixed absolute/relative deadlines) are unrepresentable when the
 * literal is checked with `satisfies AuthCaptureRouteExtra`. Escrow sync derives
 * `receiverAuthorizer` from the scheme signer when the route omits it.
 */
export type AuthCaptureRouteExtra = (AuthCaptureDelegatedRouteExtra | AuthCaptureCustomRouteExtra) &
  AuthCaptureLifecycleExtra &
  AuthCaptureDeadlineExtra;

/**
 * Wire extra after `enhancePaymentRequirements`. Deadlines are always absolute.
 * `paymentFlow` / `captureMode` / `receiverAuthorizer` are independent optionals
 * here because the facilitator validates untrusted `Record<string, unknown>`.
 */
export interface AuthCaptureExtra {
  captureAuthorizer: `0x${string}`;
  captureDeadline: number;
  refundDeadline: number;
  feeRecipient: `0x${string}`;
  minFeeBps: number;
  maxFeeBps: number;
  name: string;
  version: string;
  authCaptureEscrow?: `0x${string}`;
  paymentFlow?: AuthCapturePaymentFlow;
  captureMode?: AuthCaptureCaptureMode;
  receiverAuthorizer?: `0x${string}`;
  policy?: `0x${string}`;
  operatorType?: AuthCaptureOperatorType;
  assetTransferMethod?: AssetTransferMethod;
}

export type AuthCaptureFeeTerms = {
  feeRecipient: `0x${string}`;
  minFeeBps: number;
  maxFeeBps: number;
};

export type OperatorAllowlistEntry = {
  address: "*" | `0x${string}`;
  operatorType: "custom";
};

export type AuthCaptureFacilitatorConfig = {
  feeTerms?: AuthCaptureFeeTerms;
  operators?: OperatorAllowlistEntry[];
  /**
   * Operator addresses `/supported` advertises one at a time as `extra.captureAuthorizer`.
   * Each MUST be an address of one of the facilitator signers, and stay usable (and funded
   * when {@link refundFunding} is on) until its payments pass `refundDeadline`. Omitted or
   * empty advertises every signer address. Settlement still accepts any signer address, so
   * narrowing the pool retires an address from new payments without stranding old ones.
   */
  captureAuthorizers?: `0x${string}`[];
  /**
   * Picks the pool member for one `/supported` response. An omitted selector, or a result
   * outside `candidates`, falls back to a random pick.
   */
  selectCaptureAuthorizer?: (
    network: string,
    candidates: readonly `0x${string}`[],
  ) => `0x${string}` | undefined;
  /**
   * Enables facilitator-delegated receiver authorization. Advertised as `/supported`
   * `extra.receiverAuthorizer`; the facilitator signs `charge` and lifecycle digests with it
   * when the server omits `authorizerSignature`. Requires {@link resolveCallerIdentity}.
   */
  authorizerSigner?: AuthorizerSigner;
  /**
   * Authenticates the caller of a delegated settle out of band and returns a stable identity.
   * Returning `undefined` or an empty string (or throwing) rejects the settle. The identity
   * must be the same across the `authorize` and the later lifecycle settles of one payment.
   * Required when {@link authorizerSigner} is set, and only valid with it.
   */
  resolveCallerIdentity?: (
    ctx: DelegatedSettleContext,
  ) => Promise<string | undefined> | string | undefined;
  /**
   * Caller bindings for delegated payments. Required with {@link authorizerSigner},
   * {@link resolveCallerIdentity}, and {@link onStorageError}; omitted means delegation is off.
   */
  delegatedAuthStorage?: AuthCaptureDelegatedAuthStorage;
  /**
   * Called when reverting or deleting a binding fails. Required with delegation; must not
   * replace the settle result.
   */
  onStorageError?: OnDelegatedAuthStorageError;
  /**
   * Max gas for a custom-operator collect relay (`authorize` or `charge`).
   * Used as the verify reject threshold and as a hard broadcast ceiling.
   *
   * @default DEFAULT_CUSTOM_OPERATOR_AUTHORIZE_GAS_LIMIT (1_000_000)
   */
  customOperatorAuthorizeGasLimit?: bigint;
  /**
   * Allowlist of ERC-6492 preparation targets (hex strings, case-insensitive) the
   * facilitator accepts for an undeployed payer wallet.
   *
   * A counterfactual payer has no `isValidSignature` to call, so its signature can only
   * be validated by the onchain simulation, where the canonical token collector deploys
   * the wallet before checking the inner signature. The collector makes that preparation
   * call through Multicall3, so the facilitator is never its sender; the allowlist exists
   * to bound the gas an unknown preparation target can burn. An empty or omitted list
   * rejects every counterfactual payment.
   *
   * @default []
   */
  eip6492AllowedFactories?: string[];
  /**
   * When true, the facilitator relays `type: "refund"` for `"delegated"`
   * operators. Requires an out-of-band funding agreement: refunds pull tokens
   * from `PaymentInfo.operator`. With a rotated submitter set, every address
   * in the rotation must be funded and approved — `OperatorRefundCollector`
   * pulls with `safeTransferFrom(token, PaymentInfo.operator, ...)`.
   *
   * Each submitter also gets its own CREATE2 `TokenStore` on first authorize,
   * so N keys mean N deployment costs and escrow-held balances split N ways.
   */
  refundFunding?: boolean;
  /**
   * Lets a retried settle for the same payload reconcile against an
   * already-broadcast transaction instead of re-verifying and
   * re-broadcasting (see {@link PendingSettlementStore}). Defaults to a
   * fresh in-memory store shared across all settle calls on this scheme
   * instance.
   */
  pendingSettlementStore?: PendingSettlementStore;
};

export type CaptureOptions = {
  /** Defaults to the route's `feeRecipient`. */
  feeReceiver?: `0x${string}`;
  /** Fee in basis points, converted to `feeAmount` on v1.1. Defaults to the route's `minFeeBps`. */
  feeBps?: number;
  /** Absolute fee in atomic units (v1.1 only). Takes precedence over `feeBps`. */
  feeAmount?: string;
} & ({ amount?: string; voidRemainder?: false } | { amount: string; voidRemainder: true });

/**
 * Type guard for AuthCaptureExtra. Checks the structural shape an auth-capture
 * scheme requires inside `PaymentRequirements.extra`: every spec-mandated
 * required field present with the right primitive type.
 *
 * @param value - Candidate object from `requirements.extra`.
 * @returns True if `value` has every required AuthCaptureExtra field.
 */
export function isAuthCaptureExtra(value: unknown): value is AuthCaptureExtra {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.captureAuthorizer === "string" &&
    typeof v.captureDeadline === "number" &&
    typeof v.refundDeadline === "number" &&
    typeof v.feeRecipient === "string" &&
    typeof v.minFeeBps === "number" &&
    typeof v.maxFeeBps === "number" &&
    typeof v.name === "string" &&
    typeof v.version === "string"
  );
}

type ChargeCompletionV1_0 = {
  amount: string;
  feeBps: number;
  feeReceiver: `0x${string}`;
  /** Omitted when the authorizer is delegated to the facilitator. */
  authorizerSignature?: `0x${string}`;
};

type ChargeCompletionV1_1 = {
  amount: string;
  feeAmount: string;
  feeReceiver: `0x${string}`;
  authorizerSignature?: `0x${string}`;
};

type ChargeCompletion = ChargeCompletionV1_0 | ChargeCompletionV1_1;

type NoChargeCompletion = {
  amount?: never;
  feeBps?: never;
  feeAmount?: never;
  feeReceiver?: never;
  authorizerSignature?: never;
};

type CollectEnvelope<TAuth> =
  | (TAuth & { salt: `0x${string}`; saltNonce?: never; type?: never } & NoChargeCompletion)
  | (TAuth & { salt: `0x${string}`; saltNonce: `0x${string}`; type?: never } & NoChargeCompletion)
  | (TAuth & { salt: `0x${string}`; saltNonce: `0x${string}`; type?: never } & ChargeCompletion);

export type Eip3009Authorization = {
  from: `0x${string}`;
  to: `0x${string}`;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: `0x${string}`;
};

export type Permit2Authorization = {
  from: `0x${string}`;
  permitted: {
    token: `0x${string}`;
    amount: string;
  };
  spender: `0x${string}`;
  nonce: string;
  deadline: string;
};

export type Eip3009Payload = CollectEnvelope<{
  authorization: Eip3009Authorization;
  signature: `0x${string}`;
}>;

export type Permit2Payload = CollectEnvelope<{
  permit2Authorization: Permit2Authorization;
  signature: `0x${string}`;
}>;

export type AuthCaptureCollectPayload = Eip3009Payload | Permit2Payload;

type LifecycleBase = {
  paymentInfo: PaymentInfoStruct;
  saltNonce: `0x${string}`;
  /** Omitted when the authorizer is delegated to the facilitator, which signs after authenticating the caller. */
  authorizerSignature?: `0x${string}`;
};

export type CapturePayload = LifecycleBase & {
  type: "capture";
  amount: string;
  feeReceiver: `0x${string}`;
  expectedCapturableAmount: string;
  expectedRefundableAmount: string;
  voidAuthorizerSignature?: `0x${string}`;
  /**
   * Delegated authorizer only: asks the facilitator to sign the `Void` leg for the remaining
   * hold. Requires `authorizerSignature` and `voidAuthorizerSignature` to be absent.
   */
  voidRemainder?: true;
} & ({ feeBps: number; feeAmount?: never } | { feeAmount: string; feeBps?: never });

export type VoidPayload = LifecycleBase & {
  type: "void";
  voidAuthorizerSignature?: never;
  voidRemainder?: never;
};

export type RefundPayload = LifecycleBase & {
  type: "refund";
  amount: string;
  expectedCapturableAmount: string;
  expectedRefundableAmount: string;
  voidAuthorizerSignature?: never;
  voidRemainder?: never;
};

export type AuthCaptureLifecyclePayload = CapturePayload | VoidPayload | RefundPayload;

/** A lifecycle payload carrying the authorizer signature, whoever produced it. */
export type SignedLifecyclePayload = AuthCaptureLifecyclePayload & {
  authorizerSignature: `0x${string}`;
};

export type AuthCapturePayload = AuthCaptureCollectPayload | AuthCaptureLifecyclePayload;

/**
 * True when `value` has a collect-payload `type` discriminant of `capture` /
 * `void` / `refund`. Field-level validation happens in the lifecycle verifier.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` names a lifecycle operation.
 */
export function isLifecyclePayload(value: unknown): value is AuthCaptureLifecyclePayload {
  if (typeof value !== "object" || value === null) return false;
  const type = (value as Record<string, unknown>).type;
  return type === "capture" || type === "void" || type === "refund";
}

/**
 * Type guard for a capture lifecycle payload.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` is a capture envelope with the required fields.
 */
export function isCapturePayload(value: unknown): value is CapturePayload {
  if (!isLifecyclePayload(value) || value.type !== "capture") return false;
  const v = value as Record<string, unknown>;
  const hasFeeBps = isUintNumber(v.feeBps, 16) && v.feeAmount === undefined;
  const hasFeeAmount = isUint256DecimalString(v.feeAmount) && v.feeBps === undefined;
  if (!hasFeeBps && !hasFeeAmount) return false;
  return (
    isPaymentInfoStruct(v.paymentInfo) &&
    isUint256Hex(v.saltNonce) &&
    isUint256DecimalString(v.amount) &&
    isAnyCaseAddress(v.feeReceiver) &&
    isUint256DecimalString(v.expectedCapturableAmount) &&
    isUint256DecimalString(v.expectedRefundableAmount) &&
    (v.authorizerSignature === undefined || typeof v.authorizerSignature === "string") &&
    (v.voidAuthorizerSignature === undefined || typeof v.voidAuthorizerSignature === "string") &&
    isDelegatedCaptureShape(v)
  );
}

/**
 * Cross-field rules for a capture whose signatures may be delegated: a void signature needs
 * the capture signature, and `voidRemainder` is the unsigned stand-in for the void signature.
 *
 * @param v - Capture payload fields.
 * @returns True when the signature fields are mutually consistent.
 */
function isDelegatedCaptureShape(v: Record<string, unknown>): boolean {
  if (v.voidRemainder !== undefined) {
    return (
      v.voidRemainder === true &&
      v.authorizerSignature === undefined &&
      v.voidAuthorizerSignature === undefined
    );
  }
  return v.authorizerSignature !== undefined || v.voidAuthorizerSignature === undefined;
}

/**
 * Type guard for a void lifecycle payload.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` is a void envelope with the required fields.
 */
export function isVoidPayload(value: unknown): value is VoidPayload {
  if (!isLifecyclePayload(value) || value.type !== "void") return false;
  const v = value as Record<string, unknown>;
  return (
    isPaymentInfoStruct(v.paymentInfo) &&
    isUint256Hex(v.saltNonce) &&
    (v.authorizerSignature === undefined || typeof v.authorizerSignature === "string") &&
    v.voidAuthorizerSignature === undefined &&
    v.voidRemainder === undefined
  );
}

/**
 * Type guard for a refund lifecycle payload.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` is a refund envelope with the required fields.
 */
export function isRefundPayload(value: unknown): value is RefundPayload {
  if (!isLifecyclePayload(value) || value.type !== "refund") return false;
  const v = value as Record<string, unknown>;
  return (
    isPaymentInfoStruct(v.paymentInfo) &&
    isUint256Hex(v.saltNonce) &&
    isUint256DecimalString(v.amount) &&
    isUint256DecimalString(v.expectedCapturableAmount) &&
    isUint256DecimalString(v.expectedRefundableAmount) &&
    (v.authorizerSignature === undefined || typeof v.authorizerSignature === "string") &&
    v.voidAuthorizerSignature === undefined &&
    v.voidRemainder === undefined
  );
}

/**
 * Type guard for the onchain PaymentInfo struct shape.
 *
 * @param value - Candidate struct from a lifecycle payload.
 * @returns True if every PaymentInfo field is present with the expected type.
 */
function isPaymentInfoStruct(value: unknown): value is PaymentInfoStruct {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    isEncodableAddress(v.operator) &&
    isEncodableAddress(v.payer) &&
    isEncodableAddress(v.receiver) &&
    isEncodableAddress(v.token) &&
    isUint256DecimalString(v.maxAmount) &&
    BigInt(v.maxAmount) <= maxUint120 &&
    isUintNumber(v.preApprovalExpiry, 48) &&
    isUintNumber(v.authorizationExpiry, 48) &&
    isUintNumber(v.refundExpiry, 48) &&
    isUintNumber(v.minFeeBps, 16) &&
    isUintNumber(v.maxFeeBps, 16) &&
    isEncodableAddress(v.feeReceiver) &&
    isUint256Hex(v.salt)
  );
}

/**
 * Whether `value` is a non-empty 0x-prefixed hex string that fits in a uint256.
 *
 * @param value - Candidate wire field.
 * @returns True when `value` is uint256 hex.
 */
function isUint256Hex(value: unknown): value is `0x${string}` {
  return isHex(value) && value.length > 2 && size(value) <= 32;
}

/**
 * Whether `value` is an integer that fits in a `uint<bits>`.
 *
 * @param value - Candidate wire field.
 * @param bits - Width of the onchain type (at most 53).
 * @returns True when `value` is in range.
 */
function isUintNumber(value: unknown, bits: number): value is number {
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) < 2 ** bits;
}

/**
 * Whether `value` is an address viem can ABI-encode, which requires a valid checksum when the
 * address is mixed case.
 *
 * @param value - Candidate wire field.
 * @returns True when `value` is an encodable address.
 */
function isEncodableAddress(value: unknown): value is `0x${string}` {
  return typeof value === "string" && isAddress(value);
}

/**
 * Whether `value` is an address in any casing, for fields that are checksummed before encoding.
 *
 * @param value - Candidate wire field.
 * @returns True when `value` is an address.
 */
function isAnyCaseAddress(value: unknown): value is `0x${string}` {
  return typeof value === "string" && isAddress(value, { strict: false });
}

/**
 * Whether `value` is absent or a string.
 *
 * @param value - Candidate wire field.
 * @returns True when `value` is undefined or a string.
 */
function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

/**
 * Parse the charge-completion fields as an all-or-none group. The authorizer signature is
 * optional because a facilitator-delegated authorizer produces it at settle time.
 *
 * @param v - Collect payload fields.
 * @returns ChargeCompletion when all four are present and well-typed; undefined when all are absent.
 */
function readChargeCompletion(v: Record<string, unknown>): ChargeCompletion | undefined {
  const hasAny =
    "amount" in v ||
    "feeBps" in v ||
    "feeAmount" in v ||
    "feeReceiver" in v ||
    "authorizerSignature" in v;
  if (!hasAny) return undefined;
  if (
    isUint256DecimalString(v.amount) &&
    isUintNumber(v.feeBps, 16) &&
    v.feeAmount === undefined &&
    isAnyCaseAddress(v.feeReceiver) &&
    isOptionalString(v.authorizerSignature)
  ) {
    return {
      amount: v.amount,
      feeBps: v.feeBps,
      feeReceiver: v.feeReceiver,
      authorizerSignature: v.authorizerSignature as `0x${string}` | undefined,
    };
  }
  if (
    isUint256DecimalString(v.amount) &&
    isUint256DecimalString(v.feeAmount) &&
    v.feeBps === undefined &&
    isAnyCaseAddress(v.feeReceiver) &&
    isOptionalString(v.authorizerSignature)
  ) {
    return {
      amount: v.amount,
      feeAmount: v.feeAmount,
      feeReceiver: v.feeReceiver,
      authorizerSignature: v.authorizerSignature as `0x${string}` | undefined,
    };
  }
  return undefined;
}

/**
 * Parse collect `salt` and optional `saltNonce`.
 *
 * @param v - Collect payload fields.
 * @returns Unbound or bound salt pair, or undefined when malformed.
 */
function collectExtras(
  v: Record<string, unknown>,
):
  | { salt: `0x${string}`; saltNonce?: never }
  | { salt: `0x${string}`; saltNonce: `0x${string}` }
  | undefined {
  if (!isUint256Hex(v.salt)) return undefined;
  if (v.saltNonce === undefined) {
    return { salt: v.salt };
  }
  if (!isUint256Hex(v.saltNonce)) return undefined;
  return { salt: v.salt, saltNonce: v.saltNonce };
}

/**
 * Type guard for an EIP-3009-shaped auth-capture collect payload. Rejects
 * lifecycle envelopes (`payload.type` set) so `payload.type` remains the
 * discriminant the facilitator dispatches on.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` has the EIP-3009 collect envelope shape.
 */
export function isEip3009Payload(value: unknown): value is Eip3009Payload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.type !== undefined) return false;
  if (
    typeof v.authorization !== "object" ||
    v.authorization === null ||
    typeof v.signature !== "string"
  ) {
    return false;
  }
  const a = v.authorization as Record<string, unknown>;
  if (
    !isEncodableAddress(a.from) ||
    !isAnyCaseAddress(a.to) ||
    !isUint256DecimalString(a.value) ||
    !isUint256DecimalString(a.validAfter) ||
    !isUint256DecimalString(a.validBefore) ||
    !isHex(a.nonce) ||
    size(a.nonce) !== 32
  ) {
    return false;
  }
  const saltFields = collectExtras(v);
  if (!saltFields) return false;
  const hasAnyCharge =
    "amount" in v ||
    "feeBps" in v ||
    "feeAmount" in v ||
    "feeReceiver" in v ||
    "authorizerSignature" in v;
  if (hasAnyCharge) {
    if (!saltFields.saltNonce) return false;
    return readChargeCompletion(v) !== undefined;
  }
  return true;
}

/**
 * Type guard for a Permit2-shaped auth-capture collect payload.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` has the Permit2 collect envelope shape.
 */
export function isPermit2Payload(value: unknown): value is Permit2Payload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.type !== undefined) return false;
  if (typeof v.signature !== "string") return false;
  if (typeof v.permit2Authorization !== "object" || v.permit2Authorization === null) return false;
  const a = v.permit2Authorization as Record<string, unknown>;
  if (
    !isEncodableAddress(a.from) ||
    !isAnyCaseAddress(a.spender) ||
    !isUint256DecimalString(a.nonce) ||
    !isUint256DecimalString(a.deadline) ||
    typeof a.permitted !== "object" ||
    a.permitted === null
  ) {
    return false;
  }
  const permitted = a.permitted as Record<string, unknown>;
  if (!isAnyCaseAddress(permitted.token) || !isUint256DecimalString(permitted.amount)) return false;
  const saltFields = collectExtras(v);
  if (!saltFields) return false;
  const hasAnyCharge =
    "amount" in v ||
    "feeBps" in v ||
    "feeAmount" in v ||
    "feeReceiver" in v ||
    "authorizerSignature" in v;
  if (hasAnyCharge) {
    if (!saltFields.saltNonce) return false;
    return readChargeCompletion(v) !== undefined;
  }
  return true;
}

/**
 * Type guard for a collect (authorize/charge) payload of either envelope.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` is an EIP-3009 or Permit2 collect envelope.
 */
export function isAuthCaptureCollectPayload(value: unknown): value is AuthCaptureCollectPayload {
  return isEip3009Payload(value) || isPermit2Payload(value);
}

/**
 * Type guard for any auth-capture payload: collect or lifecycle.
 *
 * @param value - Candidate payment payload from the wire.
 * @returns True if `value` is a valid auth-capture envelope.
 */
export function isAuthCapturePayload(value: unknown): value is AuthCapturePayload {
  if (isLifecyclePayload(value)) {
    return isCapturePayload(value) || isVoidPayload(value) || isRefundPayload(value);
  }
  return isAuthCaptureCollectPayload(value);
}

/**
 * Onchain PaymentInfo struct (canonical Solidity names — DO NOT RENAME).
 * Reconstructed by the facilitator from extra + payload.salt + payer + receiver/asset/amount.
 */
export interface PaymentInfoStruct {
  operator: `0x${string}`;
  payer: `0x${string}`;
  receiver: `0x${string}`;
  token: `0x${string}`;
  maxAmount: string;
  preApprovalExpiry: number;
  authorizationExpiry: number;
  refundExpiry: number;
  minFeeBps: number;
  maxFeeBps: number;
  feeReceiver: `0x${string}`;
  salt: `0x${string}`;
}

export interface PaymentState {
  hasCollectedPayment: boolean;
  capturableAmount: bigint;
  refundableAmount: bigint;
}
