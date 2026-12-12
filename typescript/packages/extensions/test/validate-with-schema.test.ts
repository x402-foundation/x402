import { afterEach, describe, expect, it, vi } from "vitest";
import Ajv from "ajv/dist/2020.js";
import type { AnySchema, ValidateFunction } from "ajv/dist/2020.js";
import {
  getValidatorCacheStats,
  JSON_VALUE_CHARS,
  MAX_CACHED_CHARS,
  REGEXP_SOURCE_CHARS,
  MAX_CACHED_VALIDATORS,
  validateWithSchema,
} from "../src/shared/validateWithSchema";
import { validateDiscoveryExtension } from "../src/bazaar/index";
import type { DiscoveryExtension } from "../src/bazaar/types";
import { validatePaymentIdentifier } from "../src/payment-identifier/index";

// The cache is module state shared by every test in this file, so each test builds schemas
// that no other test uses.
let schemaCounter = 0;
const uniqueComment = () => `validate-with-schema test ${++schemaCounter}`;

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

describe("validateWithSchema", () => {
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

    /** A schema value whose class Ajv's deep equality compares. */
    class Box {
      v = 1;
    }
    /** An array subclass, which Ajv's deep equality also compares by constructor. */
    class List extends Array<number> {}
    const holey = ["x"];
    holey.length = 2;
    const named = Object.assign([], { foo: { type: "string" } });
    const holeAndName = Object.assign(Array(1), { foo: 1 });
    // Ajv loops over an `enum` of more than 200 values with for...of, which uses this iterator.
    const iterated = Object.assign(
      Array.from({ length: 201 }, (_, i) => i),
      {
        [Symbol.iterator]: function* () {
          yield "iterated";
        },
      },
    );
    // Data that is the schema's own `const` or `enum` value, whose own properties make a copy
    // compare differently from the same object.
    const sharedConstructor = { required: false, constructor: {} };
    const sharedValueOf = { valueOf: 1 };
    const sharedToString = { nested: { toString: "x" } };
    const objectCases: [string, () => Record<string, unknown>, unknown][] = [
      [
        "null-prototype object under const",
        () => ({ $comment: uniqueComment(), const: Object.assign(Object.create(null), { v: 1 }) }),
        { v: 1 },
      ],
      [
        "null-prototype schema object",
        () => Object.assign(Object.create(null), { $comment: uniqueComment(), const: { v: 1 } }),
        { v: 1 },
      ],
      [
        "class instance under enum",
        () => ({ $comment: uniqueComment(), enum: [new Box()] }),
        { v: 1 },
      ],
      ["sparse array under enum", () => ({ $comment: uniqueComment(), enum: holey }), null],
      ["array subclass under const", () => ({ $comment: uniqueComment(), const: List.of(1) }), [1]],
      [
        "named array property reached by $ref",
        () => ({ $comment: uniqueComment(), x: named, $ref: "#/x/foo" }),
        1,
      ],
      [
        "array with a hole and a named property under const",
        () => ({ $comment: uniqueComment(), const: holeAndName }),
        [null],
      ],
      [
        "enum array with its own Symbol.iterator",
        () => ({ $comment: uniqueComment(), enum: iterated }),
        "iterated",
      ],
      [
        "data that is the const value, with an object-valued constructor",
        () => ({ $comment: uniqueComment(), const: sharedConstructor }),
        sharedConstructor,
      ],
      [
        "data that is an enum value, with its own valueOf",
        () => ({ $comment: uniqueComment(), enum: [sharedValueOf] }),
        sharedValueOf,
      ],
      [
        "data that is the const value, with a nested own toString",
        () => ({ $comment: uniqueComment(), const: sharedToString }),
        sharedToString,
      ],
      [
        "$id that would end a comment in generated code",
        () => ({ $comment: uniqueComment(), $id: "urn:example:a*/b", type: "string" }),
        1,
      ],
      [
        "nested $id that would end a comment in generated code",
        // The target holds a `$ref`, so Ajv compiles it as its own function instead of inlining it.
        () => ({
          $comment: uniqueComment(),
          $defs: {
            x: { $id: "urn:example:c*/d", type: ["string", "array"], items: { $ref: "#" } },
          },
          $ref: "urn:example:c*/d",
        }),
        1,
      ],
    ];

    it.each(objectCases)(
      "returns the uncached result on cold and warm calls: %s",
      (_, makeSchema, data) => {
        const schema = makeSchema();
        const expected = validateUncached(schema, data);
        const actual = () => {
          try {
            const { valid, errors } = validateWithSchema(schema, data);
            return valid
              ? { valid: true }
              : {
                  valid: false,
                  errors: errors?.map(err => `${err.instancePath || "(root)"}: ${err.message}`),
                };
          } catch (error) {
            return {
              valid: false,
              errors: [`Schema validation failed: ${(error as Error).message}`],
            };
          }
        };

        expect(actual()).toEqual(expected);
        expect(actual()).toEqual(expected);
      },
    );
  });

  it.each([
    ["for $ref targets, $dynamicAnchor subschemas and evaluated properties", false],
    ["for meta-schema functions reached by $ref", true],
  ])("resets the state every compiled function keeps from the last call: %s", (_, metaRef) => {
    // Collect every function the Ajv instance compiles, independently of the helper.
    const compiled: ValidateFunction["schemaEnv"][] = [];
    const compile = Ajv.prototype.compile;
    vi.spyOn(Ajv.prototype, "compile").mockImplementation(function (this: Ajv, ...args) {
      const process = this.opts.code.process;
      this.opts.code.process = (code, env) => {
        if (env) {
          compiled.push(env);
        }
        return process ? process(code, env) : code;
      };
      return compile.apply(this, args);
    } as typeof compile);
    // `outer` holds `$ref`s, so it is compiled into its own function, as is the non-root
    // `$dynamicAnchor` subschema, which is not stored among the root's refs. Each fails inside
    // a valid validation. `patternProperties` makes Ajv record the data's property names.
    // A `$ref` to the draft 2020-12 meta-schema runs the instance's meta-schema functions.
    const schema = metaRef
      ? { $comment: uniqueComment(), $ref: "https://json-schema.org/draft/2020-12/schema" }
      : {
          $comment: uniqueComment(),
          $defs: {
            outer: { allOf: [{ $ref: "#/$defs/inner" }, { $ref: "#/$defs/inner" }] },
            inner: { type: "string", minLength: 2 },
          },
          anyOf: [
            { $dynamicAnchor: "a", $ref: "#/$defs/outer" },
            { $dynamicRef: "#a" },
            { type: "object", patternProperties: { "": true } },
          ],
        };

    // The meta-schema functions keep errors only after an invalid call, so it runs last there.
    const validate = (data: unknown, valid: boolean) => {
      const result = validateWithSchema(schema, data);
      expect(result.valid).toBe(valid);
      expect((result.errors?.length ?? 0) > 0).toBe(!valid);
    };
    if (metaRef) {
      validate({ k1: 1, k2: 2 }, true);
      validate({ properties: { a: { type: 1 } } }, false);
    } else {
      validate("a", false);
      validate({ k1: 1, k2: 2 }, true);
    }

    expect(compiled.length).toBeGreaterThanOrEqual(3);
    expect(
      compiled.some(env => (metaRef ? env.root.meta : env.validate?.evaluated?.dynamicProps)),
    ).toBe(true);
    for (const env of compiled) {
      expect(env.validate?.errors).toBeNull();
      if (env.validate?.evaluated?.dynamicProps) {
        expect(env.validate.evaluated.props).toBeUndefined();
      }
    }
  });

  it("counts the code Ajv generates for a schema, but not for the meta-schema", () => {
    // Ajv generates about 57,000 characters of code for the draft 2020-12 meta-schema, and a few
    // hundred for this schema. The cache is far from full here, so nothing is evicted.
    const schema = { $comment: uniqueComment(), type: "string" };
    const before = getValidatorCacheStats();
    expect(before.entries).toBeLessThan(MAX_CACHED_VALIDATORS);

    validateWithSchema(schema, "a");

    const added = getValidatorCacheStats().chars - before.chars;
    const counted = JSON.stringify(schema).length + 3 * JSON_VALUE_CHARS;
    expect(added).toBeGreaterThan(counted);
    expect(added).toBeLessThan(counted + 10_000);
  });

  it("counts the regular expressions a schema compiles, but not the meta-schema's", () => {
    const pattern = "^\\p{L}+$";
    const schema = { $comment: uniqueComment(), patternProperties: { [pattern]: true } };
    const before = getValidatorCacheStats();
    expect(before.entries).toBeLessThan(MAX_CACHED_VALIDATORS);

    validateWithSchema(schema, { é: 1 });

    const added = getValidatorCacheStats().chars - before.chars;
    const counted =
      JSON.stringify(schema).length + 4 * JSON_VALUE_CHARS + pattern.length * REGEXP_SOURCE_CHARS;
    expect(added).toBeGreaterThan(counted);
    expect(added).toBeLessThan(counted + 10_000);
  });

  it("compiles identical schema content once, across distinct objects", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const comment = uniqueComment();

    validateWithSchema(httpSchema(comment), {});
    validateWithSchema(httpSchema(comment), {});

    expect(compile).toHaveBeenCalledTimes(1);
  });

  it("never shares a validator between different schemas", () => {
    const stringSchema = { $comment: uniqueComment(), type: "string" };
    const numberSchema = { $comment: stringSchema.$comment, type: "number" };

    const compile = vi.spyOn(Ajv.prototype, "compile");

    for (let i = 0; i < 2; i++) {
      expect(validateWithSchema(stringSchema, "a").valid).toBe(true);
      expect(validateWithSchema(stringSchema, 1).valid).toBe(false);
      expect(validateWithSchema(numberSchema, 1).valid).toBe(true);
      expect(validateWithSchema(numberSchema, "a").valid).toBe(false);
    }
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it("compiles two schemas with the same $id but different content", () => {
    const id = `https://example.com/${uniqueComment().replace(/ /g, "-")}.json`;

    expect(validateWithSchema({ $id: id, type: "string" }, "a").valid).toBe(true);
    expect(validateWithSchema({ $id: id, type: "number" }, "a").valid).toBe(false);
  });

  it("reflects a schema object's current content after it is mutated", () => {
    const schema = { $comment: uniqueComment(), type: "string" };
    expect(validateWithSchema(schema, "a").valid).toBe(true);

    schema.type = "number";
    expect(validateWithSchema(schema, "a").valid).toBe(false);
    expect(validateWithSchema(schema, 1).valid).toBe(true);
  });

  it("is not affected by mutating a schema object that was compiled earlier", () => {
    // Ajv reads an object `const` from the compiled schema object at validation time.
    const comment = uniqueComment();
    const makeSchema = () => ({ $comment: comment, const: { v: 1 } });
    const schema = makeSchema();
    expect(validateWithSchema(schema, { v: 1 }).valid).toBe(true);

    schema.const.v = 2;
    expect(validateWithSchema(makeSchema(), { v: 1 }).valid).toBe(true);
    expect(validateWithSchema(makeSchema(), { v: 2 }).valid).toBe(false);
  });

  it("does not cache compile failures", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const schema = { $comment: uniqueComment(), type: "not-a-type" };

    expect(() => validateWithSchema(schema, 1)).toThrow(/schema is invalid/);
    expect(() => validateWithSchema(schema, 1)).toThrow(/schema is invalid/);
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it("compiles schemas that are not plain JSON on every call, from the caller's object", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const schema = { $comment: uniqueComment(), type: "number", maximum: undefined };

    validateWithSchema(schema, 1);
    validateWithSchema(schema, 1);

    expect(compile).toHaveBeenCalledTimes(2);
    expect(compile.mock.calls[0][0]).toBe(schema);
  });

  it("compiles schemas with getters on every call, from the caller's object", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    let ref = "#/$defs/x";
    const schema = {
      $comment: uniqueComment(),
      $defs: { x: { type: "object" } },
      get $ref() {
        return ref;
      },
    };

    expect(validateWithSchema(schema, {}).valid).toBe(true);
    ref = "#/$defs/missing";
    expect(() => validateWithSchema(schema, {})).toThrow(/can't resolve reference/);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(compile.mock.calls[0][0]).toBe(schema);
  });

  it("compiles asynchronous schemas on every call, from the caller's object", async () => {
    // An asynchronous validator keeps running after the call returns, so it would set state on
    // a cached validator after that state was reset, and read a copy of the schema.
    const compile = vi.spyOn(Ajv.prototype, "compile");
    const schema = { $comment: uniqueComment(), $async: true, patternProperties: { "": true } };
    const before = getValidatorCacheStats();

    for (let i = 0; i < 2; i++) {
      const { valid } = validateWithSchema(schema, { k: 1 });
      await expect(valid as unknown as Promise<unknown>).resolves.toEqual({ k: 1 });
    }

    expect(compile).toHaveBeenCalledTimes(2);
    expect(compile.mock.calls[0][0]).toBe(schema);
    expect(getValidatorCacheStats()).toEqual(before);
  });

  it("keeps numbers that JSON text cannot represent out of the cache", () => {
    const compile = vi.spyOn(Ajv.prototype, "compile");
    // JSON.parse reads 1e999 as Infinity, which JSON.stringify writes as null.
    const infinite = () => JSON.parse(`{"$comment":"${comment}","const":1e999}`);
    const nullConst = () => ({ $comment: comment, const: null });
    let comment = uniqueComment();

    // A non-finite schema first, then the null schema its JSON text collides with.
    expect(validateWithSchema(infinite(), null).valid).toBe(false);
    expect(validateWithSchema(nullConst(), null).valid).toBe(true);
    expect(validateWithSchema(infinite(), null).valid).toBe(false);

    // The null schema first, then the colliding non-finite schema.
    comment = uniqueComment();
    expect(validateWithSchema(nullConst(), null).valid).toBe(true);
    expect(validateWithSchema(infinite(), null).valid).toBe(false);
    expect(validateWithSchema(nullConst(), null).valid).toBe(true);

    const negativeZero = { $comment: uniqueComment(), minimum: -0 };
    validateWithSchema(negativeZero, 1);
    validateWithSchema(negativeZero, 1);
    expect(compile.mock.calls.filter(([schema]) => schema === negativeZero)).toHaveLength(2);
  });

  describe("cache bounds", () => {
    /**
     * Stubs Ajv's compile so bound tests do not run hundreds of real compiles. Each stubbed
     * compile reports as much generated code to the instance's `code.process` option as the
     * schema's `generated` property says, as a real compile does for each function it generates.
     *
     * @returns The compile spy
     */
    const stubCompile = () =>
      vi.spyOn(Ajv.prototype, "compile").mockImplementation(function (
        this: Ajv,
        schema: { generated?: number },
      ) {
        this.opts.code.process?.("x".repeat(schema.generated ?? 0));
        return Object.assign(vi.fn(), {
          schemaEnv: { root: { refs: {} } },
        }) as unknown as ValidateFunction;
      } as never);

    it("evicts the least recently used validator once the cache is full", () => {
      const compile = stubCompile();
      const prefix = uniqueComment();
      const schemaAt = (i: number) => ({ $comment: `${prefix} ${i}`, type: "string" });

      validateWithSchema(schemaAt(0), "a");
      validateWithSchema(schemaAt(1), "a");
      for (let i = 2; i < MAX_CACHED_VALIDATORS; i++) {
        validateWithSchema(schemaAt(i), "a");
      }
      validateWithSchema(schemaAt(0), "a"); // refresh: schema 1 is now the least recently used
      validateWithSchema(schemaAt(MAX_CACHED_VALIDATORS), "a"); // exceeds the bound, evicts schema 1
      expect(compile).toHaveBeenCalledTimes(MAX_CACHED_VALIDATORS + 1);

      validateWithSchema(schemaAt(0), "a");
      expect(compile).toHaveBeenCalledTimes(MAX_CACHED_VALIDATORS + 1);

      validateWithSchema(schemaAt(1), "a");
      expect(compile).toHaveBeenCalledTimes(MAX_CACHED_VALIDATORS + 2);
    });

    it("counts generated code toward the size bound", () => {
      const compile = stubCompile();
      const comment = uniqueComment();
      const first = { $comment: comment, title: "first", generated: MAX_CACHED_CHARS / 2 };
      const second = { $comment: comment, title: "second", generated: MAX_CACHED_CHARS / 2 };

      validateWithSchema(first, 1);
      validateWithSchema(second, 1); // evicts first
      validateWithSchema(second, 1);
      expect(compile).toHaveBeenCalledTimes(2);

      validateWithSchema(first, 1);
      expect(compile).toHaveBeenCalledTimes(3);
    });

    it("counts each JSON value toward the size bound", () => {
      // Dense small values cost far more memory in the parsed copy than their JSON text.
      const compile = stubCompile();
      const comment = uniqueComment();
      const values = MAX_CACHED_CHARS / 2 / JSON_VALUE_CHARS;
      const schemaWith = (title: string) => ({
        $comment: comment,
        title,
        examples: Array.from({ length: values }, () => ({})),
      });
      expect(JSON.stringify(schemaWith("first")).length).toBeLessThan(MAX_CACHED_CHARS / 2);

      validateWithSchema(schemaWith("first"), 1);
      validateWithSchema(schemaWith("second"), 1); // evicts first
      validateWithSchema(schemaWith("second"), 1);
      expect(compile).toHaveBeenCalledTimes(2);

      validateWithSchema(schemaWith("first"), 1);
      expect(compile).toHaveBeenCalledTimes(3);
    });

    it("does not cache, or evict for, a validator whose generated code exceeds the size bound", () => {
      const compile = stubCompile();
      const small = { $comment: uniqueComment(), type: "string" };
      const huge = { $comment: uniqueComment(), type: "string", generated: MAX_CACHED_CHARS };

      validateWithSchema(small, "a");
      validateWithSchema(huge, "a");
      validateWithSchema(huge, "a");
      expect(compile).toHaveBeenCalledTimes(3);

      validateWithSchema(small, "a");
      expect(compile).toHaveBeenCalledTimes(3);
    });

    it("compiles a schema whose JSON text exceeds the size bound from the caller's object", () => {
      const compile = stubCompile();
      const schema = { $comment: uniqueComment(), description: "x".repeat(MAX_CACHED_CHARS) };

      validateWithSchema(schema, "a");
      validateWithSchema(schema, "a");
      expect(compile).toHaveBeenCalledTimes(2);
      expect(compile.mock.calls[1][0]).toBe(schema);
    });
  });
});
