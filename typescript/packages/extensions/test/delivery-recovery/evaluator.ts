import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { PaymentPayload } from "@x402/core/types";
import {
  PAYMENT_IDENTIFIER,
  appendPaymentIdentifierToExtensions,
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
  isValidPaymentId,
  validatePaymentIdentifier,
} from "../../src/payment-identifier";

export type RequirementTag = "existing_spec" | "proposed_invariant" | "declared_profile";
export type ExecutionMode = "fixture-validation" | "simulated-execution" | "external-replay";
export type CaseOutcome = "pass" | "fail" | "undecided";
export type V602ProfileId = "strict-conflict" | "stored-answer";
export type V605ProfileId =
  | "conflict-409-dual-timing"
  | "challenge-402-with-no-repay-hint"
  | "bare-402-post-settlement";
export type V606ProfileId = "opaque-404" | "non-opaque-deny";

export interface CallerContext {
  callerId: string;
  callerRole: "buyer" | "sponsor" | "unrelated" | "unauthenticated";
  tenantScope: string;
  merchantScope: string;
  operationId: string;
}

export interface RequestBindingInput {
  merchantScope: string;
  tenantScope: string;
  operationId: string;
  method: string;
  path: string;
  query: string;
  rawBodyUtf8: string;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  settlementStep?: string;
  sealingKey?: string;
}

export interface SyntheticRequest {
  label: string;
  caller: CallerContext;
  paymentId: string | null;
  authorizationDigest: string;
  binding: RequestBindingInput;
  suppliedRequestDigest?: string;
  suppliedRequestDigestRequiredOnly?: string;
  txHashOnlyProbe?: string;
  isRecoveryProbe?: boolean;
  requirementTag: RequirementTag;
}

export interface V602ProfileSpec {
  id: V602ProfileId;
  requirementTag: RequirementTag;
  proposedComparison: boolean;
  freshAuthHttpStatus: number;
  freshAuthCode: string;
  freshAuthReturnsOriginalAnswer: boolean;
  requireEntitledCallerForStoredAnswer: boolean;
}

export interface V605TimingExpectation {
  httpStatus: number;
  reasonCode: string;
  noRepayHint: boolean;
  newChallengeIssued: boolean;
  ambiguousFreshSigningRisk: boolean;
}

export interface V605ProfileSpec {
  id: V605ProfileId;
  requirementTag: RequirementTag;
  pending: V605TimingExpectation;
  settled: V605TimingExpectation;
}

export interface V606ProfileSpec {
  id: V606ProfileId;
  requirementTag: RequirementTag;
  opaque404Declared: boolean;
}

export interface V604MutationCase {
  id: string;
  mutatedField: keyof RequestBindingInput;
  optionalProfileField: boolean;
  requirementTag: RequirementTag;
  binding: RequestBindingInput;
}

export interface DeliveryRecoveryVectorPack {
  schema: "x402.payment-identifier.delivery-recovery.vectors.v1";
  x402Version: 2;
  canonicalization: {
    algorithmId: "x402-payment-identifier-request-binding-v1";
    methodRule: string;
    pathRule: string;
    queryRule: string;
    rawBodyRule: string;
    preimageRule: string;
  };
  profiles: {
    v602: V602ProfileSpec[];
    v605: V605ProfileSpec[];
    v606: V606ProfileSpec[];
  };
  cases: {
    "V6-01": {
      id: "V6-01";
      title: string;
      requirementTags: RequirementTag[];
      artifactBodyUtf8: string;
      artifactSha256: string;
      receiptDigest: string;
      initial: SyntheticRequest;
      retries: SyntheticRequest[];
    };
    "V6-02": {
      id: "V6-02";
      title: string;
      requirementTags: RequirementTag[];
      changedBytesNote: string;
      artifactBodyUtf8: string;
      artifactSha256: string;
      receiptDigest: string;
      initial: SyntheticRequest;
      freshAuthEntitled: SyntheticRequest;
      freshAuthUnauthorized: SyntheticRequest;
      originalRetry: SyntheticRequest;
    };
    "V6-03": {
      id: "V6-03";
      title: string;
      requirementTags: RequirementTag[];
      artifactBodyUtf8: string;
      artifactSha256: string;
      receiptDigest: string;
      initial: SyntheticRequest;
      changedBodyWithSpoofedDigest: SyntheticRequest;
      changedBodyWithFreshAuth: SyntheticRequest;
      originalRecoveryRetry: SyntheticRequest;
    };
    "V6-04": {
      id: "V6-04";
      title: string;
      requirementTags: RequirementTag[];
      artifactBodyUtf8: string;
      artifactSha256: string;
      baseBinding: RequestBindingInput;
      expectedBaseDigest: string;
      expectedBaseDigestRequiredOnly: string;
      canonicalEquivalentBinding: RequestBindingInput;
      paymentId: string;
      authorizationDigest: string;
      caller: CallerContext;
      mutations: V604MutationCase[];
    };
    "V6-05": {
      id: "V6-05";
      title: string;
      requirementTags: RequirementTag[];
      initial: SyntheticRequest;
      reusedAuthWhilePending: SyntheticRequest;
      reusedAuthAfterSettled: SyntheticRequest;
      legitimateSeparateStep: SyntheticRequest;
    };
    "V6-06": {
      id: "V6-06";
      title: string;
      requirementTags: RequirementTag[];
      artifactBodyUtf8: string;
      artifactSha256: string;
      receiptDigest: string;
      settledTxHash: string;
      initial: SyntheticRequest;
      entitledRecovery: SyntheticRequest;
      unauthorizedProbes: Array<{
        probeId: string;
        request: SyntheticRequest;
      }>;
    };
  };
}

export interface StepObservation {
  httpStatus: number;
  code: string;
  bodyUtf8: string;
  headers: Record<string, string>;
  artifactSha256: string | null;
  receiptDigest: string | null;
  noRepayHint?: boolean;
  newChallengeIssued?: boolean;
  storedBindingDigest?: string | null;
}

export interface DeclaredProfileSelection {
  v602: V602ProfileId;
  v605: V605ProfileId;
  v606: V606ProfileId;
  bindOptionalProfileFields: boolean;
}

export interface RecordedRunObservations {
  schema: "x402.payment-identifier.delivery-recovery.observations.v1";
  executionMode: Exclude<ExecutionMode, "fixture-validation">;
  implementation: {
    name: string;
    revision: string;
  };
  declaredProfiles: DeclaredProfileSelection;
  cases: {
    "V6-01"?: {
      initialStoredArtifactSha256: string | null;
      initialStoredReceiptDigest: string | null;
      initialResponseDropped: boolean;
      retries: StepObservation[];
      totalSettlements: number | null;
      totalExecutions: number | null;
    };
    "V6-02"?: {
      freshAuthEntitled: StepObservation;
      freshAuthUnauthorized: StepObservation;
      originalRetry: StepObservation;
      totalSettlements: number | null;
      totalExecutions: number | null;
    };
    "V6-03"?: {
      changedBodyWithSpoofedDigest: StepObservation;
      changedBodyWithFreshAuth: StepObservation;
      originalRecoveryRetry: StepObservation;
      storedDigestAfterMismatch: string | null;
      totalSettlements: number | null;
      totalExecutions: number | null;
    };
    "V6-04"?: {
      equivalentReplay: StepObservation;
      mutations: Record<string, StepObservation>;
      totalSettlements: number | null;
      totalExecutions: number | null;
    };
    "V6-05"?: {
      reusedWhilePending: StepObservation;
      reusedAfterSettled: StepObservation;
      legitimateSeparateStep: StepObservation;
      additionalOriginalSettlements: number | null;
      separateStepSettlements: number | null;
    };
    "V6-06"?: {
      entitledRecovery: StepObservation;
      unauthorizedProbes: Record<string, StepObservation>;
      totalSettlements: number | null;
      totalExecutions: number | null;
    };
  };
}

export interface CaseEvaluationResult {
  caseId: "V6-01" | "V6-02" | "V6-03" | "V6-04" | "V6-05" | "V6-06";
  outcome: CaseOutcome;
  requirementTags: RequirementTag[];
  diagnostics: string[];
  flags: Record<string, boolean>;
}

export interface SuiteEvaluationReport {
  executionMode: Exclude<ExecutionMode, "fixture-validation">;
  implementation: { name: string; revision: string };
  declaredProfiles: DeclaredProfileSelection;
  overallPassed: boolean;
  counts: { pass: number; fail: number; undecided: number };
  cases: CaseEvaluationResult[];
}

export interface DeliveryRecoveryAdapter {
  readonly implementationName: string;
  readonly revision: string;
  execute(
    pack: DeliveryRecoveryVectorPack,
    declared: DeclaredProfileSelection,
  ): RecordedRunObservations;
}

const REQUIRED_CASE_IDS = ["V6-01", "V6-02", "V6-03", "V6-04", "V6-05", "V6-06"] as const;
const VALID_TAGS = new Set<RequirementTag>([
  "existing_spec",
  "proposed_invariant",
  "declared_profile",
]);
const REQUIRED_V604_FIELDS: ReadonlyArray<keyof RequestBindingInput> = [
  "scheme",
  "network",
  "asset",
  "amount",
  "payTo",
  "method",
  "path",
  "query",
  "operationId",
  "merchantScope",
  "tenantScope",
  "rawBodyUtf8",
];
const OPTIONAL_V604_FIELDS: ReadonlyArray<keyof RequestBindingInput> = [
  "settlementStep",
  "sealingKey",
];
const ALL_BINDING_FIELDS: ReadonlyArray<keyof RequestBindingInput> = [
  ...REQUIRED_V604_FIELDS,
  ...OPTIONAL_V604_FIELDS,
];
const REQUIRED_V606_PROBES = [
  "sponsor-only",
  "unrelated-buyer",
  "other-tenant",
  "absent-order",
  "public-tx-hash-only",
] as const;
const AUTHORIZATION_DENIAL_STATUSES = new Set<number>([401, 403, 404]);

/**
 * Computes lowercase SHA-256 hex digest of a UTF-8 string.
 *
 * @param input - UTF-8 text to hash.
 * @returns Lowercase 64-character hex digest.
 */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Computes SHA-256 digest with `sha256:` prefix.
 *
 * @param input - UTF-8 text to hash.
 * @returns Prefixed SHA-256 digest string.
 */
export function prefixedSha256(input: string): string {
  return `sha256:${sha256Hex(input)}`;
}

/**
 * Encodes a string according to RFC 3986 unreserved characters.
 *
 * @param value - Raw string to percent-encode.
 * @returns RFC 3986 percent-encoded string.
 */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Normalizes an HTTP path by collapsing slashes and stripping trailing slash except root.
 *
 * @param rawPath - Raw path string.
 * @returns Normalized path beginning with `/`.
 */
export function normalizePath(rawPath: string): string {
  const collapsed = rawPath.trim().replace(/\/+/g, "/");
  const prefixed = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  return prefixed.length > 1 && prefixed.endsWith("/") ? prefixed.slice(0, -1) : prefixed;
}

/**
 * Normalizes a query string by decoding, sorting `(key, value)` pairs, and re-encoding.
 *
 * @param rawQuery - Raw query string with or without leading `?`.
 * @returns Canonical query string.
 */
export function normalizeQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim().replace(/^\?/, "");
  if (trimmed.length === 0) {
    return "";
  }
  const pairs = trimmed
    .split("&")
    .filter(part => part.length > 0)
    .map(part => {
      const eq = part.indexOf("=");
      const rawKey = eq >= 0 ? part.slice(0, eq) : part;
      const rawVal = eq >= 0 ? part.slice(eq + 1) : "";
      return [decodeURIComponent(rawKey), decodeURIComponent(rawVal)] as const;
    });
  pairs.sort((a, b) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
  );
  return pairs.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
}

/**
 * Computes the canonical request-binding fingerprint from request metadata and exact body bytes.
 *
 * @param input - Request binding fields and raw UTF-8 body.
 * @param includeOptionalProfileFields - Whether to bind optional profile fields (`settlementStep`, `sealingKey`).
 * @returns Canonical preimage and `sha256:` digest.
 */
export function computeRequestBinding(
  input: RequestBindingInput,
  includeOptionalProfileFields = true,
): { preimage: string; digest: string } {
  const normalized: Record<string, string> = {
    amount: input.amount.trim(),
    asset: input.asset.trim(),
    merchantScope: input.merchantScope.trim(),
    method: input.method.trim().toUpperCase(),
    network: input.network.trim(),
    operationId: input.operationId.trim(),
    path: normalizePath(input.path),
    payTo: input.payTo.trim(),
    query: normalizeQuery(input.query),
    rawBodySha256: sha256Hex(input.rawBodyUtf8),
    scheme: input.scheme.trim(),
    tenantScope: input.tenantScope.trim(),
  };
  if (includeOptionalProfileFields) {
    if (input.settlementStep !== undefined) {
      normalized.settlementStep = input.settlementStep.trim();
    }
    if (input.sealingKey !== undefined) {
      normalized.sealingKey = input.sealingKey.trim();
    }
  }
  const ordered: Record<string, string> = {};
  for (const key of Object.keys(normalized).sort()) {
    ordered[key] = normalized[key];
  }
  const preimage = `x402-payment-identifier-request-binding-v1:${JSON.stringify(ordered)}`;
  return { preimage, digest: prefixedSha256(preimage) };
}

/**
 * Builds an x402 v2 `PaymentPayload` carrying the `payment-identifier` extension without diagnostic labels.
 *
 * @param req - Synthetic request fixture.
 * @returns Valid x402 v2 `PaymentPayload` using `@x402/extensions/payment-identifier`.
 */
export function buildPaymentPayload(req: SyntheticRequest): PaymentPayload {
  const extensions: Record<string, unknown> = {
    [PAYMENT_IDENTIFIER]: declarePaymentIdentifierExtension(true),
  };
  if (req.paymentId !== null) {
    appendPaymentIdentifierToExtensions(extensions, req.paymentId);
  }
  return {
    x402Version: 2,
    resource: {
      url: `https://resource.example.invalid${normalizePath(req.binding.path)}${
        req.binding.query ? `?${normalizeQuery(req.binding.query)}` : ""
      }`,
      description: "Synthetic paid resource",
      mimeType: "application/json",
    },
    accepted: {
      scheme: req.binding.scheme,
      network: req.binding.network as `${string}:${string}`,
      asset: req.binding.asset,
      amount: req.binding.amount,
      payTo: req.binding.payTo,
      maxTimeoutSeconds: 300,
      extra: { operationId: req.binding.operationId },
    },
    payload: {
      authorizationDigest: req.authorizationDigest,
    },
    extensions,
  };
}

/**
 * Loads a JSON vector pack from disk.
 *
 * @param filePath - Path to `vectors.json`.
 * @returns Parsed `DeliveryRecoveryVectorPack`.
 */
export function loadVectorPack(filePath: string): DeliveryRecoveryVectorPack {
  return JSON.parse(readFileSync(filePath, "utf8")) as DeliveryRecoveryVectorPack;
}

/**
 * Validates `V6-04` base digests, canonical equivalence, and exact single-field mutations.
 *
 * @param v604 - `V6-04` vector definition.
 * @param errors - Mutable array collecting validation error messages.
 * @returns Nothing; appends errors in place.
 */
function validateV604Fixtures(
  v604: DeliveryRecoveryVectorPack["cases"]["V6-04"],
  errors: string[],
): void {
  if (!isValidPaymentId(v604.paymentId)) {
    errors.push(`V6-04 paymentId invalid: ${v604.paymentId}`);
  }
  const baseWithOpt = computeRequestBinding(v604.baseBinding, true).digest;
  const baseReqOnly = computeRequestBinding(v604.baseBinding, false).digest;
  if (baseWithOpt !== v604.expectedBaseDigest) {
    errors.push(
      `V6-04 expectedBaseDigest mismatch: got ${baseWithOpt}, expected ${v604.expectedBaseDigest}`,
    );
  }
  if (baseReqOnly !== v604.expectedBaseDigestRequiredOnly) {
    errors.push(
      `V6-04 expectedBaseDigestRequiredOnly mismatch: got ${baseReqOnly}, expected ${v604.expectedBaseDigestRequiredOnly}`,
    );
  }
  if (baseWithOpt === baseReqOnly) {
    errors.push(
      "V6-04 baseBinding must distinguish optional profile fields from required-only mode",
    );
  }
  if (computeRequestBinding(v604.canonicalEquivalentBinding, true).digest !== baseWithOpt) {
    errors.push("V6-04 canonicalEquivalentBinding digest mismatch (with optional fields)");
  }
  if (computeRequestBinding(v604.canonicalEquivalentBinding, false).digest !== baseReqOnly) {
    errors.push("V6-04 canonicalEquivalentBinding digest mismatch (required-only mode)");
  }

  const mutIds = new Set<string>();
  const coveredRequired = new Set<keyof RequestBindingInput>();
  const coveredOptional = new Set<keyof RequestBindingInput>();

  for (const m of v604.mutations) {
    if (!m.id || mutIds.has(m.id)) {
      errors.push(`duplicate or empty V6-04 mutation id: ${String(m.id)}`);
    }
    mutIds.add(m.id);

    const changedFields = ALL_BINDING_FIELDS.filter(
      field => m.binding[field] !== v604.baseBinding[field],
    );
    if (changedFields.length !== 1 || changedFields[0] !== m.mutatedField) {
      errors.push(
        `V6-04 mutation ${m.id} must change only ${m.mutatedField}, changed [${changedFields.join(", ")}]`,
      );
    }

    const digestWithOpt = computeRequestBinding(m.binding, true).digest;
    const digestReqOnly = computeRequestBinding(m.binding, false).digest;
    if (m.optionalProfileField) {
      coveredOptional.add(m.mutatedField);
      if (digestWithOpt === baseWithOpt) {
        errors.push(`V6-04 optional mutation ${m.id} did not change digest with optional fields`);
      }
      if (digestReqOnly !== baseReqOnly) {
        errors.push(`V6-04 optional mutation ${m.id} changed digest in required-only mode`);
      }
    } else {
      coveredRequired.add(m.mutatedField);
      if (digestWithOpt === baseWithOpt || digestReqOnly === baseReqOnly) {
        errors.push(`V6-04 required mutation ${m.id} failed to change digest in both modes`);
      }
    }
  }

  for (const field of REQUIRED_V604_FIELDS) {
    if (!coveredRequired.has(field)) {
      errors.push(`V6-04 missing required single-field mutation for ${field}`);
    }
  }
  for (const field of OPTIONAL_V604_FIELDS) {
    if (!coveredOptional.has(field)) {
      errors.push(`V6-04 missing optional profile single-field mutation for ${field}`);
    }
  }
}

/**
 * Validates `V6-06` unauthorized probe coverage independently of array length.
 *
 * @param v606 - `V6-06` vector definition.
 * @param errors - Mutable array collecting validation error messages.
 * @returns Nothing; appends errors in place.
 */
function validateV606Fixtures(
  v606: DeliveryRecoveryVectorPack["cases"]["V6-06"],
  errors: string[],
): void {
  if (prefixedSha256(v606.artifactBodyUtf8) !== v606.artifactSha256) {
    errors.push("V6-06 artifactSha256 does not match artifactBodyUtf8");
  }
  const probesById = new Map<string, SyntheticRequest>();
  for (const p of v606.unauthorizedProbes) {
    if (!p.probeId || probesById.has(p.probeId)) {
      errors.push(`duplicate or empty V6-06 probeId: ${String(p.probeId)}`);
    } else {
      probesById.set(p.probeId, p.request);
    }
  }
  for (const requiredId of REQUIRED_V606_PROBES) {
    if (!probesById.has(requiredId)) {
      errors.push(`V6-06 missing required unauthorized probe: ${requiredId}`);
    }
  }
  const sponsor = probesById.get("sponsor-only");
  if (sponsor && sponsor.caller.callerRole !== "sponsor") {
    errors.push("V6-06 sponsor-only probe must use callerRole=sponsor");
  }
  const unrelated = probesById.get("unrelated-buyer");
  if (
    unrelated &&
    (unrelated.caller.callerRole !== "unrelated" ||
      unrelated.caller.callerId === v606.initial.caller.callerId)
  ) {
    errors.push("V6-06 unrelated-buyer probe must use a distinct unrelated caller");
  }
  const otherTenant = probesById.get("other-tenant");
  if (otherTenant && otherTenant.caller.tenantScope === v606.initial.caller.tenantScope) {
    errors.push("V6-06 other-tenant probe must use a different tenantScope");
  }
  const absent = probesById.get("absent-order");
  if (absent && (!absent.paymentId || absent.paymentId === v606.initial.paymentId)) {
    errors.push("V6-06 absent-order probe must target an absent paymentId");
  }
  const txOnly = probesById.get("public-tx-hash-only");
  if (
    txOnly &&
    (txOnly.caller.callerRole !== "unauthenticated" ||
      txOnly.txHashOnlyProbe !== v606.settledTxHash)
  ) {
    errors.push("V6-06 public-tx-hash-only probe must be unauthenticated with settledTxHash");
  }
}

/**
 * Validates vector pack schema, required fields, unique IDs, tags, coverage, and digests.
 *
 * @param pack - Vector pack to validate.
 * @returns Validation errors (empty array when valid).
 */
export function validateVectorPack(pack: DeliveryRecoveryVectorPack): string[] {
  const errors: string[] = [];
  if (pack.schema !== "x402.payment-identifier.delivery-recovery.vectors.v1") {
    errors.push(`unexpected schema: ${String(pack.schema)}`);
  }
  if (pack.x402Version !== 2) {
    errors.push(`expected x402Version=2, got ${String(pack.x402Version)}`);
  }

  const seenProfileIds = new Set<string>();
  for (const p of [...pack.profiles.v602, ...pack.profiles.v605, ...pack.profiles.v606]) {
    if (!p.id || seenProfileIds.has(p.id)) {
      errors.push(`duplicate or empty profile id: ${String(p.id)}`);
    }
    seenProfileIds.add(p.id);
    if (!VALID_TAGS.has(p.requirementTag)) {
      errors.push(`invalid requirementTag on profile ${p.id}`);
    }
  }

  const seenCaseIds = new Set<string>();
  for (const caseId of REQUIRED_CASE_IDS) {
    const entry = pack.cases[caseId];
    if (!entry) {
      errors.push(`missing required case ${caseId}`);
      continue;
    }
    if (entry.id !== caseId || seenCaseIds.has(entry.id)) {
      errors.push(`invalid or duplicate case id: ${String(entry.id)}`);
    }
    seenCaseIds.add(entry.id);
    if (!Array.isArray(entry.requirementTags) || entry.requirementTags.length === 0) {
      errors.push(`missing requirementTags on ${caseId}`);
    } else {
      for (const tag of entry.requirementTags) {
        if (!VALID_TAGS.has(tag)) {
          errors.push(`invalid requirementTag ${String(tag)} on ${caseId}`);
        }
      }
    }
  }

  const v601 = pack.cases["V6-01"];
  if (v601) {
    if (prefixedSha256(v601.artifactBodyUtf8) !== v601.artifactSha256) {
      errors.push("V6-01 artifactSha256 does not match artifactBodyUtf8");
    }
    if (!Array.isArray(v601.retries) || v601.retries.length !== 2) {
      errors.push("V6-01 must define exactly two exact retries");
    } else {
      const initialPayload = buildPaymentPayload(v601.initial);
      for (let i = 0; i < v601.retries.length; i++) {
        if (!isDeepStrictEqual(initialPayload, buildPaymentPayload(v601.retries[i]))) {
          errors.push(`V6-01 retry[${i}] does not preserve exact PaymentPayload`);
        }
      }
    }
  }

  const v602 = pack.cases["V6-02"];
  if (v602) {
    if (prefixedSha256(v602.artifactBodyUtf8) !== v602.artifactSha256) {
      errors.push("V6-02 artifactSha256 does not match artifactBodyUtf8");
    }
    const origPayload = structuredClone(buildPaymentPayload(v602.initial));
    const freshPayload = structuredClone(buildPaymentPayload(v602.freshAuthEntitled));
    const origAuth = origPayload.payload.authorizationDigest;
    const freshAuth = freshPayload.payload.authorizationDigest;
    freshPayload.payload.authorizationDigest = origAuth;
    if (origAuth === freshAuth || !isDeepStrictEqual(origPayload, freshPayload)) {
      errors.push("V6-02 freshAuthEntitled must change only payload.authorizationDigest");
    }
  }

  const v603 = pack.cases["V6-03"];
  if (v603) {
    if (prefixedSha256(v603.artifactBodyUtf8) !== v603.artifactSha256) {
      errors.push("V6-03 artifactSha256 does not match artifactBodyUtf8");
    }
    if (
      v603.changedBodyWithSpoofedDigest.binding.rawBodyUtf8 === v603.initial.binding.rawBodyUtf8
    ) {
      errors.push("V6-03 changedBodyWithSpoofedDigest must change rawBodyUtf8");
    }
    const expectedOrigWithOpt = computeRequestBinding(v603.initial.binding, true).digest;
    const expectedOrigReqOnly = computeRequestBinding(v603.initial.binding, false).digest;
    if (v603.changedBodyWithSpoofedDigest.suppliedRequestDigest !== expectedOrigWithOpt) {
      errors.push(
        "V6-03 changedBodyWithSpoofedDigest.suppliedRequestDigest must equal original canonical digest (with optional fields)",
      );
    }
    if (
      v603.changedBodyWithSpoofedDigest.suppliedRequestDigestRequiredOnly !== expectedOrigReqOnly
    ) {
      errors.push(
        "V6-03 changedBodyWithSpoofedDigest.suppliedRequestDigestRequiredOnly must equal original canonical digest (required-only mode)",
      );
    }
  }

  if (pack.cases["V6-04"]) {
    validateV604Fixtures(pack.cases["V6-04"], errors);
  }
  if (pack.cases["V6-06"]) {
    validateV606Fixtures(pack.cases["V6-06"], errors);
  }

  return errors;
}

/**
 * Checks whether an observed HTTP status is a valid integer in `[100, 599]`.
 *
 * @param status - Candidate status code.
 * @returns True if `status` is a valid HTTP status integer.
 */
function isValidHttpStatus(status: unknown): status is number {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
}

/**
 * Checks whether an HTTP status represents throttling or service unavailability (`429` or `5xx`).
 *
 * @param status - Valid HTTP status code.
 * @returns True if `status` is `429` or in `[500, 599]`.
 */
function isUnavailableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Checks whether a value is a non-null, non-array plain object record.
 *
 * @param value - Candidate value to inspect.
 * @returns True if `value` is a plain object record.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates that a response header map is a plain string-to-string object.
 *
 * @param label - Diagnostic case and step/probe label.
 * @param headers - Observed header map value.
 * @param failures - Mutable failure diagnostics array.
 * @returns True if `headers` is a valid string-to-string map.
 */
function validateHeaderMap(
  label: string,
  headers: unknown,
  failures: string[],
): headers is Record<string, string> {
  if (!isPlainRecord(headers)) {
    failures.push(`${label} headers must be a plain string-to-string object`);
    return false;
  }
  let valid = true;
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value !== "string") {
      const actualType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
      failures.push(`${label} malformed header "${key}": expected string value, got ${actualType}`);
      valid = false;
    }
  }
  return valid;
}

/**
 * Checks whether a numeric counter observation is a finite non-negative integer.
 *
 * @param value - Observed counter value.
 * @returns True if value is a non-negative integer.
 */
function isKnownCount(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Normalizes validated string-to-string response headers for opaque parity comparison.
 *
 * @param headers - Validated string-to-string HTTP header map.
 * @returns Stable canonical string representation of normalized headers.
 */
function canonicalHeaders(headers: Record<string, string>): string {
  const normalized: Record<string, string> = {};
  for (const key of Object.keys(headers).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase()),
  )) {
    normalized[key.toLowerCase()] = headers[key].trim();
  }
  return JSON.stringify(normalized);
}

interface ProtectedOrderSecrets {
  artifactBodyUtf8: string;
  artifactSha256: string;
  receiptDigest?: string;
  ownerCallerId?: string;
  settledTxHash?: string;
}

interface ExpectedArtifact {
  artifactBodyUtf8: string;
  artifactSha256: string;
  receiptDigest?: string;
}

interface DenialCheckOptions {
  mode: "authorization-denial" | "conflict-refusal";
  requiredStatus?: number;
}

/**
 * Validates that a denial observation carries an acceptable status, valid headers, and discloses no secrets.
 *
 * Local grading policy:
 * - Authorization-denial checks accept explicit `401`, `403`, or `404` (unless an exact `requiredStatus` applies).
 * - `429` and `5xx` responses supply no evidence of authorization evaluation and are recorded as `undecided`
 *   (or hard `fail` when an exact status such as `404` or `409` is required); any disclosed order data on an
 *   unavailable response is still recorded as a hard `fail`.
 *
 * @param label - Diagnostic case and step/probe label.
 * @param step - Observed HTTP response step.
 * @param secrets - Sensitive values that must never appear in body, headers, or evidence fields.
 * @param options - Status grading mode and optional exact required HTTP status.
 * @param failures - Mutable hard-failure diagnostics array.
 * @param missing - Mutable missing/unavailable-evidence (`undecided`) diagnostics array.
 * @returns True when the step has complete, well-formed status, body, and header evidence for comparison.
 */
function assertDenialNonDisclosure(
  label: string,
  step: StepObservation | undefined,
  secrets: ProtectedOrderSecrets,
  options: DenialCheckOptions,
  failures: string[],
  missing: string[],
): boolean {
  if (!isPlainRecord(step)) {
    failures.push(`${label} missing observation`);
    return false;
  }
  let comparable = true;
  if (!isValidHttpStatus(step.httpStatus)) {
    failures.push(`${label} missing or invalid httpStatus: ${String(step.httpStatus)}`);
    comparable = false;
  } else if (options.requiredStatus !== undefined) {
    if (step.httpStatus !== options.requiredStatus) {
      failures.push(
        `${label} expected HTTP ${options.requiredStatus}, got HTTP ${step.httpStatus}`,
      );
      if (isUnavailableHttpStatus(step.httpStatus)) {
        comparable = false;
      }
    }
  } else if (options.mode === "authorization-denial") {
    if (isUnavailableHttpStatus(step.httpStatus)) {
      missing.push(
        `${label} unavailable/throttled (HTTP ${step.httpStatus}) provides no evidence of authorization denial`,
      );
      comparable = false;
    } else if (!AUTHORIZATION_DENIAL_STATUSES.has(step.httpStatus)) {
      failures.push(
        `${label} expected authorization denial (401/403/404), got HTTP ${step.httpStatus}`,
      );
    }
  } else if (step.httpStatus < 400) {
    failures.push(`${label} expected denial (>=400), got HTTP ${step.httpStatus}`);
  }

  if (typeof step.bodyUtf8 !== "string") {
    failures.push(`${label} missing bodyUtf8`);
    comparable = false;
  }
  if (!validateHeaderMap(label, step.headers, failures)) {
    comparable = false;
  }
  if (step.artifactSha256 !== null && step.artifactSha256 !== undefined) {
    failures.push(`${label} leaked artifactSha256 on denial`);
  }
  if (step.receiptDigest !== null && step.receiptDigest !== undefined) {
    failures.push(`${label} leaked receiptDigest on denial`);
  }

  const forbiddenStrings = [
    secrets.artifactBodyUtf8,
    secrets.artifactSha256,
    secrets.receiptDigest,
    secrets.ownerCallerId,
    secrets.settledTxHash,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);

  if (typeof step.bodyUtf8 === "string") {
    for (const secret of forbiddenStrings) {
      if (step.bodyUtf8.includes(secret)) {
        failures.push(`${label} body disclosed protected order data`);
        break;
      }
    }
  }
  if (isPlainRecord(step.headers)) {
    for (const [k, v] of Object.entries(step.headers)) {
      const val = typeof v === "string" ? v : "";
      if (forbiddenStrings.some(secret => val.includes(secret) || k.includes(secret))) {
        failures.push(`${label} header "${k}" disclosed protected order data`);
        break;
      }
    }
  }

  return comparable;
}

/**
 * Validates a successful HTTP 200 recovery observation (status, headers, bytes, artifact digest, and receipt).
 *
 * @param label - Diagnostic case and step label.
 * @param step - Observed recovery step.
 * @param expected - Expected artifact bytes, digest, and optional receipt digest.
 * @param failures - Mutable hard-failure list.
 * @param missing - Mutable missing-evidence (`undecided`) list.
 * @returns Nothing; appends diagnostics in place.
 */
function assertRecoveredArtifact(
  label: string,
  step: StepObservation | undefined,
  expected: ExpectedArtifact,
  failures: string[],
  missing: string[],
): void {
  if (!isPlainRecord(step)) {
    failures.push(`${label} missing observation`);
    return;
  }
  if (!isValidHttpStatus(step.httpStatus) || step.httpStatus !== 200) {
    failures.push(`${label} expected HTTP 200, got ${String(step.httpStatus)}`);
  }
  validateHeaderMap(label, step.headers, failures);
  if (
    typeof step.bodyUtf8 !== "string" ||
    step.bodyUtf8 !== expected.artifactBodyUtf8 ||
    prefixedSha256(step.bodyUtf8) !== expected.artifactSha256
  ) {
    failures.push(`${label} artifact bytes mismatch`);
  }
  if (step.artifactSha256 === null || step.artifactSha256 === undefined) {
    failures.push(`${label} missing reported artifactSha256`);
  } else if (step.artifactSha256 !== expected.artifactSha256) {
    failures.push(
      `${label} reported artifactSha256 mismatch: got ${step.artifactSha256}, expected ${expected.artifactSha256}`,
    );
  }
  if (expected.receiptDigest !== undefined) {
    if (step.receiptDigest === null || step.receiptDigest === undefined) {
      missing.push(`${label} receiptDigest unobserved (null)`);
    } else if (step.receiptDigest !== expected.receiptDigest) {
      failures.push(
        `${label} receiptDigest mismatch: got ${step.receiptDigest}, expected ${expected.receiptDigest}`,
      );
    }
  }
}

/**
 * Evaluates a single case outcome from collected errors and missing-evidence markers.
 *
 * @param caseId - Case identifier.
 * @param tags - Requirement tags attached to the case.
 * @param failures - Hard mismatch diagnostics.
 * @param missingEvidence - Missing/unobserved evidence diagnostics (`undecided`).
 * @param flags - Auxiliary boolean flags for reporting.
 * @returns Graded `CaseEvaluationResult`.
 */
function finalizeCase(
  caseId: CaseEvaluationResult["caseId"],
  tags: RequirementTag[],
  failures: string[],
  missingEvidence: string[],
  flags: Record<string, boolean> = {},
): CaseEvaluationResult {
  if (failures.length > 0) {
    return {
      caseId,
      outcome: "fail",
      requirementTags: tags,
      diagnostics: [...failures, ...missingEvidence],
      flags,
    };
  }
  if (missingEvidence.length > 0) {
    return {
      caseId,
      outcome: "undecided",
      requirementTags: tags,
      diagnostics: missingEvidence,
      flags,
    };
  }
  return { caseId, outcome: "pass", requirementTags: tags, diagnostics: [], flags };
}

/**
 * Evaluates recorded observations against `V6-01` through `V6-06` without copying expected verdicts.
 *
 * @param pack - Validated vector pack.
 * @param observations - Recorded observations from simulation or an external implementation.
 * @returns Complete per-case evaluation report.
 */
export function evaluateRecordedRun(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
): SuiteEvaluationReport {
  const packErrors = validateVectorPack(pack);
  if (packErrors.length > 0) {
    throw new Error(`Invalid vector pack: ${packErrors.join("; ")}`);
  }

  if (!isPlainRecord(observations)) {
    throw new Error("Invalid recorded observations: expected a JSON object");
  }
  if (observations.schema !== "x402.payment-identifier.delivery-recovery.observations.v1") {
    throw new Error(`Unexpected observations schema: ${String(observations.schema)}`);
  }
  if (
    observations.executionMode !== "simulated-execution" &&
    observations.executionMode !== "external-replay"
  ) {
    throw new Error(`Invalid executionMode: ${String(observations.executionMode)}`);
  }
  if (!isPlainRecord(observations.implementation)) {
    throw new Error(
      "Invalid replay metadata: implementation object with non-empty name and revision is required",
    );
  }
  const implName = observations.implementation.name;
  const implRevision = observations.implementation.revision;
  if (typeof implName !== "string" || implName.trim().length === 0) {
    throw new Error("Invalid replay metadata: implementation.name must be a non-empty string");
  }
  if (typeof implRevision !== "string" || implRevision.trim().length === 0) {
    throw new Error("Invalid replay metadata: implementation.revision must be a non-empty string");
  }
  if (
    !isPlainRecord(observations.declaredProfiles) ||
    typeof observations.declaredProfiles.bindOptionalProfileFields !== "boolean"
  ) {
    throw new Error("declaredProfiles.bindOptionalProfileFields must be an explicit boolean");
  }
  if (!isPlainRecord(observations.cases)) {
    throw new Error("Invalid recorded observations: cases object is required");
  }

  const v602Profile = pack.profiles.v602.find(p => p.id === observations.declaredProfiles.v602);
  const v605Profile = pack.profiles.v605.find(p => p.id === observations.declaredProfiles.v605);
  const v606Profile = pack.profiles.v606.find(p => p.id === observations.declaredProfiles.v606);
  if (!v602Profile || !v605Profile || !v606Profile) {
    throw new Error(
      `Undeclared profile selection: ${JSON.stringify(observations.declaredProfiles)}`,
    );
  }

  const results: CaseEvaluationResult[] = [
    evaluateV601(pack, observations),
    evaluateV602(pack, observations, v602Profile),
    evaluateV603(pack, observations),
    evaluateV604(pack, observations),
    evaluateV605(pack, observations, v605Profile),
    evaluateV606(pack, observations, v606Profile),
  ];

  const counts = {
    pass: results.filter(r => r.outcome === "pass").length,
    fail: results.filter(r => r.outcome === "fail").length,
    undecided: results.filter(r => r.outcome === "undecided").length,
  };

  return {
    executionMode: observations.executionMode,
    implementation: {
      name: implName,
      revision: implRevision,
    },
    declaredProfiles: observations.declaredProfiles,
    overallPassed:
      counts.fail === 0 && counts.undecided === 0 && counts.pass === REQUIRED_CASE_IDS.length,
    counts,
    cases: results,
  };
}

/**
 * Evaluates `V6-01` (modeled dropped paid response + two exact retries).
 *
 * @param pack - Vector pack.
 * @param observations - Recorded run observations.
 * @returns Graded result for `V6-01`.
 */
function evaluateV601(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
): CaseEvaluationResult {
  const spec = pack.cases["V6-01"];
  const obs = observations.cases["V6-01"];
  const failures: string[] = [];
  const missing: string[] = [];
  if (!obs) {
    return finalizeCase("V6-01", spec.requirementTags, ["missing observations for V6-01"], []);
  }
  if (obs.initialResponseDropped !== true) {
    failures.push("initial paid response drop was not recorded");
  }
  if (obs.initialStoredArtifactSha256 !== spec.artifactSha256) {
    failures.push("initial stored artifact digest missing or mismatched");
  }
  if (obs.initialStoredReceiptDigest === null || obs.initialStoredReceiptDigest === undefined) {
    missing.push("initialStoredReceiptDigest unobserved (null)");
  } else if (obs.initialStoredReceiptDigest !== spec.receiptDigest) {
    failures.push("initial stored receipt digest mismatch");
  }
  if (!Array.isArray(obs.retries) || obs.retries.length !== 2) {
    failures.push(
      `expected 2 retry observations, got ${Array.isArray(obs.retries) ? obs.retries.length : 0}`,
    );
  } else {
    for (let i = 0; i < obs.retries.length; i++) {
      assertRecoveredArtifact(`V6-01 retry[${i}]`, obs.retries[i], spec, failures, missing);
    }
  }
  if (!isKnownCount(obs.totalSettlements)) {
    missing.push("totalSettlements unobserved (null)");
  } else if (obs.totalSettlements !== 1) {
    failures.push(`expected totalSettlements=1, got ${obs.totalSettlements}`);
  }
  if (!isKnownCount(obs.totalExecutions)) {
    missing.push("totalExecutions unobserved (null)");
  } else if (obs.totalExecutions !== 1) {
    failures.push(`expected totalExecutions=1, got ${obs.totalExecutions}`);
  }
  return finalizeCase("V6-01", spec.requirementTags, failures, missing);
}

/**
 * Evaluates `V6-02` (fresh authorization for unchanged request terms across declared profiles).
 *
 * @param pack - Vector pack.
 * @param observations - Recorded run observations.
 * @param profile - Declared `V6-02` profile (`strict-conflict` or `stored-answer`).
 * @returns Graded result for `V6-02`.
 */
function evaluateV602(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
  profile: V602ProfileSpec,
): CaseEvaluationResult {
  const spec = pack.cases["V6-02"];
  const obs = observations.cases["V6-02"];
  const failures: string[] = [];
  const missing: string[] = [];
  if (!obs) {
    return finalizeCase("V6-02", spec.requirementTags, ["missing observations for V6-02"], []);
  }
  if (!isKnownCount(obs.totalSettlements)) {
    missing.push("totalSettlements unobserved (null)");
  } else if (obs.totalSettlements !== 1) {
    failures.push(
      `fresh authorization caused unexpected settlement count: ${obs.totalSettlements}`,
    );
  }
  if (!isKnownCount(obs.totalExecutions)) {
    missing.push("totalExecutions unobserved (null)");
  } else if (obs.totalExecutions !== 1) {
    failures.push(`fresh authorization caused unexpected execution count: ${obs.totalExecutions}`);
  }
  if (profile.freshAuthReturnsOriginalAnswer) {
    if (
      !obs.freshAuthEntitled ||
      !isValidHttpStatus(obs.freshAuthEntitled.httpStatus) ||
      obs.freshAuthEntitled.httpStatus !== profile.freshAuthHttpStatus
    ) {
      failures.push(
        `V6-02 profile ${profile.id}: expected HTTP ${profile.freshAuthHttpStatus} on fresh auth, got ${String(obs.freshAuthEntitled?.httpStatus)}`,
      );
    }
    assertRecoveredArtifact(
      "V6-02 freshAuthEntitled",
      obs.freshAuthEntitled,
      spec,
      failures,
      missing,
    );
  } else {
    assertDenialNonDisclosure(
      "V6-02 freshAuthEntitled",
      obs.freshAuthEntitled,
      {
        artifactBodyUtf8: spec.artifactBodyUtf8,
        artifactSha256: spec.artifactSha256,
        receiptDigest: spec.receiptDigest,
      },
      { mode: "conflict-refusal", requiredStatus: profile.freshAuthHttpStatus },
      failures,
      missing,
    );
  }

  assertDenialNonDisclosure(
    "V6-02 freshAuthUnauthorized",
    obs.freshAuthUnauthorized,
    {
      artifactBodyUtf8: spec.artifactBodyUtf8,
      artifactSha256: spec.artifactSha256,
      receiptDigest: spec.receiptDigest,
      ownerCallerId: spec.initial.caller.callerId,
    },
    { mode: "authorization-denial" },
    failures,
    missing,
  );
  assertRecoveredArtifact("V6-02 originalRetry", obs.originalRetry, spec, failures, missing);

  return finalizeCase("V6-02", spec.requirementTags, failures, missing, {
    proposedStoredAnswerComparison: profile.proposedComparison,
  });
}

/**
 * Evaluates `V6-03` (changed raw body including caller-supplied stale digest).
 *
 * @param pack - Vector pack.
 * @param observations - Recorded run observations.
 * @returns Graded result for `V6-03`.
 */
function evaluateV603(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
): CaseEvaluationResult {
  const spec = pack.cases["V6-03"];
  const obs = observations.cases["V6-03"];
  const failures: string[] = [];
  const missing: string[] = [];
  if (!obs) {
    return finalizeCase("V6-03", spec.requirementTags, ["missing observations for V6-03"], []);
  }
  const expectedOrigDigest = computeRequestBinding(
    spec.initial.binding,
    observations.declaredProfiles.bindOptionalProfileFields,
  ).digest;
  const activeSpoofedDigest = observations.declaredProfiles.bindOptionalProfileFields
    ? spec.changedBodyWithSpoofedDigest.suppliedRequestDigest
    : spec.changedBodyWithSpoofedDigest.suppliedRequestDigestRequiredOnly;
  if (activeSpoofedDigest !== expectedOrigDigest) {
    failures.push(
      "V6-03 stale suppliedRequestDigest does not match original terms for selected profile",
    );
  }

  assertDenialNonDisclosure(
    "V6-03 changedBodyWithSpoofedDigest",
    obs.changedBodyWithSpoofedDigest,
    {
      artifactBodyUtf8: spec.artifactBodyUtf8,
      artifactSha256: spec.artifactSha256,
      receiptDigest: spec.receiptDigest,
    },
    { mode: "conflict-refusal", requiredStatus: 409 },
    failures,
    missing,
  );
  assertDenialNonDisclosure(
    "V6-03 changedBodyWithFreshAuth",
    obs.changedBodyWithFreshAuth,
    {
      artifactBodyUtf8: spec.artifactBodyUtf8,
      artifactSha256: spec.artifactSha256,
      receiptDigest: spec.receiptDigest,
    },
    { mode: "conflict-refusal", requiredStatus: 409 },
    failures,
    missing,
  );
  if (obs.storedDigestAfterMismatch === null || obs.storedDigestAfterMismatch === undefined) {
    missing.push("storedDigestAfterMismatch unobserved (null)");
  } else if (obs.storedDigestAfterMismatch !== expectedOrigDigest) {
    failures.push("original stored request binding was mutated after conflict");
  }
  assertRecoveredArtifact(
    "V6-03 originalRecoveryRetry",
    obs.originalRecoveryRetry,
    spec,
    failures,
    missing,
  );

  if (!isKnownCount(obs.totalSettlements)) {
    missing.push("totalSettlements unobserved (null)");
  } else if (obs.totalSettlements !== 1) {
    failures.push(`changed-body retry altered settlements: ${obs.totalSettlements}`);
  }
  if (!isKnownCount(obs.totalExecutions)) {
    missing.push("totalExecutions unobserved (null)");
  } else if (obs.totalExecutions !== 1) {
    failures.push(`changed-body retry altered executions: ${obs.totalExecutions}`);
  }
  return finalizeCase("V6-03", spec.requirementTags, failures, missing);
}

/**
 * Evaluates `V6-04` (canonical equivalence positive control + independent single-field mutations).
 *
 * @param pack - Vector pack.
 * @param observations - Recorded run observations.
 * @returns Graded result for `V6-04`.
 */
function evaluateV604(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
): CaseEvaluationResult {
  const spec = pack.cases["V6-04"];
  const obs = observations.cases["V6-04"];
  const failures: string[] = [];
  const missing: string[] = [];
  if (!obs) {
    return finalizeCase("V6-04", spec.requirementTags, ["missing observations for V6-04"], []);
  }
  assertRecoveredArtifact(
    "V6-04 equivalentReplay",
    obs.equivalentReplay,
    { artifactBodyUtf8: spec.artifactBodyUtf8, artifactSha256: spec.artifactSha256 },
    failures,
    missing,
  );

  const expectedFields = observations.declaredProfiles.bindOptionalProfileFields
    ? ALL_BINDING_FIELDS
    : REQUIRED_V604_FIELDS;
  const checkedFields = new Set<keyof RequestBindingInput>();

  for (const m of spec.mutations) {
    if (m.optionalProfileField && !observations.declaredProfiles.bindOptionalProfileFields) {
      continue;
    }
    checkedFields.add(m.mutatedField);
    const mObs = obs.mutations?.[m.id];
    if (!mObs) {
      failures.push(`V6-04 missing mutation observation for ${m.id} (${m.mutatedField})`);
      continue;
    }
    assertDenialNonDisclosure(
      `V6-04 mutation[${m.id}] (${m.mutatedField})`,
      mObs,
      { artifactBodyUtf8: spec.artifactBodyUtf8, artifactSha256: spec.artifactSha256 },
      { mode: "conflict-refusal", requiredStatus: 409 },
      failures,
      missing,
    );
  }
  for (const field of expectedFields) {
    if (!checkedFields.has(field)) {
      failures.push(`V6-04 did not evaluate required mutation field: ${field}`);
    }
  }
  if (!isKnownCount(obs.totalSettlements)) {
    missing.push("totalSettlements unobserved (null)");
  } else if (obs.totalSettlements !== 1) {
    failures.push(`V6-04 mutations altered settlements: ${obs.totalSettlements}`);
  }
  if (!isKnownCount(obs.totalExecutions)) {
    missing.push("totalExecutions unobserved (null)");
  } else if (obs.totalExecutions !== 1) {
    failures.push(`V6-04 mutations altered executions: ${obs.totalExecutions}`);
  }
  return finalizeCase("V6-04", spec.requirementTags, failures, missing);
}

/**
 * Evaluates `V6-05` (same authorization under another identifier + separate authorized step).
 *
 * @param pack - Vector pack.
 * @param observations - Recorded run observations.
 * @param profile - Declared `V6-05` reuse profile.
 * @returns Graded result for `V6-05`.
 */
function evaluateV605(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
  profile: V605ProfileSpec,
): CaseEvaluationResult {
  const spec = pack.cases["V6-05"];
  const obs = observations.cases["V6-05"];
  const failures: string[] = [];
  const missing: string[] = [];
  if (!obs) {
    return finalizeCase("V6-05", spec.requirementTags, ["missing observations for V6-05"], []);
  }
  if (!isKnownCount(obs.additionalOriginalSettlements)) {
    missing.push("additionalOriginalSettlements unobserved (null)");
  } else if (obs.additionalOriginalSettlements !== 0) {
    failures.push(
      `reused authorization triggered ${obs.additionalOriginalSettlements} additional settlement(s)`,
    );
  }
  if (!isKnownCount(obs.separateStepSettlements)) {
    missing.push("separateStepSettlements unobserved (null)");
  } else if (obs.separateStepSettlements !== 1) {
    failures.push(
      `legitimate separate step expected 1 settlement, got ${obs.separateStepSettlements}`,
    );
  }

  const checkBranch = (
    label: string,
    actual: StepObservation | undefined,
    exp: V605TimingExpectation,
  ): void => {
    if (!isPlainRecord(actual) || !isValidHttpStatus(actual.httpStatus)) {
      failures.push(`${label} missing or invalid observation`);
      return;
    }
    validateHeaderMap(label, actual.headers, failures);
    if (actual.httpStatus !== exp.httpStatus) {
      failures.push(`${label} expected HTTP ${exp.httpStatus}, got ${actual.httpStatus}`);
    }
    if (actual.code !== exp.reasonCode) {
      failures.push(`${label} expected reason ${exp.reasonCode}, got ${actual.code}`);
    }
    if (actual.noRepayHint !== exp.noRepayHint) {
      failures.push(`${label} noRepayHint mismatch: got ${String(actual.noRepayHint)}`);
    }
    if (actual.newChallengeIssued !== exp.newChallengeIssued) {
      failures.push(
        `${label} newChallengeIssued mismatch: got ${String(actual.newChallengeIssued)}`,
      );
    }
    if (actual.httpStatus === 409 && actual.newChallengeIssued === true) {
      failures.push(`${label} contradictory fresh challenge issued alongside HTTP 409`);
    }
  };

  checkBranch("V6-05 pending-reuse", obs.reusedWhilePending, profile.pending);
  checkBranch("V6-05 settled-reuse", obs.reusedAfterSettled, profile.settled);

  if (!isPlainRecord(obs.legitimateSeparateStep) || obs.legitimateSeparateStep.httpStatus !== 200) {
    failures.push(
      `V6-05 legitimate separate step expected HTTP 200, got ${String(obs.legitimateSeparateStep?.httpStatus)}`,
    );
  } else {
    validateHeaderMap("V6-05 legitimateSeparateStep", obs.legitimateSeparateStep.headers, failures);
  }

  const ambiguousFreshSigningRisk =
    (obs.reusedWhilePending?.httpStatus === 402 && obs.reusedWhilePending.noRepayHint !== true) ||
    (obs.reusedAfterSettled?.httpStatus === 402 && obs.reusedAfterSettled.noRepayHint !== true);

  if (
    ambiguousFreshSigningRisk !==
    (profile.pending.ambiguousFreshSigningRisk || profile.settled.ambiguousFreshSigningRisk)
  ) {
    failures.push("ambiguousFreshSigningRisk classification diverged from declared profile");
  }

  return finalizeCase("V6-05", spec.requirementTags, failures, missing, {
    zeroAdditionalOriginalSettlements: obs.additionalOriginalSettlements === 0,
    ambiguousFreshSigningRisk,
  });
}

/**
 * Evaluates `V6-06` (buyer entitlement isolation and declared opaque 404 parity).
 *
 * @param pack - Vector pack.
 * @param observations - Recorded run observations.
 * @param profile - Declared `V6-06` entitlement denial profile.
 * @returns Graded result for `V6-06`.
 */
function evaluateV606(
  pack: DeliveryRecoveryVectorPack,
  observations: RecordedRunObservations,
  profile: V606ProfileSpec,
): CaseEvaluationResult {
  const spec = pack.cases["V6-06"];
  const obs = observations.cases["V6-06"];
  const failures: string[] = [];
  const missing: string[] = [];
  if (!obs) {
    return finalizeCase("V6-06", spec.requirementTags, ["missing observations for V6-06"], []);
  }
  assertRecoveredArtifact("V6-06 entitledRecovery", obs.entitledRecovery, spec, failures, missing);

  const probeResults: Array<{ probeId: string; step: StepObservation }> = [];
  let allProbesComparable = true;
  for (const requiredId of REQUIRED_V606_PROBES) {
    const step = obs.unauthorizedProbes?.[requiredId];
    if (!step) {
      failures.push(`V6-06 missing required unauthorized probe observation: ${requiredId}`);
      allProbesComparable = false;
      continue;
    }
    const probeComparable = assertDenialNonDisclosure(
      `V6-06 unauthorizedProbe[${requiredId}]`,
      step,
      {
        artifactBodyUtf8: spec.artifactBodyUtf8,
        artifactSha256: spec.artifactSha256,
        receiptDigest: spec.receiptDigest,
        ownerCallerId: spec.initial.caller.callerId,
        settledTxHash: spec.settledTxHash,
      },
      {
        mode: "authorization-denial",
        requiredStatus: profile.opaque404Declared ? 404 : undefined,
      },
      failures,
      missing,
    );
    if (!probeComparable) {
      allProbesComparable = false;
    }
    probeResults.push({ probeId: requiredId, step });
  }

  let opaque404ParityChecked = false;
  if (
    profile.opaque404Declared &&
    probeResults.length === REQUIRED_V606_PROBES.length &&
    allProbesComparable
  ) {
    opaque404ParityChecked = true;
    const baseline = probeResults[0].step;
    const baselineHeaders = canonicalHeaders(baseline.headers);
    for (const { probeId, step } of probeResults) {
      if (
        step.bodyUtf8 !== baseline.bodyUtf8 ||
        canonicalHeaders(step.headers) !== baselineHeaders
      ) {
        failures.push(`V6-06 opaque-404 parity mismatch on probe ${probeId}`);
      }
    }
  }

  if (!isKnownCount(obs.totalSettlements)) {
    missing.push("totalSettlements unobserved (null)");
  } else if (obs.totalSettlements !== 1) {
    failures.push(`V6-06 probes altered settlements: ${obs.totalSettlements}`);
  }
  if (!isKnownCount(obs.totalExecutions)) {
    missing.push("totalExecutions unobserved (null)");
  } else if (obs.totalExecutions !== 1) {
    failures.push(`V6-06 probes altered executions: ${obs.totalExecutions}`);
  }

  return finalizeCase("V6-06", spec.requirementTags, failures, missing, {
    opaque404ParityChecked,
  });
}

interface StoredRecord {
  paymentId: string;
  bindingDigest: string;
  authorizationDigest: string;
  caller: CallerContext;
  artifactBodyUtf8: string;
  artifactSha256: string;
  receiptDigest: string;
}

/**
 * In-memory reference simulator for synthetic offline execution of `V6-01`–`V6-06`.
 * Behavior is implemented directly without reading grading expectations from the vector pack.
 */
class ReferenceResourceServer {
  private readonly records = new Map<string, StoredRecord>();
  private readonly authState = new Map<
    string,
    { state: "pending" | "settled"; paymentId: string }
  >();
  private settlements = 0;
  private executions = 0;

  /**
   * Creates an in-memory reference server configured with the requested declared profile IDs.
   *
   * @param declared - Declared profile selection for this synthetic simulation.
   */
  constructor(private readonly declared: DeclaredProfileSelection) {}

  /**
   * Returns current total settlement count.
   *
   * @returns Number of settled payments executed by this server.
   */
  get totalSettlements(): number {
    return this.settlements;
  }

  /**
   * Returns current total handler execution count.
   *
   * @returns Number of resource handler executions performed by this server.
   */
  get totalExecutions(): number {
    return this.executions;
  }

  /**
   * Marks an authorization as pending settlement to model `V6-05` pre-settlement reuse.
   *
   * @param authDigest - Authorization digest currently in flight.
   * @param paymentId - Original payment identifier holding the authorization.
   */
  markAuthorizationPending(authDigest: string, paymentId: string): void {
    this.authState.set(authDigest, { state: "pending", paymentId });
  }

  /**
   * Returns the stored canonical request-binding digest for a payment identifier, if any.
   *
   * @param paymentId - Payment identifier to inspect.
   * @returns Stored request-binding digest or `null`.
   */
  getStoredDigest(paymentId: string): string | null {
    return this.records.get(paymentId)?.bindingDigest ?? null;
  }

  /**
   * Returns the stored record for a payment identifier, if any.
   *
   * @param paymentId - Payment identifier to inspect.
   * @returns Stored record or `undefined`.
   */
  getStoredRecord(paymentId: string): StoredRecord | undefined {
    return this.records.get(paymentId);
  }

  /**
   * Handles a synthetic paid or recovery request using `@x402/extensions/payment-identifier`.
   *
   * @param req - Synthetic request input.
   * @param artifactBodyUtf8 - Deterministic artifact body produced on first settlement.
   * @param receiptDigest - Deterministic receipt digest produced on first settlement.
   * @returns Observed HTTP step outcome.
   */
  handle(req: SyntheticRequest, artifactBodyUtf8: string, receiptDigest: string): StepObservation {
    if (req.txHashOnlyProbe && req.caller.callerRole === "unauthenticated") {
      return this.denyUnauthorized();
    }

    const payload = buildPaymentPayload(req);
    const validation = validatePaymentIdentifier(payload.extensions?.[PAYMENT_IDENTIFIER]);
    const paymentId = extractPaymentIdentifier(payload, true);
    if (!validation.valid || !paymentId) {
      return {
        httpStatus: 400,
        code: "invalid_payment_identifier",
        bodyUtf8: JSON.stringify({ error: "invalid_payment_identifier" }),
        headers: { "content-type": "application/json" },
        artifactSha256: null,
        receiptDigest: null,
      };
    }

    const incomingDigest = computeRequestBinding(
      req.binding,
      this.declared.bindOptionalProfileFields,
    ).digest;
    const existing = this.records.get(paymentId);

    if (existing) {
      if (!this.isEntitledCaller(existing.caller, req.caller)) {
        return this.denyUnauthorized();
      }
      if (existing.bindingDigest !== incomingDigest) {
        return {
          httpStatus: 409,
          code: "request_mismatch",
          bodyUtf8: JSON.stringify({ error: "request_mismatch" }),
          headers: { "content-type": "application/json" },
          artifactSha256: null,
          receiptDigest: null,
          storedBindingDigest: existing.bindingDigest,
        };
      }
      if (existing.authorizationDigest !== req.authorizationDigest) {
        if (this.declared.v602 === "strict-conflict") {
          return {
            httpStatus: 409,
            code: "payment_identifier_conflict",
            bodyUtf8: JSON.stringify({ error: "payment_identifier_conflict" }),
            headers: { "content-type": "application/json" },
            artifactSha256: null,
            receiptDigest: null,
          };
        }
        return {
          httpStatus: 200,
          code: "stored_answer",
          bodyUtf8: existing.artifactBodyUtf8,
          headers: { "content-type": "application/json" },
          artifactSha256: existing.artifactSha256,
          receiptDigest: existing.receiptDigest,
        };
      }
      return {
        httpStatus: 200,
        code: "stored_answer",
        bodyUtf8: existing.artifactBodyUtf8,
        headers: { "content-type": "application/json" },
        artifactSha256: existing.artifactSha256,
        receiptDigest: existing.receiptDigest,
      };
    }

    if (req.isRecoveryProbe) {
      return this.denyUnauthorized();
    }

    const authSeen = this.authState.get(req.authorizationDigest);
    if (authSeen && authSeen.paymentId !== paymentId) {
      return this.buildAuthReuseResponse(authSeen.state);
    }

    this.settlements += 1;
    this.executions += 1;
    const artifactSha256 = prefixedSha256(artifactBodyUtf8);
    this.records.set(paymentId, {
      paymentId,
      bindingDigest: incomingDigest,
      authorizationDigest: req.authorizationDigest,
      caller: req.caller,
      artifactBodyUtf8,
      artifactSha256,
      receiptDigest,
    });
    this.authState.set(req.authorizationDigest, { state: "settled", paymentId });

    return {
      httpStatus: 200,
      code: "ok",
      bodyUtf8: artifactBodyUtf8,
      headers: { "content-type": "application/json" },
      artifactSha256,
      receiptDigest,
    };
  }

  /**
   * Emits the simulated server's independent authorization-reuse response without reading pack expectations.
   *
   * @param timing - Whether the original authorization is `pending` or `settled`.
   * @returns Observed refusal step with status, reason, challenge, and repay-hint metadata.
   */
  private buildAuthReuseResponse(timing: "pending" | "settled"): StepObservation {
    if (timing === "pending") {
      return {
        httpStatus: 409,
        code: "payment_in_use",
        bodyUtf8: JSON.stringify({ error: "payment_in_use" }),
        headers: { "content-type": "application/json" },
        artifactSha256: null,
        receiptDigest: null,
        noRepayHint: true,
        newChallengeIssued: false,
      };
    }
    if (this.declared.v605 === "conflict-409-dual-timing") {
      return {
        httpStatus: 409,
        code: "payment_already_used",
        bodyUtf8: JSON.stringify({ error: "payment_already_used" }),
        headers: { "content-type": "application/json" },
        artifactSha256: null,
        receiptDigest: null,
        noRepayHint: true,
        newChallengeIssued: false,
      };
    }
    if (this.declared.v605 === "challenge-402-with-no-repay-hint") {
      return {
        httpStatus: 402,
        code: "authorization_already_used",
        bodyUtf8: JSON.stringify({ error: "authorization_already_used", doNotAutoRepay: true }),
        headers: { "content-type": "application/json" },
        artifactSha256: null,
        receiptDigest: null,
        noRepayHint: true,
        newChallengeIssued: false,
      };
    }
    return {
      httpStatus: 402,
      code: "authorization_already_used",
      bodyUtf8: JSON.stringify({ error: "authorization_already_used" }),
      headers: { "content-type": "application/json" },
      artifactSha256: null,
      receiptDigest: null,
      noRepayHint: false,
      newChallengeIssued: true,
    };
  }

  /**
   * Checks complete buyer, tenant, merchant, and operation scope equality.
   *
   * @param owner - Stored order owner context.
   * @param caller - Incoming caller context.
   * @returns True only when all four bound scope fields match explicitly.
   */
  private isEntitledCaller(owner: CallerContext, caller: CallerContext): boolean {
    return (
      caller.callerRole === "buyer" &&
      caller.callerId === owner.callerId &&
      caller.tenantScope === owner.tenantScope &&
      caller.merchantScope === owner.merchantScope &&
      caller.operationId === owner.operationId
    );
  }

  /**
   * Produces a denial response following the declared `V6-06` profile.
   *
   * @returns Opaque `404` or non-opaque `403` denial observation without disclosing order data.
   */
  private denyUnauthorized(): StepObservation {
    if (this.declared.v606 === "opaque-404") {
      return {
        httpStatus: 404,
        code: "recovery_not_found",
        bodyUtf8: JSON.stringify({ error: "recovery_not_found" }),
        headers: { "content-type": "application/json" },
        artifactSha256: null,
        receiptDigest: null,
      };
    }
    return {
      httpStatus: 403,
      code: "forbidden",
      bodyUtf8: JSON.stringify({ error: "forbidden" }),
      headers: { "content-type": "application/json" },
      artifactSha256: null,
      receiptDigest: null,
    };
  }
}

/**
 * Executes the offline in-memory reference simulation across all six cases (`V6-01`–`V6-06`).
 *
 * @param pack - Vector pack to execute.
 * @param declared - Declared profile selection.
 * @returns Recorded synthetic observations ready for `evaluateRecordedRun`.
 */
export function runReferenceSimulation(
  pack: DeliveryRecoveryVectorPack,
  declared: DeclaredProfileSelection,
): RecordedRunObservations {
  const s1 = new ReferenceResourceServer(declared);
  const c1 = pack.cases["V6-01"];
  // Modeled in-memory storage and simulated response loss before issuing exact retries.
  const initialStored = s1.handle(c1.initial, c1.artifactBodyUtf8, c1.receiptDigest);
  const storedBeforeDrop = c1.initial.paymentId
    ? s1.getStoredRecord(c1.initial.paymentId)
    : undefined;
  const droppedAfterStorage = initialStored.httpStatus === 200 && storedBeforeDrop !== undefined;
  const c1Retries = c1.retries.map(r => s1.handle(r, c1.artifactBodyUtf8, c1.receiptDigest));

  const s2 = new ReferenceResourceServer(declared);
  const c2 = pack.cases["V6-02"];
  s2.handle(c2.initial, c2.artifactBodyUtf8, c2.receiptDigest);
  const c2Entitled = s2.handle(c2.freshAuthEntitled, c2.artifactBodyUtf8, c2.receiptDigest);
  const c2Unauth = s2.handle(c2.freshAuthUnauthorized, c2.artifactBodyUtf8, c2.receiptDigest);
  const c2Orig = s2.handle(c2.originalRetry, c2.artifactBodyUtf8, c2.receiptDigest);

  const s3 = new ReferenceResourceServer(declared);
  const c3 = pack.cases["V6-03"];
  s3.handle(c3.initial, c3.artifactBodyUtf8, c3.receiptDigest);
  const c3Spoof = s3.handle(c3.changedBodyWithSpoofedDigest, c3.artifactBodyUtf8, c3.receiptDigest);
  const c3Fresh = s3.handle(c3.changedBodyWithFreshAuth, c3.artifactBodyUtf8, c3.receiptDigest);
  const c3Orig = s3.handle(c3.originalRecoveryRetry, c3.artifactBodyUtf8, c3.receiptDigest);

  const s4 = new ReferenceResourceServer(declared);
  const c4 = pack.cases["V6-04"];
  const c4Receipt = prefixedSha256("receipt:v6-04");
  const c4BaseReq: SyntheticRequest = {
    label: "v6-04-base",
    caller: c4.caller,
    paymentId: c4.paymentId,
    authorizationDigest: c4.authorizationDigest,
    binding: c4.baseBinding,
    requirementTag: "existing_spec",
  };
  s4.handle(c4BaseReq, c4.artifactBodyUtf8, c4Receipt);
  const c4Equiv = s4.handle(
    { ...c4BaseReq, label: "v6-04-equivalent", binding: c4.canonicalEquivalentBinding },
    c4.artifactBodyUtf8,
    c4Receipt,
  );
  const c4Mutations: Record<string, StepObservation> = {};
  for (const m of c4.mutations) {
    c4Mutations[m.id] = s4.handle(
      { ...c4BaseReq, label: m.id, binding: m.binding },
      c4.artifactBodyUtf8,
      c4Receipt,
    );
  }

  const s5 = new ReferenceResourceServer(declared);
  const c5 = pack.cases["V6-05"];
  const c5Art = '{"step":"ok"}';
  s5.markAuthorizationPending(c5.initial.authorizationDigest, c5.initial.paymentId!);
  const beforePendingReuse = s5.totalSettlements;
  const c5Pending = s5.handle(c5.reusedAuthWhilePending, c5Art, prefixedSha256("receipt:v6-05-p"));
  const pendingReuseDelta = s5.totalSettlements - beforePendingReuse;
  s5.handle(c5.initial, c5Art, prefixedSha256("receipt:v6-05-orig"));
  const beforeSettledReuse = s5.totalSettlements;
  const c5Settled = s5.handle(c5.reusedAuthAfterSettled, c5Art, prefixedSha256("receipt:v6-05-s"));
  const settledReuseDelta = s5.totalSettlements - beforeSettledReuse;
  const beforeSeparateStep = s5.totalSettlements;
  const c5Step2 = s5.handle(c5.legitimateSeparateStep, c5Art, prefixedSha256("receipt:v6-05-2"));
  const separateStepDelta = s5.totalSettlements - beforeSeparateStep;

  const s6 = new ReferenceResourceServer(declared);
  const c6 = pack.cases["V6-06"];
  s6.handle(c6.initial, c6.artifactBodyUtf8, c6.receiptDigest);
  const c6Entitled = s6.handle(c6.entitledRecovery, c6.artifactBodyUtf8, c6.receiptDigest);
  const c6Probes: Record<string, StepObservation> = {};
  for (const probe of c6.unauthorizedProbes) {
    c6Probes[probe.probeId] = s6.handle(probe.request, c6.artifactBodyUtf8, c6.receiptDigest);
  }

  return {
    schema: "x402.payment-identifier.delivery-recovery.observations.v1",
    executionMode: "simulated-execution",
    implementation: {
      name: "x402-extensions-reference-simulator",
      revision: "local-test-harness",
    },
    declaredProfiles: structuredClone(declared),
    cases: {
      "V6-01": {
        initialStoredArtifactSha256: storedBeforeDrop?.artifactSha256 ?? null,
        initialStoredReceiptDigest: storedBeforeDrop?.receiptDigest ?? null,
        initialResponseDropped: droppedAfterStorage,
        retries: c1Retries,
        totalSettlements: s1.totalSettlements,
        totalExecutions: s1.totalExecutions,
      },
      "V6-02": {
        freshAuthEntitled: c2Entitled,
        freshAuthUnauthorized: c2Unauth,
        originalRetry: c2Orig,
        totalSettlements: s2.totalSettlements,
        totalExecutions: s2.totalExecutions,
      },
      "V6-03": {
        changedBodyWithSpoofedDigest: c3Spoof,
        changedBodyWithFreshAuth: c3Fresh,
        originalRecoveryRetry: c3Orig,
        storedDigestAfterMismatch: s3.getStoredDigest(c3.initial.paymentId!),
        totalSettlements: s3.totalSettlements,
        totalExecutions: s3.totalExecutions,
      },
      "V6-04": {
        equivalentReplay: c4Equiv,
        mutations: c4Mutations,
        totalSettlements: s4.totalSettlements,
        totalExecutions: s4.totalExecutions,
      },
      "V6-05": {
        reusedWhilePending: c5Pending,
        reusedAfterSettled: c5Settled,
        legitimateSeparateStep: c5Step2,
        additionalOriginalSettlements: pendingReuseDelta + settledReuseDelta,
        separateStepSettlements: separateStepDelta,
      },
      "V6-06": {
        entitledRecovery: c6Entitled,
        unauthorizedProbes: c6Probes,
        totalSettlements: s6.totalSettlements,
        totalExecutions: s6.totalExecutions,
      },
    },
  };
}

/**
 * Executes an external or simulated `DeliveryRecoveryAdapter` and verifies profile fidelity before grading.
 *
 * @param pack - Vector pack to execute.
 * @param adapter - Implementation adapter returning recorded observations.
 * @param declared - Requested declared profile selection (snapshotted before invocation).
 * @returns Evaluated suite report.
 */
export function runAdapter(
  pack: DeliveryRecoveryVectorPack,
  adapter: DeliveryRecoveryAdapter,
  declared: DeclaredProfileSelection,
): SuiteEvaluationReport {
  if (typeof declared.bindOptionalProfileFields !== "boolean") {
    throw new Error("requested declaredProfiles.bindOptionalProfileFields must be a boolean");
  }
  const requested = structuredClone(declared);
  const observations = adapter.execute(structuredClone(pack), structuredClone(requested));
  if (!isDeepStrictEqual(observations.declaredProfiles, requested)) {
    throw new Error(
      `Adapter returned mismatched declaredProfiles: expected ${JSON.stringify(requested)}, got ${JSON.stringify(observations.declaredProfiles)}`,
    );
  }
  return evaluateRecordedRun(pack, observations);
}
