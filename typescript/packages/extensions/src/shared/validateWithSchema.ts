import Ajv from "ajv/dist/2020.js";
import type { AnySchema, ErrorObject, ValidateFunction } from "ajv/dist/2020.js";

const AJV_OPTIONS = { strict: false, allErrors: true };

/** Schemas can be client-controlled, so the cache is bounded by entry count and total size. */
export const MAX_CACHED_VALIDATORS = 256;

/**
 * Bound on the summed size of cached entries. An entry's size is its schema's JSON text length,
 * plus JSON_VALUE_CHARS for each value in the schema, plus the length of the code Ajv generated
 * for it. A cached entry retains up to about three bytes per counted character.
 */
export const MAX_CACHED_CHARS = 8 * 1024 * 1024;

/**
 * Characters charged for each JSON value (object, array, string, number, boolean or null) in a
 * cached schema, for the memory of the parsed copy the validator keeps. An empty object costs
 * about 64 bytes in that copy, against 3 characters of JSON text.
 */
export const JSON_VALUE_CHARS = 32;

/** The result of validating data against a JSON Schema. */
export interface SchemaValidationResult {
  /** Whether the data is valid. */
  valid: boolean;
  /** Ajv's errors when the data is invalid. */
  errors: ErrorObject[] | null | undefined;
}

interface CacheEntry {
  validate: ValidateFunction;
  size: number;
}

/** Keyed by the schema's JSON text; Map insertion order serves as least-recently-used order. */
const validatorCache = new Map<string, CacheEntry>();
let cachedChars = 0;

/**
 * Counts the values in a schema that `JSON.parse(JSON.stringify(schema))` reproduces exactly.
 *
 * @param value - The value to count
 * @returns The number of values, or -1 if the value contains anything other than strings,
 * finite numbers other than -0, booleans, null, arrays without holes and objects with
 * `Object.prototype` whose own properties are all enumerable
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
  let children: unknown[];
  if (Array.isArray(value)) {
    // Iterating reads a hole as undefined, so sparse arrays are rejected below.
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return -1;
    }
    children = value;
  } else {
    // Ajv compares object values by constructor, and the parsed copy's objects have
    // Object.prototype, so objects with any other prototype (including null) are not cached.
    if (Object.getPrototypeOf(value) !== Object.prototype) {
      return -1;
    }
    // Ajv reads non-enumerable keywords and JSON.stringify calls a non-enumerable toJSON, but
    // neither appears in Object.keys, so such objects cannot be keyed by their JSON text.
    const keys = Object.keys(value);
    if (keys.length !== Object.getOwnPropertyNames(value).length) {
      return -1;
    }
    children = keys.map(key => (value as Record<string, unknown>)[key]);
  }
  let count = 1;
  for (const child of children) {
    const childCount = countJsonValues(child);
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
 * Schemas that are not plain JSON, or larger than the cache's size bound, are compiled without
 * the cache. Compile errors are thrown to the caller and not cached.
 *
 * @param schema - The JSON Schema to compile
 * @returns A validator for the schema
 */
function getValidator(schema: AnySchema): ValidateFunction {
  const cacheable = cacheKey(schema);
  if (cacheable === undefined || cacheable.size > MAX_CACHED_CHARS) {
    return new Ajv(AJV_OPTIONS).compile(schema);
  }
  const { key } = cacheable;

  const cached = validatorCache.get(key);
  if (cached) {
    validatorCache.delete(key);
    validatorCache.set(key, cached);
    return cached.validate;
  }

  // Ajv inlines a `$ref` target at every use, so the generated code, and the memory the
  // validator retains, can be far larger than the schema. Count the code generated for the
  // schema and its subschemas, but not for the meta-schema, which the validator does not retain.
  let size = cacheable.size;
  const ajv = new Ajv({
    ...AJV_OPTIONS,
    code: {
      process: (code, env) => {
        if (!env?.root.meta) {
          size += code.length;
        }
        return code;
      },
    },
  });
  const validate = ajv.compile(JSON.parse(key));
  if (size > MAX_CACHED_CHARS) {
    return validate;
  }

  validatorCache.set(key, { validate, size });
  cachedChars += size;
  while (validatorCache.size > MAX_CACHED_VALIDATORS || cachedChars > MAX_CACHED_CHARS) {
    const [oldestKey, oldest] = validatorCache.entries().next().value as [string, CacheEntry];
    validatorCache.delete(oldestKey);
    cachedChars -= oldest.size;
  }
  return validate;
}

/**
 * Clears the errors Ajv keeps from the last call on a validator and on each function it compiled
 * for a `$ref` target, which a cached validator would otherwise retain.
 *
 * @param validate - The validator
 */
function clearErrors(validate: ValidateFunction): void {
  validate.errors = null;
  const SchemaEnv = validate.schemaEnv.constructor;
  const seen = new Set<object>();
  const visit = (env: ValidateFunction["schemaEnv"]): void => {
    if (seen.has(env)) {
      return;
    }
    seen.add(env);
    if (env.validate) {
      env.validate.errors = null;
    }
    // A `$ref` target is stored here as a compiled environment, or as its schema if inlined.
    for (const ref of Object.values(env.root.refs)) {
      if (ref instanceof SchemaEnv) {
        visit(ref as ValidateFunction["schemaEnv"]);
      }
    }
  };
  visit(validate.schemaEnv);
}

/**
 * Validates data against a JSON Schema with Ajv (`strict: false`, `allErrors: true`), reusing a
 * cached validator for a schema with the same JSON text.
 *
 * Ajv keeps the last call's errors on the validator and on each function it compiled for a
 * `$ref` target, so they are returned to the caller and then cleared.
 *
 * @param schema - The JSON Schema
 * @param data - The data to validate
 * @returns Whether the data is valid, and Ajv's errors if not
 */
export function validateWithSchema(schema: AnySchema, data: unknown): SchemaValidationResult {
  const validate = getValidator(schema);
  try {
    // A schema with `$async: true` returns a promise here, which callers treat as valid, as
    // they did before the cache.
    const valid = validate(data) as boolean;
    return { valid, errors: validate.errors };
  } finally {
    clearErrors(validate);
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
