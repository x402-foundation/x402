import Ajv from "ajv/dist/2020.js";
import type { AnySchema, ErrorObject, ValidateFunction } from "ajv/dist/2020.js";

const AJV_OPTIONS = { strict: false, allErrors: true };

/**
 * Schemas can be client-controlled, so the cache is bounded by entry count and total size. V8
 * optimizes validators that are called often, which costs memory per entry and per counted
 * character that a fresh compile per call never reaches, so both bounds stay small.
 */
export const MAX_CACHED_VALIDATORS = 64;

/**
 * Bound on the summed size of cached entries. An entry's size is its schema's JSON text length,
 * plus JSON_VALUE_CHARS for each value in the schema, plus the length of the code Ajv generated
 * for it, plus REGEXP_SOURCE_CHARS for each character of its regular expressions. A cached entry
 * retains about three bytes per counted character (four for text outside Latin-1), plus a fixed
 * overhead of about 20 KiB for its Ajv instance's compiled functions, and more once optimized.
 * A typical Bazaar discovery schema counts about 14,000 characters.
 */
export const MAX_CACHED_CHARS = 2 * 1024 * 1024;

/**
 * Characters charged for each JSON value (object, array, string, number, boolean or null) in a
 * cached schema, for the memory of the parsed copy the validator keeps. An empty object costs
 * about 64 bytes in that copy, against 3 characters of JSON text.
 */
export const JSON_VALUE_CHARS = 32;

/**
 * Characters charged for each character of a regular expression's source in a cached schema
 * (`pattern`, `patternProperties`). V8 keeps compiled code for a regular expression once it has
 * run, up to about 1.7 KB per source character for Unicode property escapes such as `\p{L}`.
 */
export const REGEXP_SOURCE_CHARS = 1024;

/** The result of validating data against a JSON Schema. */
export interface SchemaValidationResult {
  /** Whether the data is valid. */
  valid: boolean;
  /** Ajv's errors when the data is invalid. */
  errors: ErrorObject[] | null | undefined;
}

type SchemaEnv = ValidateFunction["schemaEnv"];

interface CacheEntry {
  validate: ValidateFunction;
  size: number;
  /** Every schema environment this entry's Ajv instance compiled, meta-schemas included. */
  compiled: SchemaEnv[];
}

/** Keyed by the schema's JSON text; Map insertion order serves as least-recently-used order. */
const validatorCache = new Map<string, CacheEntry>();
let cachedChars = 0;

/**
 * Counts the values in a schema that `JSON.parse(JSON.stringify(schema))` reproduces exactly.
 *
 * @param value - The value to count
 * @returns The number of values, or -1 if the value contains anything other than strings,
 * finite numbers other than -0, booleans, null, arrays with `Array.prototype` and without holes
 * or named properties, and objects with `Object.prototype`, whose own properties are all
 * enumerable data properties (no getters) and no symbol-keyed properties, or if it contains an
 * object with its own
 * `constructor`, `valueOf` or `toString` property, or an `$id` that is not a string or contains
 * `*` followed by `/`
 */
function countJsonValues(value: unknown): number {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return 1;
  }
  if (typeof value === "number") {
    // JSON.stringify writes non-finite numbers as null and -0 as 0.
    return Number.isFinite(value) && !Object.is(value, -0) ? 1 : -1;
  }
  if (typeof value !== "object") {
    return -1;
  }
  // Ajv compares object values by constructor, and the parsed copy's objects and arrays have the
  // default prototypes, so values with any other prototype (including null) are not cached.
  const isArray = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (isArray ? Array.prototype : Object.prototype)) {
    return -1;
  }
  // JSON.stringify drops symbol-keyed properties, but Ajv can use some, such as an array's own
  // Symbol.iterator when it loops over a large `enum`.
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return -1;
  }
  // An array's own properties must be exactly its indices plus `length`: no holes, and no named
  // properties, which JSON.stringify drops but a `$ref` pointer can reach. Each index is read
  // below, so a hole fails there even when a named property makes up the count.
  const names = Object.getOwnPropertyNames(value);
  if (isArray && names.length !== value.length + 1) {
    return -1;
  }
  let count = 1;
  const length = isArray ? value.length : names.length;
  for (let i = 0; i < length; i++) {
    const name = isArray ? String(i) : names[i];
    // Ajv reads non-enumerable keywords and JSON.stringify calls a non-enumerable toJSON, but
    // JSON.stringify skips them. The value is read from the property's descriptor, so a getter,
    // which can return a different value each time Ajv reads it, is never called: its
    // descriptor has no value, which counts as undefined.
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor?.enumerable) {
      return -1;
    }
    // Ajv compares `const` and `enum` values with fast-deep-equal, which returns true at once for
    // the same object but reads these properties when comparing a copy: an object-valued
    // `constructor` makes the copy unequal, and calling a `valueOf` or `toString` throws. Data
    // that shares objects with the schema would then validate differently against the copy.
    if (name === "constructor" || name === "valueOf" || name === "toString") {
      return -1;
    }
    // With the `code.process` option the cache sets, Ajv writes each compiled schema's `$id` into
    // a `/* */` comment in the generated code, so an `$id` that could end that comment early
    // must not be compiled with that option.
    if (
      name === "$id" &&
      (typeof descriptor.value !== "string" || descriptor.value.includes("*/"))
    ) {
      return -1;
    }
    const childCount = countJsonValues(descriptor.value);
    if (childCount < 0) {
      return -1;
    }
    count += childCount;
  }
  return count;
}

/**
 * Returns the cache key for a schema and the size charged for it before code generation.
 *
 * @param schema - The JSON Schema
 * @returns The schema's JSON text and its size, or undefined if the schema cannot be cached
 */
function cacheKey(schema: AnySchema): { key: string; size: number } | undefined {
  try {
    const values = countJsonValues(schema);
    if (values < 0) {
      return undefined;
    }
    const key = JSON.stringify(schema);
    return { key, size: key.length + values * JSON_VALUE_CHARS };
  } catch {
    // Circular or too deeply nested to walk. Ajv only traverses the keywords it applies, so it
    // may still compile the schema.
    return undefined;
  }
}

/**
 * Returns a validator for a JSON Schema, reusing the one compiled for an earlier schema with the
 * same JSON text. A fresh Ajv instance compiles the draft 2020-12 meta-schema before the schema
 * itself, which costs milliseconds of blocking CPU per call.
 *
 * Each cached validator has its own Ajv instance, because a shared instance rejects a second
 * schema with the same `$id` and returns its stale validator for a schema object mutated since
 * it was compiled. The validator is compiled from a copy parsed from the cache key, because Ajv
 * reads some keyword values (such as an object `const`) from the schema object at validation
 * time, so a caller mutating its schema later must not change a cached validator.
 *
 * Schemas that are not plain JSON, asynchronous (`$async`), or larger than the cache's size bound
 * are compiled without the cache. Compile errors are thrown to the caller and not cached.
 *
 * @param schema - The JSON Schema to compile
 * @returns A validator for the schema, and its cache entry if it is cached
 */
function getValidator(schema: AnySchema): { validate: ValidateFunction; entry?: CacheEntry } {
  const cacheable = cacheKey(schema);
  // An asynchronous validator keeps running after the call returns its promise, reading the
  // schema and setting state on its functions after the call, so it is compiled from the
  // caller's object as before. Ajv rejects `$async` anywhere but at the root of a compiled schema
  // that is itself asynchronous, so checking the root finds every one.
  if (
    cacheable === undefined ||
    cacheable.size > MAX_CACHED_CHARS ||
    (typeof schema === "object" && (schema as { $async?: unknown }).$async)
  ) {
    return { validate: new Ajv(AJV_OPTIONS).compile(schema) };
  }
  const { key } = cacheable;

  const cached = validatorCache.get(key);
  if (cached) {
    validatorCache.delete(key);
    validatorCache.set(key, cached);
    return { validate: cached.validate, entry: cached };
  }

  // Ajv inlines a `$ref` target at every use, so the generated code, and the memory the
  // validator retains, can be far larger than the schema. Count the code generated for the
  // schema and its subschemas, but not for the meta-schema, which is compiled for every instance.
  // Record every environment the instance compiles, so state Ajv keeps between calls can be
  // reset. That includes meta-schemas, whose functions run when a schema references one.
  // Regular expressions are built while a function's code is generated, so their charge is
  // held until that function's code is processed, and dropped for meta-schema functions.
  let size = cacheable.size;
  let regExpChars = 0;
  const compiled: SchemaEnv[] = [];
  const regExp = Object.assign(
    (source: string, flags: string) => {
      regExpChars += source.length * REGEXP_SOURCE_CHARS;
      return new RegExp(source, flags);
    },
    { code: "new RegExp" },
  );
  const ajv = new Ajv({
    ...AJV_OPTIONS,
    code: {
      regExp,
      process: (code, env) => {
        if (env) {
          compiled.push(env);
        }
        if (!env?.root.meta) {
          size += code.length + regExpChars;
        }
        regExpChars = 0;
        return code;
      },
    },
  });
  const validate = ajv.compile(JSON.parse(key));
  if (size > MAX_CACHED_CHARS) {
    return { validate };
  }

  const entry = { validate, size, compiled };
  validatorCache.set(key, entry);
  cachedChars += size;
  while (validatorCache.size > MAX_CACHED_VALIDATORS || cachedChars > MAX_CACHED_CHARS) {
    const [oldestKey, oldest] = validatorCache.entries().next().value as [string, CacheEntry];
    validatorCache.delete(oldestKey);
    cachedChars -= oldest.size;
  }
  return { validate, entry };
}

/**
 * Resets the state Ajv keeps from the last call on each function a cached entry's instance compiled:
 * its errors, and the data property names it records for `unevaluatedProperties`. Ajv resets the
 * latter to undefined itself at the start of the next call. The item count it records for
 * `unevaluatedItems` is a number, so it is left alone.
 *
 * @param entry - The cache entry
 */
function resetCallState(entry: CacheEntry): void {
  for (const env of entry.compiled) {
    const validate = env.validate;
    if (!validate) {
      continue;
    }
    validate.errors = null;
    const evaluated = validate.evaluated;
    if (evaluated?.dynamicProps) {
      evaluated.props = undefined;
    }
  }
}

/**
 * Validates data against a JSON Schema with Ajv (`strict: false`, `allErrors: true`), reusing a
 * cached validator for a schema with the same JSON text.
 *
 * Ajv keeps the last call's errors and some data-derived state on each compiled function, which a
 * cached validator would retain, so the errors are returned to the caller and that state is reset.
 *
 * @param schema - The JSON Schema
 * @param data - The data to validate
 * @returns Whether the data is valid, and Ajv's errors if not
 */
export function validateWithSchema(schema: AnySchema, data: unknown): SchemaValidationResult {
  const { validate, entry } = getValidator(schema);
  try {
    const valid = validate(data) as boolean;
    return { valid, errors: validate.errors };
  } finally {
    if (entry) {
      resetCallState(entry);
    }
  }
}

/**
 * Reports the cache's current entry count and counted size, for tests.
 *
 * @returns The number of cached validators and their summed size
 */
export function getValidatorCacheStats(): { entries: number; chars: number } {
  return { entries: validatorCache.size, chars: cachedChars };
}
