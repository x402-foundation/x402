import { afterEach, describe, expect, it, vi } from "vitest";
import Ajv from "ajv/dist/2020.js";
import type { AnySchema, ValidateFunction } from "ajv/dist/2020.js";
import {
  compileSchema,
  MAX_CACHED_CHARS,
  MAX_CACHED_VALIDATORS,
} from "../src/shared/compileSchema";
import { validateDiscoveryExtension } from "../src/bazaar/index";
import type { DiscoveryExtension } from "../src/bazaar/types";
import { validatePaymentIdentifier } from "../src/payment-identifier/index";

// The cache is module state shared by every test in this file, so each test builds schemas
// that no other test uses.
let schemaCounter = 0;
const uniqueComment = () => `compile-schema test ${++schemaCounter}`;

/**
 * Reference validation that compiles the schema with a fresh Ajv instance on every call.
 *
 * @param schema - The JSON Schema
 * @param data - The value to validate
 * @returns The validation result
 */
function validateUncached(schema: AnySchema, data: unknown) {
  try {
    const validate = new Ajv({ strict: false, allErrors: true }).compile(schema);
    if (validate(data)) {
      return { valid: true };
    }
    const errors = validate.errors?.map(err => `${err.instancePath || "(root)"}: ${err.message}`);
    return { valid: false, errors: errors || ["Unknown validation error"] };
  } catch (error) {
    return {
      valid: false,
      errors: [
        `Schema validation failed: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

const httpSchema = (comment: string) => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $comment: comment,
  type: "object",
  properties: {
    input: {
      type: "object",
      properties: { type: { const: "http" }, method: { enum: ["GET", "POST"] } },
      required: ["type"],
    },
  },
  required: ["input"],
});

describe("compileSchema", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("parity with uncached validation", () => {
    const discoveryCases: [string, () => Record<string, unknown>, unknown][] = [
      ["valid info", () => httpSchema(uniqueComment()), { input: { type: "http", method: "GET" } }],
      [
        "invalid info",
        () => httpSchema(uniqueComment()),
        { input: { type: "mcp", method: "PUT" } },
      ],
      [
        "uncompilable schema",
        () => ({ $comment: uniqueComment(), type: "not-a-type" }),
        { input: { type: "http" } },
      ],
      [
        "unresolvable fragment $ref",
        () => ({ $comment: uniqueComment(), $ref: "#/$defs/missing" }),
        { input: { type: "http" } },
      ],
    ];

    it.each(discoveryCases)(
      "validateDiscoveryExtension returns the uncached result on cold and warm calls: %s",
      (_, makeSchema, info) => {
        const schema = makeSchema();
        const expected = validateUncached(schema, info);
        const extension = { info, schema } as unknown as DiscoveryExtension;

        expect(validateDiscoveryExtension(extension)).toEqual(expected);
        expect(validateDiscoveryExtension(extension)).toEqual(expected);
      },
    );

    it("validateDiscoveryExtension still rejects external references before compiling", () => {
      const compile = vi.spyOn(Ajv.prototype, "compile");
      const extension = {
        info: { input: { type: "http" } },
        schema: { $comment: uniqueComment(), $ref: "https://example.com/schema.json" },
      } as unknown as DiscoveryExtension;
      const expected = {
        valid: false,
        errors: ["schema must not contain external $ref/$id references"],
      };

      expect(validateDiscoveryExtension(extension)).toEqual(expected);
      expect(validateDiscoveryExtension(extension)).toEqual(expected);
      expect(compile).not.toHaveBeenCalled();
    });

    const paymentIdentifierCases: [string, () => Record<string, unknown>][] = [
      ["valid info", () => ({ $comment: uniqueComment(), type: "object", required: ["required"] })],
      [
        "invalid info",
        () => ({ $comment: uniqueComment(), type: "object", required: ["missing"] }),
      ],
      ["uncompilable schema", () => ({ $comment: uniqueComment(), type: "not-a-type" })],
      [
        "external $ref",
        () => ({ $comment: uniqueComment(), $ref: "https://example.com/schema.json" }),
      ],
      [
        "absolute $id",
        () => ({ $comment: uniqueComment(), $id: "https://example.com/id.json", type: "object" }),
      ],
      [
        "deeply nested value in a keyword Ajv does not traverse",
        () => ({
          $comment: uniqueComment(),
          type: "object",
          examples: [JSON.parse(`${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`)],
        }),
      ],
      [
        "circular value in a keyword Ajv does not traverse",
        () => {
          const loop: Record<string, unknown> = {};
          loop.self = loop;
          return { $comment: uniqueComment(), type: "object", default: loop };
        },
      ],
      [
        "non-enumerable keyword",
        () =>
          Object.defineProperty({ $comment: uniqueComment() }, "type", {
            value: "string",
            enumerable: false,
          }),
      ],
      [
        "non-enumerable toJSON",
        () =>
          Object.defineProperty({ $comment: uniqueComment(), type: "string" }, "toJSON", {
            value: () => ({}),
            enumerable: false,
          }),
      ],
    ];

    it.each(paymentIdentifierCases)(
      "validatePaymentIdentifier returns the uncached result on cold and warm calls: %s",
      (_, makeSchema) => {
        const schema = makeSchema();
        const info = { required: false };
        const expected = validateUncached(schema, info);
        const extension = { info, schema };

        expect(validatePaymentIdentifier(extension)).toEqual(expected);
        expect(validatePaymentIdentifier(extension)).toEqual(expected);
      },
    );
  });

  it("compiles identical schema content once, across distinct objects", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const comment = uniqueComment();

    const first = compileSchema(httpSchema(comment));
    const second = compileSchema(httpSchema(comment));

    expect(second).toBe(first);
    expect(compile).toHaveBeenCalledTimes(1);
  });

  it("never shares a validator between different schemas", () => {
    const stringSchema = { $comment: uniqueComment(), type: "string" };
    const numberSchema = { $comment: stringSchema.$comment, type: "number" };

    for (let i = 0; i < 2; i++) {
      expect(compileSchema(stringSchema)("a")).toBe(true);
      expect(compileSchema(stringSchema)(1)).toBe(false);
      expect(compileSchema(numberSchema)(1)).toBe(true);
      expect(compileSchema(numberSchema)("a")).toBe(false);
    }
    expect(compileSchema(numberSchema)).not.toBe(compileSchema(stringSchema));
  });

  it("compiles two schemas with the same $id but different content", () => {
    const id = `https://example.com/${uniqueComment().replace(/ /g, "-")}.json`;

    expect(compileSchema({ $id: id, type: "string" })("a")).toBe(true);
    expect(compileSchema({ $id: id, type: "number" })("a")).toBe(false);
  });

  it("reflects a schema object's current content after it is mutated", () => {
    const schema = { $comment: uniqueComment(), type: "string" };
    expect(compileSchema(schema)("a")).toBe(true);

    schema.type = "number";
    expect(compileSchema(schema)("a")).toBe(false);
    expect(compileSchema(schema)(1)).toBe(true);
  });

  it("is not affected by mutating a schema object that was compiled earlier", () => {
    // Ajv reads an object `const` from the compiled schema object at validation time.
    const comment = uniqueComment();
    const makeSchema = () => ({ $comment: comment, const: { v: 1 } });
    const schema = makeSchema();
    expect(compileSchema(schema)({ v: 1 })).toBe(true);

    schema.const.v = 2;
    expect(compileSchema(makeSchema())({ v: 1 })).toBe(true);
    expect(compileSchema(makeSchema())({ v: 2 })).toBe(false);
  });

  it("does not cache compile failures", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const schema = { $comment: uniqueComment(), type: "not-a-type" };

    expect(() => compileSchema(schema)).toThrow(/schema is invalid/);
    expect(() => compileSchema(schema)).toThrow(/schema is invalid/);
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it("compiles schemas that are not plain JSON on every call, from the caller's object", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const schema = { $comment: uniqueComment(), type: "number", maximum: undefined };

    compileSchema(schema);
    compileSchema(schema);

    expect(compile).toHaveBeenCalledTimes(2);
    expect(compile.mock.calls[0][0]).toBe(schema);
  });

  it("keeps numbers that JSON text cannot represent out of the cache", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    // JSON.parse reads 1e999 as Infinity, which JSON.stringify writes as null.
    const infinite = () => JSON.parse(`{"$comment":"${comment}","const":1e999}`);
    const nullConst = () => ({ $comment: comment, const: null });
    let comment = uniqueComment();

    // A non-finite schema first, then the null schema its JSON text collides with.
    expect(compileSchema(infinite())(null)).toBe(false);
    expect(compileSchema(nullConst())(null)).toBe(true);
    expect(compileSchema(infinite())(null)).toBe(false);

    // The null schema first, then the colliding non-finite schema.
    comment = uniqueComment();
    expect(compileSchema(nullConst())(null)).toBe(true);
    expect(compileSchema(infinite())(null)).toBe(false);
    expect(compileSchema(nullConst())(null)).toBe(true);

    const negativeZero = { $comment: uniqueComment(), minimum: -0 };
    compileSchema(negativeZero);
    compileSchema(negativeZero);
    expect(compile.mock.calls.filter(([schema]) => schema === negativeZero)).toHaveLength(2);
  });

  describe("cache bounds", () => {
    /**
     * Stubs Ajv's compile so bound tests do not run hundreds of real compiles. Each stubbed
     * compile reports `generatedChars` characters of generated code to the instance's
     * `code.process` option, as a real compile does for each function it generates.
     *
     * @param generatedChars - Length of the generated code to report
     * @returns The compile spy
     */
    const stubCompile = (generatedChars = 0) =>
      vi.spyOn(Ajv.prototype, "compile").mockImplementation(function (this: Ajv) {
        this.opts.code.process?.("x".repeat(generatedChars));
        return vi.fn() as unknown as ValidateFunction;
      } as never);

    it("evicts the least recently used validator once the cache is full", () => {
      const compile = stubCompile();
      const prefix = uniqueComment();
      const schemaAt = (i: number) => ({ $comment: `${prefix} ${i}`, type: "string" });

      compileSchema(schemaAt(0));
      compileSchema(schemaAt(1));
      for (let i = 2; i < MAX_CACHED_VALIDATORS; i++) {
        compileSchema(schemaAt(i));
      }
      compileSchema(schemaAt(0)); // refresh: schema 1 is now the least recently used
      compileSchema(schemaAt(MAX_CACHED_VALIDATORS)); // exceeds the bound and evicts schema 1
      expect(compile).toHaveBeenCalledTimes(MAX_CACHED_VALIDATORS + 1);

      compileSchema(schemaAt(0));
      expect(compile).toHaveBeenCalledTimes(MAX_CACHED_VALIDATORS + 1);

      compileSchema(schemaAt(1));
      expect(compile).toHaveBeenCalledTimes(MAX_CACHED_VALIDATORS + 2);
    });

    it("counts generated code toward the size bound", () => {
      const compile = stubCompile(MAX_CACHED_CHARS / 2);
      const comment = uniqueComment();

      compileSchema({ $comment: comment, title: "first" });
      compileSchema({ $comment: comment, title: "second" }); // evicts "first"
      compileSchema({ $comment: comment, title: "second" });
      expect(compile).toHaveBeenCalledTimes(2);

      compileSchema({ $comment: comment, title: "first" });
      expect(compile).toHaveBeenCalledTimes(3);
    });

    it("does not cache a validator whose generated code exceeds the size bound", () => {
      const compile = stubCompile(MAX_CACHED_CHARS);
      const schema = { $comment: uniqueComment(), type: "string" };

      compileSchema(schema);
      compileSchema(schema);
      expect(compile).toHaveBeenCalledTimes(2);
    });

    it("compiles a schema whose JSON text exceeds the size bound from the caller's object", () => {
      const compile = stubCompile();
      const schema = { $comment: uniqueComment(), description: "x".repeat(MAX_CACHED_CHARS) };

      compileSchema(schema);
      compileSchema(schema);
      expect(compile).toHaveBeenCalledTimes(2);
      expect(compile.mock.calls[1][0]).toBe(schema);
    });
  });
});
