/**
 * Facilitator-side extension for the Builder Code Extension.
 *
 * At settlement time, the facilitator encodes its wallet code into the ERC-8021
 * suffix when configured. App code (`a`) and service code (`s`) are read from
 * the client payment payload extensions.
 */

import type { FacilitatorExtension } from "@x402/core/types";
import type { Hex } from "viem";
import { encodeBuilderCodeSuffix } from "./cbor";
import {
  BUILDER_CODE,
  BUILDER_CODE_PATTERN,
  MAX_CLIENT_SERVICE_CODES,
  MAX_SERVER_SERVICE_CODES,
  type BuilderCodeFacilitatorConfig,
  type BuilderCodeSuffixData,
  type DataSuffixContext,
} from "./types";

/**
 * Reads builder-code `a` and `s` from payment-payload extensions.
 *
 * @param extensions - Extensions map from PaymentPayload
 * @returns `info` when that key is present and is an object, the extension object when `info` is absent, or undefined otherwise
 */
function extractClientExtension(
  extensions?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const ext = extensions?.[BUILDER_CODE];
  if (typeof ext !== "object" || ext === null || Array.isArray(ext)) return undefined;
  const record = ext as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, "info")) return record;
  const info = record.info;
  if (typeof info !== "object" || info === null || Array.isArray(info)) return undefined;
  return info as Record<string, unknown>;
}

/**
 * Maximum echoed client+server service codes, before the facilitator's own
 * {@link MAX_FACILITATOR_SERVICE_CODES} reservation is appended. Each side
 * already caps its own contribution ({@link MAX_CLIENT_SERVICE_CODES},
 * {@link MAX_SERVER_SERVICE_CODES}) at declaration time, so this bound is a
 * defensive backstop against a malformed or hand-crafted payload rather than
 * something a compliant client/server pair could ever hit.
 */
const MAX_ECHOED_SERVICE_CODES = MAX_CLIENT_SERVICE_CODES + MAX_SERVER_SERVICE_CODES;

/**
 * Normalizes `s` from the client payload — accepts a string or an array, keeps
 * valid entries in order, and truncates to {@link MAX_ECHOED_SERVICE_CODES}.
 *
 * @param raw - Client-provided service code value (string or array of strings)
 * @returns Array of valid service codes (empty when missing or all invalid)
 */
function resolveServiceCodes(raw: unknown): string[] {
  const candidates = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  return candidates
    .filter((v): v is string => typeof v === "string" && BUILDER_CODE_PATTERN.test(v))
    .slice(0, MAX_ECHOED_SERVICE_CODES);
}

/**
 * Facilitator extension that manages builder code attribution at settlement time.
 *
 * @example
 * ```typescript
 * import { BuilderCodeFacilitatorExtension } from '@x402/extensions/builder-code';
 *
 * const facilitator = new x402Facilitator();
 * facilitator.registerExtension(new BuilderCodeFacilitatorExtension({
 *   builderCode: "bc_my_facilitator", // optional
 * }));
 * ```
 */
export class BuilderCodeFacilitatorExtension implements FacilitatorExtension {
  readonly key = BUILDER_CODE;
  private readonly config: BuilderCodeFacilitatorConfig;

  /**
   * Creates a facilitator extension that encodes builder-code attribution at settlement.
   *
   * @param config - Optional facilitator builder-code configuration (wallet code `w`, service code `s`)
   */
  constructor(config: BuilderCodeFacilitatorConfig = {}) {
    if (config.builderCode && !BUILDER_CODE_PATTERN.test(config.builderCode)) {
      throw new Error(
        `Invalid builder code: "${config.builderCode}". ` +
          `Must be 1-32 characters, lowercase alphanumeric and underscores only.`,
      );
    }
    if (config.serviceCode && !BUILDER_CODE_PATTERN.test(config.serviceCode)) {
      throw new Error(
        `Invalid builder code: "${config.serviceCode}". ` +
          `Must be 1-32 characters, lowercase alphanumeric and underscores only.`,
      );
    }
    this.config = config;
  }

  /**
   * Builds the ERC-8021 Schema 2 calldata suffix for a settlement transaction.
   *
   * - On v2 payloads, `a` is read from the client's payment payload extensions.
   * - On v1 payloads, client `a` is omitted (no resource-server echo gate); `s` is still read.
   * - `w` is the facilitator's own code when configured.
   * - The facilitator's own `s` entry (`config.serviceCode`) is appended after the
   *   echoed client/server codes, within its own {@link MAX_FACILITATOR_SERVICE_CODES}
   *   reservation.
   *
   * - `m` is the settlement metadata supplied by the settling mechanism in `ctx.metadata`.
   *   It is never read from the client payload.
   *
   * @param ctx - Settlement context with payment-payload extensions and optional metadata
   * @returns Hex-encoded ERC-8021 builder-code calldata suffix, or undefined when no attribution or metadata is present
   */
  buildDataSuffix(ctx: DataSuffixContext): Hex | undefined {
    const clientExt = extractClientExtension(ctx.paymentPayload.extensions);
    // v1 payloads omit `a`: the resource-server echo gate does not run on v1.
    const a =
      ctx.paymentPayload.x402Version === 2 &&
      typeof clientExt?.a === "string" &&
      BUILDER_CODE_PATTERN.test(clientExt.a)
        ? clientExt.a
        : undefined;
    const echoedServiceCodes = resolveServiceCodes(clientExt?.s);
    const s =
      this.config.serviceCode && !echoedServiceCodes.includes(this.config.serviceCode)
        ? [...echoedServiceCodes, this.config.serviceCode]
        : echoedServiceCodes;

    const hasMetadata = ctx.metadata !== undefined && Object.keys(ctx.metadata).length > 0;
    const data: BuilderCodeSuffixData = {
      ...(this.config.builderCode && { w: this.config.builderCode }),
      ...(a && { a }),
      ...(s.length > 0 && { s }),
      ...(hasMetadata && { m: ctx.metadata }),
    };

    if (
      !data.a &&
      !data.w &&
      !data.m &&
      (!data.s || (Array.isArray(data.s) && data.s.length === 0))
    ) {
      return undefined;
    }

    return encodeBuilderCodeSuffix(data);
  }
}
