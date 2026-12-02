import Ajv from "ajv/dist/2020.js";
import type { AnySchema, ValidateFunction } from "ajv/dist/2020.js";

const AJV_OPTIONS = { strict: false, allErrors: true };

/** Schemas can be client-controlled, so the cache is bounded by entry count and total size. */
export const MAX_CACHED_VALIDATORS = 256;

/**
 * Bound on the summed size of cached entries, where an entry's size is its schema's JSON text
 * length plus the length of the code Ajv generated for it. A cached validator retains up to about
 * three bytes per counted character.
 */
export const MAX_CACHED_CHARS = 8 * 1024 * 1024;

interface CacheEntry {
  validate: ValidateFunction;
  size: number;
}

/** Keyed by the schema's JSON text; Map insertion order serves as least-recently-used order. */
const validatorCache = new Map<string, CacheEntry>();
let cachedChars = 0;

/**
 * Checks whether a value is plain JSON, which `JSON.parse(JSON.stringify(value))` reproduces exactly.
 *
 * @param value - The value to check
 * @returns True if the value contains only strings, finite numbers other than -0, booleans, null,
 * dense arrays and plain objects whose own properties are all enumerable
 */
function isPlainJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    // JSON.stringify writes non-finite numbers as null and -0 as 0.
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (typeof value !== "object") {
    return false;
  }
  if (Array.isArray(value)) {
    // Own properties are exactly the indices plus `length`, so the array is dense.
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      Object.getOwnPropertyNames(value).length !== value.length + 1
    ) {
      return false;
    }
    for (let i = 0; i < value.length; i++) {
      if (!isPlainJson(value[i])) {
        return false;
      }
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  // Ajv reads non-enumerable keywords and JSON.stringify calls a non-enumerable toJSON, but
  // neither appears in Object.keys, so such objects cannot be keyed by their JSON text.
  const keys = Object.keys(value);
  return (
    keys.length === Object.getOwnPropertyNames(value).length &&
    keys.every(key => isPlainJson((value as Record<string, unknown>)[key]))
  );
}

/**
 * Returns the cache key for a schema: its JSON text, if the schema is plain JSON.
 *
 * @param schema - The JSON Schema
 * @returns The schema's JSON text, or undefined if the schema cannot be cached
 */
function cacheKey(schema: AnySchema): string | undefined {
  try {
    return isPlainJson(schema) ? JSON.stringify(schema) : undefined;
  } catch {
    // Circular or too deeply nested to walk. Ajv only traverses the keywords it applies, so it
    // may still compile the schema.
    return undefined;
  }
}

/**
 * Compiles a JSON Schema, reusing the validator compiled for an earlier schema with the same
 * JSON text. A fresh Ajv instance compiles the draft 2020-12 meta-schema before the schema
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
export function compileSchema(schema: AnySchema): ValidateFunction {
  const key = cacheKey(schema);
  if (key === undefined || key.length > MAX_CACHED_CHARS) {
    return new Ajv(AJV_OPTIONS).compile(schema);
  }

  const cached = validatorCache.get(key);
  if (cached) {
    validatorCache.delete(key);
    validatorCache.set(key, cached);
    return cached.validate;
  }

  // Ajv inlines a `$ref` target at every use, so the generated code, and the memory the
  // validator retains, can be far larger than the schema. Count the code generated for the
  // schema and its subschemas, but not for the meta-schema, which the validator does not retain.
  let size = key.length;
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
