/**
 * The two HTTP input structures are closed sets: `bodyType` and `body` appear with a body
 * method and never with a query method. A declaration that breaks either rule matches
 * neither structure, so the facilitator rejects it before cataloguing, even when the
 * resource's own `schema` admits it.
 */
import { describe, it, expect, vi } from "vitest";
import {
  BAZAAR,
  validateDiscoveryExtension,
  validateDiscoveryExtensionSpec,
  extractDiscoveryInfo,
  extractDiscoveryInfoFromExtension,
  validateAndExtract,
} from "../src/bazaar/index";
import type { DiscoveryExtension } from "../src/bazaar/types";

describe("validateDiscoveryExtensionSpec: body method without bodyType", () => {
  it("fails when a body method has no bodyType", () => {
    const result = validateDiscoveryExtensionSpec({
      info: { input: { type: "http", method: "POST" } },
      schema: {},
    });
    expect(result.valid).toBe(false);
    expect(result.errors?.[0]).toContain('bodyType is required for body method "POST"');
  });

  it("passes a pre-enrichment body extension (no method)", () => {
    const result = validateDiscoveryExtensionSpec({
      info: { input: { type: "http", bodyType: "json", body: {} } },
      schema: {},
    });
    expect(result.valid).toBe(true);
  });
});

describe("catalog validation of input matching neither HTTP structure", () => {
  // A schema that admits any input with a type and a method, as a resource may supply.
  const permissiveSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: { input: { type: "object", required: ["type", "method"] } },
    required: ["input"],
  };

  it.each([
    [
      "a body method without bodyType",
      { type: "http", method: "POST" },
      'bodyType is required for body method "POST"',
    ],
    [
      "a query method with bodyType",
      { type: "http", method: "GET", bodyType: "json", body: {} },
      'method "GET" is not a body method',
    ],
  ])("rejects %s although its own schema admits it", (_name, input, error) => {
    const extension = {
      info: { input },
      schema: permissiveSchema,
    } as unknown as DiscoveryExtension;
    expect(validateDiscoveryExtension(extension).valid).toBe(true);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const discovered = extractDiscoveryInfo(
      {
        x402Version: 2,
        payload: {},
        accepted: {},
        resource: { url: "http://example.com/test" },
        extensions: { [BAZAAR.key]: extension },
      } as unknown as Parameters<typeof extractDiscoveryInfo>[0],
      {} as unknown as Parameters<typeof extractDiscoveryInfo>[1],
    );
    expect(discovered).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(error));
    warn.mockRestore();

    expect(() => extractDiscoveryInfoFromExtension(extension)).toThrow(error);

    const result = validateAndExtract(extension);
    expect(result.valid).toBe(false);
    expect(result.info).toBeUndefined();
    expect(result.errors?.join(", ")).toContain(error);
  });
});
