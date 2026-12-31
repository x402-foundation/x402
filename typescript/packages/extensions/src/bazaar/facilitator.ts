/**
 * Facilitator functions for validating and extracting Bazaar discovery extensions
 *
 * These functions help facilitators validate extension data against schemas
 * and extract the discovery information for cataloging in the Bazaar.
 *
 * Supports both v2 (extensions in PaymentRequired) and v1 (outputSchema in PaymentRequirements).
 */

import { domainToASCII } from "node:url";
import Ajv from "ajv/dist/2020.js";
import type {
  PaymentPayload,
  PaymentRequirements,
  PaymentRequirementsV1,
  ResourceInfo,
} from "@x402/core/types";
import type { DiscoveryExtension, DiscoveryInfo } from "./types";
import type { McpDiscoveryInfo } from "./mcp/types";
import type { DiscoveredHTTPResource } from "./http/types";
import type { DiscoveredMCPResource } from "./mcp/types";
import { BAZAAR } from "./types";
import { buildV1CatalogExtensions, extractDiscoveryInfoV1 } from "./v1/facilitator";

/**
 * Valid routeTemplate pattern: must start with "/", contain only safe URL path characters
 * and :param identifiers, and not include traversal sequences or scheme markers.
 *
 * Allowed: /users/:userId, /weather/:country/:city, /api/v1/items
 */
const ROUTE_TEMPLATE_REGEX = /^\/[a-zA-Z0-9_/:.\-~%]+$/;

/**
 * Maximum number of successive `decodeURIComponent` passes applied while
 * canonicalizing a routeTemplate before giving up and rejecting it.
 *
 * A legitimate single-encoded value reaches a fixed point (further decoding
 * changes nothing) after one pass. This allows a few extra passes so
 * multiply-encoded traversal/injection payloads (not just doubly-encoded
 * ones) are still caught, while bounding the work done on adversarial input.
 */
const MAX_ROUTE_TEMPLATE_DECODE_PASSES = 5;

/**
 * Repeatedly percent-decodes `value` until a fixed point is reached (further
 * decoding produces no change) or {@link MAX_ROUTE_TEMPLATE_DECODE_PASSES} is
 * exhausted, returning the fully-canonicalized string.
 *
 * A single decode pass only catches a payload encoded exactly once (e.g.
 * `%2e%2e`); a double- or triple-encoded payload (`%252e%252e`,
 * `%25252e%25252e`, ...) would still contain literal `%` sequences after one
 * pass and slip past a traversal/injection substring check performed on that
 * partially-decoded result. Decoding to a fixed point closes that gap for any
 * encoding depth, not just the double-encoded case.
 *
 * @param value - The string to canonicalize.
 * @returns The fully-decoded string, or `undefined` if any pass fails to
 *   parse (malformed percent-encoding) or the pass budget is exhausted
 *   without reaching a fixed point.
 */
function fullyDecodeRouteTemplate(value: string): string | undefined {
  let decoded = value;
  for (let i = 0; i < MAX_ROUTE_TEMPLATE_DECODE_PASSES; i++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return undefined;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  // Still changing after the pass budget: either pathologically deep
  // encoding or a `%` that never resolves to a fixed point. Either way,
  // there's no safe canonical form to validate against — reject.
  return undefined;
}

/**
 * Checks whether a routeTemplate value is structurally valid.
 *
 * Expected format: "/:param" segments using colon-prefixed identifiers
 * (e.g. "/users/:userId", "/weather/:country/:city").
 *
 * The facilitator is a trust boundary: clients control the payment payload and
 * can modify routeTemplate before submission. A malicious value could cause the
 * facilitator to catalog the payment under an arbitrary URL (catalog poisoning).
 * This function enforces minimal structural requirements:
 * - Must be a non-empty string starting with "/"
 * - Must match the safe URL path character set (alphanumeric, _, :, /, ., -, ~, %)
 * - Must not contain ".." (path traversal), at any percent-encoding depth
 * - Must not contain "://" (URL injection), at any percent-encoding depth
 *
 * @param value - The raw routeTemplate string from the client payload
 * @returns true if the value is a valid routeTemplate, false otherwise
 *
 * @internal Exported for facilitator use.
 */
export function isValidRouteTemplate(value: string | undefined): value is string {
  if (!value) return false;
  if (!ROUTE_TEMPLATE_REGEX.test(value)) return false;
  // Decode to a fixed point before traversal checks, so that %2e%2e,
  // %252e%252e, and deeper encodings are all caught rather than just the
  // single-encoded case.
  const decoded = fullyDecodeRouteTemplate(value);
  if (decoded === undefined) return false;
  if (decoded.includes("..")) return false;
  if (decoded.includes("://")) return false;
  return true;
}

/**
 * Validates a routeTemplate and returns it if valid, undefined otherwise.
 *
 * @param value - The raw routeTemplate string to validate
 * @returns The validated value, or undefined if invalid
 * @deprecated Use `isValidRouteTemplate` instead.
 */
export function validateRouteTemplate(value: string | undefined): string | undefined {
  return isValidRouteTemplate(value) ? value : undefined;
}

/**
 * Maximum lengths for resource service metadata fields. Spec: see
 * `specs/extensions/bazaar.md` "Service Metadata on `resource`".
 */
const MAX_SERVICE_NAME_LEN = 32;
const MAX_TAG_LEN = 32;
const MAX_TAGS = 5;
const MAX_ICON_URL_LEN = 2048;
// Matches ASCII control characters (C0 + DEL).
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
// Printable ASCII range (U+0020–U+007E). `serviceName` and `tags` are
// constrained to this range so that String.length (UTF-16 code units),
// len() in Python (code points), and len() in Go (UTF-8 bytes) all agree
// on the character count. Same convention as paymentidentifier.id.
const PRINTABLE_ASCII_REGEX = /^[\x20-\x7e]+$/;
// Unicode control characters (category Cc). Defense-in-depth: the printable
// ASCII regex already rejects every control character, but this explicit
// check documents intent and would survive any future relaxation of the
// ASCII restriction. Mirrors `unicode.IsControl` (Go).
const UNICODE_CONTROL_REGEX = /\p{Cc}/u;

// Loopback hostnames that must be rejected for SSRF defense. Includes the
// common /etc/hosts aliases on Linux/macOS (`localhost.localdomain`,
// `ip6-localhost`, `ip6-loopback`) — without these, a hostile provider could
// route the facilitator's image fetcher to its own loopback interface.
const LOOPBACK_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);
// Matches a bare IPv4 dotted-quad. IPv6 literals are detected via hostname brackets.
const IPV4_REGEX = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
// SSRF defense: any all-digit hostname is suspect because no legitimate DNS name
// is purely numeric. Catches decimal-encoded IPs (`http://2130706433/` → 127.0.0.1)
// and short-form IPs (`http://0/` → 0.0.0.0, treated as loopback on Linux).
const ALL_DIGITS_REGEX = /^\d+$/;
// SSRF defense: hex-encoded IPs (`http://0x7f000001/` → 127.0.0.1) — same family
// of bypasses as the decimal form above.
const HEX_LITERAL_REGEX = /^0x[0-9a-f]+$/i;

/**
 * Checks whether a serviceName value is structurally valid for the bazaar
 * `resource.serviceName` field. Non-empty string of printable ASCII
 * (U+0020–U+007E), length ≤ 32.
 *
 * The ASCII restriction matches the `paymentidentifier.id` convention and
 * keeps `len()` semantics identical across TS / Python / Go.
 *
 * Mirrors `_is_valid_service_name` (Python) and `isValidServiceName` (Go).
 * All three implementations must stay in sync.
 *
 * @param value - The raw serviceName string from the resource object
 * @returns true if the value is a valid serviceName, false otherwise
 *
 * @internal Exported for facilitator use.
 */
export function isValidServiceName(value: string | undefined): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_SERVICE_NAME_LEN) return false;
  if (UNICODE_CONTROL_REGEX.test(value)) return false;
  if (!PRINTABLE_ASCII_REGEX.test(value)) return false;
  return true;
}

/**
 * Sanitizes a tags array for the bazaar `resource.tags` field. Drops entries
 * that are not non-empty printable-ASCII strings of at most 32 characters,
 * then truncates to the first 5 valid entries. Returns undefined when no
 * entries survive (so the field can be omitted from the catalog).
 *
 * The ASCII restriction matches the `paymentidentifier.id` convention and
 * keeps `len()` semantics identical across TS / Python / Go.
 *
 * Mirrors `_sanitize_tags` (Python) and `sanitizeTags` (Go).
 * All three implementations must stay in sync.
 *
 * @param value - The raw tags value from the resource object (typed as unknown
 *   because callers pass it directly from a parsed JSON payload)
 * @returns The sanitized tags array, or undefined if no entries survive
 *
 * @internal Exported for facilitator use.
 */
export function sanitizeTags(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  // Case-insensitive dedup: keeps the first occurrence's casing.
  // Prevents catalog noise like ["Weather", "weather", "WEATHER"].
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    if (entry.length === 0 || entry.length > MAX_TAG_LEN) continue;
    if (UNICODE_CONTROL_REGEX.test(entry)) continue;
    if (!PRINTABLE_ASCII_REGEX.test(entry)) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length === MAX_TAGS) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Checks whether an iconUrl value is structurally safe for the bazaar
 * `resource.iconUrl` field.
 *
 * Rules (see `specs/extensions/bazaar.md` "Service Metadata on `resource`"):
 *   - String of length ≤ 2048
 *   - No ASCII control characters
 *   - Parses as an absolute http:// or https:// URL
 *   - No userinfo (user@host)
 *   - Host is IDN-normalized (UTS #46) before checks, so confusable
 *     full-width / Unicode forms (e.g. `ｌｏｃａｌｈｏｓｔ`) collapse to their
 *     ASCII canonical and get caught by the loopback check
 *   - Host is not an IP literal (v4 or v6), not in the loopback set
 *     (`localhost`, `localhost.localdomain`, `ip6-localhost`, `ip6-loopback`)
 *   - Host is not a decimal IP encoding (e.g. `2130706433` → 127.0.0.1) or
 *     hex literal (e.g. `0x7f000001`) — common SSRF bypass forms
 *
 * Percent-decoding is applied to the hostname before IDN normalization, and
 * IDN normalization runs before the IP / loopback checks (parallel to the
 * routeTemplate decoder).
 *
 * Mirrors `_is_valid_icon_url` (Python) and `isValidIconUrl` (Go).
 * All three implementations must stay in sync.
 *
 * @param value - The raw iconUrl string from the resource object
 * @returns true if the value is a structurally safe iconUrl, false otherwise
 *
 * @internal Exported for facilitator use.
 */
export function isValidIconUrl(value: string | undefined): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_ICON_URL_LEN) return false;
  if (CONTROL_CHAR_REGEX.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  // URL.hostname strips IPv6 brackets, so detect IPv6 from the bracketed host instead.
  if (parsed.host.startsWith("[")) return false;
  let hostname: string;
  try {
    hostname = decodeURIComponent(parsed.hostname);
  } catch {
    return false;
  }
  // IDN/full-width normalization: e.g. "ｌｏｃａｌｈｏｓｔ" (full-width Latin)
  // → "localhost". Without this the loopback alias check would miss
  // confusable Unicode hostnames. domainToASCII applies the same WHATWG /
  // UTS #46 mapping that idna.Lookup.ToASCII (Go) and idna.encode (Python)
  // use; returns "" on failure.
  const asciiHost = domainToASCII(hostname);
  if (asciiHost === "") return false;
  hostname = asciiHost.toLowerCase();
  if (hostname === "") return false;
  if (LOOPBACK_HOSTNAMES.has(hostname)) return false;
  if (IPV4_REGEX.test(hostname)) return false;
  if (ALL_DIGITS_REGEX.test(hostname)) return false;
  if (HEX_LITERAL_REGEX.test(hostname)) return false;
  return true;
}

/**
 * Sanitized service metadata extracted from a `resource` object.
 */
export interface SanitizedResourceServiceMetadata {
  serviceName?: string;
  tags?: string[];
  iconUrl?: string;
}

/**
 * Applies the bazaar service-metadata validation rules to a `resource` object
 * and returns only the fields that survive. Missing or invalid fields are
 * dropped silently (soft-drop semantics — see spec).
 *
 * @param resource - The raw `resource` object from a PaymentRequired or
 *   PaymentPayload, or undefined.
 * @returns An object containing only the valid serviceName / tags / iconUrl.
 *
 * @internal Exported for facilitator use.
 */
export function sanitizeResourceServiceMetadata(
  resource: ResourceInfo | undefined | null,
): SanitizedResourceServiceMetadata {
  if (!resource) return {};
  const out: SanitizedResourceServiceMetadata = {};
  if (isValidServiceName(resource.serviceName)) {
    out.serviceName = resource.serviceName;
  }
  const tags = sanitizeTags(resource.tags);
  if (tags) {
    out.tags = tags;
  }
  if (isValidIconUrl(resource.iconUrl)) {
    out.iconUrl = resource.iconUrl;
  }
  return out;
}

/**
 * Validation result for discovery extensions
 */
export interface ValidationResult {
  valid: boolean;
  errors?: string[];
}

/**
 * Recursively scans a decoded JSON Schema document for "$ref"/"$id" values that are not
 * same-document fragments (i.e. do not start with "#").
 *
 * Ajv's default `compile` throws rather than dereferencing an unregistered absolute/relative
 * `$ref`, so this SDK does not fetch or read anything by default. This guard exists for
 * defense-in-depth and to give a consistent, explicit rejection message across all x402 SDKs,
 * since schema is client-controlled (it arrives in the payment payload) and any external
 * $ref/$id is a CWE-918 SSRF / local file disclosure pattern other JSON Schema tooling
 * (including future Ajv options like `loadSchema`) can act on.
 *
 * @param node - The (sub)tree of a decoded JSON Schema document to scan
 * @returns True if any non-fragment "$ref"/"$id" value is found
 */
function hasExternalSchemaReference(node: unknown): boolean {
  if (Array.isArray(node)) {
    return node.some(item => hasExternalSchemaReference(item));
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === "$ref" || key === "$id") {
        if (typeof value !== "string" || !value.startsWith("#")) {
          return true;
        }
      }
      if (hasExternalSchemaReference(value)) {
        return true;
      }
    }
  }
  return false;
}

let blockedFunction: FunctionConstructor | undefined;

/**
 * Checks whether this runtime permits the dynamic code generation Ajv uses to compile schemas.
 * Only a negative result is cached, keyed by the current global Function: Cloudflare Workers can
 * allow it during startup and block it per request, but once blocked it stays blocked.
 *
 * @returns True if a Function can be constructed, false otherwise
 */
export function supportsDynamicCodeGeneration(): boolean {
  const currentFunction = Function;
  if (blockedFunction === currentFunction) {
    return false;
  }
  try {
    new currentFunction("");
    return true;
  } catch {
    blockedFunction = currentFunction;
    return false;
  }
}

/**
 * Validates a discovery extension's info against its schema. In runtimes that disallow
 * dynamic code generation, Ajv cannot compile the schema, so only the protocol checks of
 * {@link validateDiscoveryExtensionSpec} run.
 *
 * @param extension - The discovery extension containing info and schema
 * @returns Validation result indicating if the info matches the schema, or only protocol
 *   checks when dynamic code generation is unavailable
 *
 * @example
 * ```typescript
 * const extension = declareDiscoveryExtension(...);
 * const result = validateDiscoveryExtension(extension);
 *
 * if (result.valid) {
 *   console.log("Extension is valid");
 * } else {
 *   console.error("Validation errors:", result.errors);
 * }
 * ```
 */
export function validateDiscoveryExtension(extension: DiscoveryExtension): ValidationResult {
  try {
    // The schema is attacker-controlled (it arrives in the client's payment payload). Only
    // same-document fragment references (e.g. "#/definitions/foo") are safe, since they
    // resolve against the in-memory document instead of fetching or reading anything.
    if (hasExternalSchemaReference(extension.schema)) {
      return {
        valid: false,
        errors: ["schema must not contain external $ref/$id references"],
      };
    }

    if (!supportsDynamicCodeGeneration()) {
      return validateDiscoveryExtensionSpec(extension as unknown as Record<string, unknown>);
    }

    const ajv = new Ajv({ strict: false, allErrors: true });
    const validate = ajv.compile(extension.schema);

    // The schema describes the structure of info directly
    // Schema has properties: { input: {...}, output: {...} }
    // So we validate extension.info which has { input: {...}, output: {...} }
    const valid = validate(extension.info);

    if (valid) {
      return { valid: true };
    }

    const errors = validate.errors?.map(err => {
      const path = err.instancePath || "(root)";
      return `${path}: ${err.message}`;
    }) || ["Unknown validation error"];

    return { valid: false, errors };
  } catch (error) {
    return {
      valid: false,
      errors: [
        `Schema validation failed: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

const VALID_QUERY_METHODS = new Set(["GET", "HEAD", "DELETE"]);
const VALID_BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);
const VALID_METHODS = new Set([...VALID_QUERY_METHODS, ...VALID_BODY_METHODS]);
const VALID_BODY_TYPES = new Set(["json", "form-data", "text"]);
const VALID_MCP_TRANSPORTS = new Set(["streamable-http", "sse"]);

/**
 * Validates a discovery extension against the Bazaar protocol specification.
 *
 * Unlike `validateDiscoveryExtension` which checks internal consistency (info vs schema),
 * this function enforces protocol-level invariants:
 *   - `info.input.type` must be "http" or "mcp"
 *   - HTTP: if `method` is present it must be GET/POST/PUT/PATCH/DELETE/HEAD
 *   - HTTP body methods: `bodyType` must be "json" | "form-data" | "text"
 *   - MCP: `toolName` (string) and `inputSchema` (object) are required
 *   - MCP: if `transport` is present it must be "streamable-http" | "sse"
 *
 * Designed to be safe for pre-enrichment HTTP extensions where `method` may be absent.
 *
 * @param extension - The discovery extension to validate
 * @returns Validation result with spec-level errors
 */
export function validateDiscoveryExtensionSpec(
  extension: Record<string, unknown>,
): ValidationResult {
  const errors: string[] = [];

  const info = extension.info;
  if (!info || typeof info !== "object") {
    return { valid: false, errors: ["Missing or invalid 'info' field"] };
  }

  const input = (info as Record<string, unknown>).input;
  if (!input || typeof input !== "object") {
    return { valid: false, errors: ["Missing or invalid 'info.input' field"] };
  }

  const inputObj = input as Record<string, unknown>;
  const inputType = inputObj.type;

  if (inputType !== "http" && inputType !== "mcp") {
    errors.push(`info.input.type must be "http" or "mcp", got "${String(inputType)}"`);
    return { valid: false, errors };
  }

  if (inputType === "http") {
    const method = inputObj.method;
    if (method !== undefined && !VALID_METHODS.has(method as string)) {
      errors.push(
        `info.input.method must be one of ${[...VALID_METHODS].join(", ")}, got "${String(method)}"`,
      );
    }

    const bodyType = inputObj.bodyType;
    if (bodyType !== undefined) {
      if (!VALID_BODY_TYPES.has(bodyType as string)) {
        errors.push(
          `info.input.bodyType must be one of ${[...VALID_BODY_TYPES].join(", ")}, got "${String(bodyType)}"`,
        );
      }
      if (method !== undefined && !VALID_BODY_METHODS.has(method as string)) {
        errors.push(
          `info.input.bodyType is set but method "${String(method)}" is not a body method (POST, PUT, PATCH)`,
        );
      }
    }
  }

  if (inputType === "mcp") {
    if (typeof inputObj.toolName !== "string" || inputObj.toolName.length === 0) {
      errors.push(
        "info.input.toolName is required and must be a non-empty string for MCP extensions",
      );
    }
    if (!inputObj.inputSchema || typeof inputObj.inputSchema !== "object") {
      errors.push("info.input.inputSchema is required and must be an object for MCP extensions");
    }
    const transport = inputObj.transport;
    if (transport !== undefined && !VALID_MCP_TRANSPORTS.has(transport as string)) {
      errors.push(
        `info.input.transport must be one of ${[...VALID_MCP_TRANSPORTS].join(", ")}, got "${String(transport)}"`,
      );
    }
  }

  return errors.length === 0 ? { valid: true } : { valid: false, errors };
}

/**
 * Extracts the discovery info from payment payload and requirements
 *
 * This function handles both v2 (extensions) and v1 (outputSchema) formats.
 *
 * For v2: Discovery info is in PaymentPayload.extensions (client copied it from PaymentRequired)
 * For v1: Discovery info is in PaymentRequirements.outputSchema
 *
 * V1 data is automatically transformed to v2 DiscoveryInfo format, making smart
 * assumptions about field names (queryParams/query/params for GET, bodyFields/body/data for POST, etc.)
 *
 * @param paymentPayload - The payment payload containing extensions (v2) and version info
 * @param paymentRequirements - The payment requirements (contains outputSchema for v1)
 * @param validate - Whether to validate v2 extensions before extracting (default: true)
 * @returns The discovery info in v2 format if present, or null if not discoverable
 *
 * @example
 * ```typescript
 * // V2 - extensions are in PaymentPayload
 * const info = extractDiscoveryInfo(paymentPayload, paymentRequirements);
 *
 * // V1 - discovery info is in PaymentRequirements.outputSchema
 * const info = extractDiscoveryInfo(paymentPayloadV1, paymentRequirementsV1);
 *
 * if (info) {
 *   // Both v1 and v2 return the same DiscoveryInfo structure
 *   console.log("Method:", info.input.method);
 * }
 * ```
 */
export type { DiscoveredHTTPResource } from "./http/types";
export type { DiscoveredMCPResource } from "./mcp/types";

export type DiscoveredResource = DiscoveredHTTPResource | DiscoveredMCPResource;

/**
 * Extracts discovery information from payment payload and requirements.
 * Combines resource URL, HTTP method, version, and discovery info into a single object.
 *
 * @param paymentPayload - The payment payload containing extensions and resource info
 * @param paymentRequirements - The payment requirements to validate against
 * @param validate - Whether to validate the discovery info against the schema (default: true)
 * @returns Discovered resource info with URL, method, version, discovery data, and catalog
 *   extensions echo (v2: `paymentPayload.extensions`; v1: synthesized `extensions.bazaar`
 *   from requirements outputSchema), or null if not found
 */
export function extractDiscoveryInfo(
  paymentPayload: PaymentPayload,
  paymentRequirements: PaymentRequirements | PaymentRequirementsV1,
  validate: boolean = true,
): DiscoveredResource | null {
  let discoveryInfo: DiscoveryInfo | null = null;
  let resourceUrl: string;

  let routeTemplate: string | undefined;

  if (paymentPayload.x402Version === 2) {
    resourceUrl = paymentPayload.resource?.url ?? "";

    if (paymentPayload.extensions) {
      const bazaarExtension = paymentPayload.extensions[BAZAAR.key];

      if (bazaarExtension && typeof bazaarExtension === "object") {
        try {
          // routeTemplate uses :param syntax (e.g. "/users/:userId", "/weather/:country/:city").
          // Must start with "/", must not contain ".." or "://".
          // Validate before use: the client controls this field in the payment payload.
          const rawExt = bazaarExtension as Record<string, unknown>;
          const rawTemplate =
            typeof rawExt.routeTemplate === "string" ? rawExt.routeTemplate : undefined;
          if (isValidRouteTemplate(rawTemplate)) {
            routeTemplate = rawTemplate;
          }
          const extension = bazaarExtension as DiscoveryExtension;

          if (validate) {
            const result = validateDiscoveryExtension(extension);
            if (!result.valid) {
              console.warn(
                `V2 discovery extension validation failed: ${result.errors?.join(", ")}`,
              );
            } else {
              discoveryInfo = extension.info;
            }
          } else {
            discoveryInfo = extension.info;
          }
        } catch (error) {
          console.warn(`V2 discovery extension extraction failed: ${error}`);
        }
      }
    }
  } else if (paymentPayload.x402Version === 1) {
    const requirementsV1 = paymentRequirements as PaymentRequirementsV1;
    resourceUrl = requirementsV1.resource;
    discoveryInfo = extractDiscoveryInfoV1(requirementsV1);
  } else {
    return null;
  }

  if (!discoveryInfo) {
    return null;
  }

  // Strip query params (?) and hash sections (#) for discovery cataloging.
  // `url.origin` is only meaningful for a WHATWG "special scheme" (http,
  // https, ws, wss, ftp, file) — those are the only schemes the URL spec
  // defines a real origin for. Any other scheme (e.g. mcp://) parses to an
  // opaque origin, which URL.prototype.origin serializes as the literal
  // string "null". That's not a reason to skip stripping too: `protocol`,
  // `host`, and `pathname` all populate correctly for an opaque-origin URL
  // (only `origin` collapses), so reconstructing from those three still
  // strips the query/fragment this function exists to strip, without
  // reintroducing a per-scheme allowlist. A producer declaring
  // `mcp://tool/x?session=abc` would otherwise carry that query into the
  // canonical, recreating the per-variant catalog duplication the
  // stripping exists to prevent. See
  // https://github.com/x402-foundation/x402/pull/3138#issuecomment-5273664506.
  const url = new URL(resourceUrl);
  const originBase = url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin;
  // If a routeTemplate is present (dynamic route), use it as the canonical path,
  // for opaque origins too, so each concrete variant is not catalogued separately.
  const canonicalUrl = `${originBase}${routeTemplate ?? url.pathname}`;

  // Extract description and mimeType from resource info (v2) or requirements (v1)
  let description: string | undefined;
  let mimeType: string | undefined;
  let serviceMetadata: SanitizedResourceServiceMetadata = {};

  if (paymentPayload.x402Version === 2) {
    description = paymentPayload.resource?.description;
    mimeType = paymentPayload.resource?.mimeType;
    // Service metadata only exists in v2; v1 had no equivalent.
    serviceMetadata = sanitizeResourceServiceMetadata(paymentPayload.resource);
  } else if (paymentPayload.x402Version === 1) {
    const requirementsV1 = paymentRequirements as PaymentRequirementsV1;
    description = requirementsV1.description;
    mimeType = requirementsV1.mimeType;
  }

  let extensions: Record<string, unknown> | undefined;
  if (paymentPayload.x402Version === 2) {
    extensions = paymentPayload.extensions;
  } else if (paymentPayload.x402Version === 1) {
    extensions = buildV1CatalogExtensions(paymentPayload.extensions, discoveryInfo);
  }

  const base = {
    resourceUrl: canonicalUrl,
    description,
    mimeType,
    ...serviceMetadata,
    x402Version: paymentPayload.x402Version,
    discoveryInfo,
    extensions,
  };

  if (discoveryInfo.input.type === "mcp") {
    // MCP routes are not parameterized; routeTemplate is not applicable.
    return { ...base, toolName: (discoveryInfo as McpDiscoveryInfo).input.toolName };
  }

  return { ...base, routeTemplate, method: discoveryInfo.input.method };
}

/**
 * Extracts discovery info from a v2 extension directly
 *
 * This is a lower-level function for when you already have the extension object.
 * For general use, prefer the main extractDiscoveryInfo function.
 *
 * @param extension - The discovery extension to extract info from
 * @param validate - Whether to validate before extracting (default: true)
 * @returns The discovery info if valid
 * @throws Error if validation fails and validate is true
 */
export function extractDiscoveryInfoFromExtension(
  extension: DiscoveryExtension,
  validate: boolean = true,
): DiscoveryInfo {
  if (validate) {
    const result = validateDiscoveryExtension(extension);
    if (!result.valid) {
      throw new Error(
        `Invalid discovery extension: ${result.errors?.join(", ") || "Unknown error"}`,
      );
    }
  }

  return extension.info;
}

/**
 * Validates and extracts discovery info in one step
 *
 * This is a convenience function that combines validation and extraction,
 * returning both the validation result and the info if valid.
 *
 * @param extension - The discovery extension to validate and extract
 * @returns Object containing validation result and info (if valid)
 *
 * @example
 * ```typescript
 * const extension = declareDiscoveryExtension(...);
 * const { valid, info, errors } = validateAndExtract(extension);
 *
 * if (valid && info) {
 *   // Store info in Bazaar catalog
 * } else {
 *   console.error("Validation errors:", errors);
 * }
 * ```
 */
export function validateAndExtract(extension: DiscoveryExtension): {
  valid: boolean;
  info?: DiscoveryInfo;
  errors?: string[];
} {
  const result = validateDiscoveryExtension(extension);

  if (result.valid) {
    return {
      valid: true,
      info: extension.info,
    };
  }

  return {
    valid: false,
    errors: result.errors,
  };
}
