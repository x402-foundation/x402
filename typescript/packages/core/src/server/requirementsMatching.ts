import type { PaymentRequirementsV2 } from "../types/payments";
import { deepEqual, toComparableArray } from "../utils";

/**
 * Normalizes an extension declaration or echo to its comparable `info` payload.
 *
 * @param value - Extension value that may wrap its payload under `info`.
 * @returns The nested `info` value when present; otherwise `value` unchanged.
 */
export function getExtensionInfo(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.prototype.hasOwnProperty.call(value, "info")
  ) {
    return (value as Record<string, unknown>).info;
  }
  return value;
}

/**
 * Returns whether client-echoed server-owned fields match the server advertisement.
 * When the server did not declare the extension, `advertised` is treated as empty
 * so clients cannot invent fields such as builder-code `a`.
 *
 * @param advertised - Extension info advertised by the server, if any.
 * @param echoed - Extension info echoed back by the client.
 * @param serverOwnedFields - Field names the client must not invent.
 * @returns True when every echoed server-owned field matches the advertisement.
 */
export function serverOwnedInfoFieldsMatch(
  advertised: unknown,
  echoed: unknown,
  serverOwnedFields: ReadonlySet<string>,
): boolean {
  if (echoed === null || typeof echoed !== "object" || Array.isArray(echoed)) {
    return true;
  }

  const echoedRecord = echoed as Record<string, unknown>;
  const advertisedRecord =
    advertised !== null && typeof advertised === "object" && !Array.isArray(advertised)
      ? (advertised as Record<string, unknown>)
      : {};

  for (const field of serverOwnedFields) {
    if (!Object.prototype.hasOwnProperty.call(echoedRecord, field)) {
      continue;
    }
    const echoedValue = echoedRecord[field];
    if (echoedValue === undefined) {
      continue;
    }
    if (
      !Object.prototype.hasOwnProperty.call(advertisedRecord, field) ||
      !deepEqual(advertisedRecord[field], echoedValue)
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Returns a copy of an object without the named dynamic fields.
 *
 * @param value - Object to filter (extension info or payment-requirements extra).
 * @param fields - Field names regenerated per response that must not be compared.
 * @returns The value unchanged when no fields apply; otherwise a copy without them.
 */
export function omitFields(value: unknown, fields?: string[]): unknown {
  if (!fields || fields.length === 0) {
    return value;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const copy = { ...(value as Record<string, unknown>) };
  for (const field of fields) {
    delete copy[field];
  }
  return copy;
}

/**
 * Returns whether a client-echoed extension payload preserves the server advertisement.
 * Fields listed in `additiveFields` (e.g. builder-code `s`) allow the echo to add array
 * entries; every other array field must match exactly via `deepEqual`, same as the
 * exact-match arrays required when matching a client's selected `extra` fields.
 *
 * @param advertised - Extension info advertised by the server.
 * @param echoed - Extension info echoed back by the client.
 * @param additiveFields - Field names whose array values may be extended by the echo.
 * @param maxLengths - Combined-length caps for additive fields, keyed by field name.
 * @returns True when `echoed` contains every field from `advertised`.
 */
export function extensionInfoMatchesAdvertised(
  advertised: unknown,
  echoed: unknown,
  additiveFields?: ReadonlySet<string>,
  maxLengths?: Record<string, number>,
): boolean {
  return objectContainsSubset(advertised, echoed, additiveFields, maxLengths);
}

/**
 * Returns whether a client-selected requirement satisfies a server-advertised requirement.
 *
 * Core payment terms and all server-declared `extra` fields must match exactly,
 * but clients may include additive scheme-specific metadata under `accepted.extra`.
 * Fields listed in `dynamicExtraFields` are excluded from the extra comparison.
 *
 * @param required - Server-advertised payment requirement.
 * @param accepted - Client-selected payment requirement from the payment payload.
 * @param dynamicExtraFields - Scheme-declared `extra` keys regenerated per PaymentRequired.
 * @returns True when `accepted` preserves every server-declared requirement.
 */
export function paymentRequirementsMatchAccepted(
  required: PaymentRequirementsV2,
  accepted: PaymentRequirementsV2,
  dynamicExtraFields?: string[],
): boolean {
  const { extra: requiredExtra, ...requiredCore } = required;
  const { extra: acceptedExtra, ...acceptedCore } = accepted;

  if (!deepEqual(requiredCore, acceptedCore)) {
    return false;
  }

  if (requiredExtra === undefined) {
    return true;
  }

  return objectContainsSubset(
    omitFields(requiredExtra, dynamicExtraFields),
    omitFields(acceptedExtra, dynamicExtraFields),
  );
}

/**
 * Recursively checks that `actual` contains every field and value from `expected`.
 * Object values may contain additional fields. Primitives must match exactly.
 *
 * @param expected - Required subset.
 * @param actual - Candidate object.
 * @param additiveFields - Field names whose array values may be extended by `actual`.
 * @param maxLengths - Combined-length caps for additive fields, keyed by field name.
 * @param fieldKey - Name of the field being compared at this recursion level, used to
 *   test membership in `additiveFields`; undefined at the root call.
 * @returns True when `actual` contains `expected`.
 */
function objectContainsSubset(
  expected: unknown,
  actual: unknown,
  additiveFields?: ReadonlySet<string>,
  maxLengths?: Record<string, number>,
  fieldKey?: string,
): boolean {
  if (
    fieldKey !== undefined &&
    additiveFields?.has(fieldKey) &&
    (Array.isArray(expected) || Array.isArray(actual))
  ) {
    const expectedArray = toComparableArray(expected);
    const actualArray = toComparableArray(actual);
    if (!expectedArray || !actualArray) {
      return false;
    }
    const maxLength = maxLengths?.[fieldKey];
    if (maxLength !== undefined && actualArray.length > maxLength) {
      return false;
    }
    return expectedArray.every(expItem => actualArray.some(actItem => deepEqual(expItem, actItem)));
  }

  if (expected === null || typeof expected !== "object" || Array.isArray(expected)) {
    return deepEqual(expected, actual);
  }

  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) {
    return false;
  }

  const actualRecord = actual as Record<string, unknown>;
  return Object.entries(expected as Record<string, unknown>).every(([key, value]) => {
    const hasActualKey = Object.prototype.hasOwnProperty.call(actualRecord, key);
    if (!hasActualKey) {
      return value === undefined;
    }
    return objectContainsSubset(value, actualRecord[key], additiveFields, maxLengths, key);
  });
}
