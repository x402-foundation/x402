// Checks every fixture in ./fixtures against the verdict and reason code it states.
// Node.js 18+ built-ins only.
//   node check-fixtures.mjs           check every fixture
//   node check-fixtures.mjs --write   re-sign and re-pin every fixture after an edit
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PROFILE = "x402-measurement-profile/draft-1";
const PROBE_LEVELS = ["listing", "unpaid_request", "paid_call", "chain_read", "permissioned"];
const UNITS = ["host", "resource", "payment_option", "payment", "wallet"];
const TERMS_SOURCES = ["payment_required", "listing", "none"];
const NEXT_PROFILE = "x402-measurement-profile/draft-2";
const NEXT_TERMS_SOURCES = ["header", "body", "both", "listing", "none", "mixed", "unobserved"];
// The profile's check table: each check's fixed level, and whether its failure
// definition is fixed in this draft.
const CHECKS = {
  "x402.payto-nonzero": { level: "passive", defined: true },
  "x402.replay-protection": { level: "permissioned", defined: true },
  "x402.settle-idempotency": { level: "permissioned", defined: true },
  "x402.payto-key-storage": { level: "permissioned", defined: false },
};
const NEXT_CHECKS = {
  ...CHECKS,
  "x402.availability": { level: "passive", defined: true, probes: ["unpaid_request"] },
  "x402.challenge-correctness": { level: "passive", defined: true, probes: ["unpaid_request"] },
};

// TEST KEYS ONLY. Each private key is derived from a public string so anyone can
// regenerate the fixtures. Never use them for anything else.
const TEST_KIDS = ["did:web:publisher.example#test-key-1", "did:web:publisher.example#test-key-2"];
const testPrivateKey = (kid) =>
  createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      createHash("sha256").update(`x402 measurement profile test key ${kid}`).digest(),
    ]),
    format: "der",
    type: "pkcs8",
  });

const root = fileURLToPath(new URL(".", import.meta.url));
const keySetPath = join(root, "fixtures", "key-set.json");

// RFC 8785 (JCS): members sorted by UTF-16 code units, ECMAScript serialisation of
// strings and numbers, no whitespace. Reject invalid Unicode before hashing.
function validUnicodeString(s) {
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0xd800 && cp <= 0xdfff) || (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xffff) >= 0xfffe) return false;
  }
  return true;
}
function validUnicodeTree(value) {
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string" && !validUnicodeString(v)) return false;
    if (Array.isArray(v)) { for (const item of v) stack.push(item); }
    else if (v !== null && typeof v === "object") {
      for (const [key, item] of Object.entries(v)) { if (!validUnicodeString(key)) return false; stack.push(item); }
    }
  }
  return true;
}
export function jcs(value) {
  if (!validUnicodeTree(value)) throw new TypeError("invalid_unicode");
  return serializeJcs(value);
}

function serializeJcs(value) {
  if (Array.isArray(value)) return `[${value.map(serializeJcs).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const members = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${serializeJcs(value[k])}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value);
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const isPin = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const hasOnly = (obj, allowed) => Object.keys(obj).every((k) => allowed.includes(k));
const isTime = (v) =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(v).toISOString() === v.replace("Z", ".000Z");

function withoutSignature(record) {
  const { signature, ...rest } = record;
  return rest;
}

// Shape and type errors. A missing member is left to the requirement that needs it.
function isMalformed(r) {
  if (!isObject(r) || ![PROFILE, NEXT_PROFILE].includes(r.profile)) return true;
  const next = r.profile === NEXT_PROFILE;
  if (!hasOnly(r, ["profile", "kid", "definition", "checks", "not_measured", "signature"])) return true;
  if ("kid" in r && typeof r.kid !== "string") return true;
  if ("signature" in r && typeof r.signature !== "string") return true;
  const d = r.definition;
  if (d !== undefined) {
    if (!isObject(d) || !hasOnly(d, ["probe_level", "unit", "population", "as_of", "terms_source", ...(next ? ["method", "observations"] : [])])) return true;
    if ("probe_level" in d && !PROBE_LEVELS.includes(d.probe_level)) return true;
    if ("unit" in d && !UNITS.includes(d.unit)) return true;
    if ("terms_source" in d && !(next ? NEXT_TERMS_SOURCES : TERMS_SOURCES).includes(d.terms_source)) return true;
    for (const name of ["method", "observations"]) {
      if (name in d && (!isObject(d[name]) || !hasOnly(d[name], ["uri", "sha256"]) || typeof d[name].uri !== "string")) return true;
    }
    if ("as_of" in d && !isTime(d.as_of)) return true;
    const p = d.population;
    if (p !== undefined && (!isObject(p) || !hasOnly(p, ["uri", "sha256", "size"]))) return true;
    if (p !== undefined && (typeof p.uri !== "string" || ("size" in p && !isCount(p.size)))) return true;
  }
  if (!Array.isArray(r.checks) || !Array.isArray(r.not_measured)) return true;
  const ids = new Set();
  for (const c of [...r.checks, ...r.not_measured]) {
    if (!isObject(c) || typeof c.id !== "string" || !["passive", "permissioned"].includes(c.level)) return true;
    if (ids.has(c.id)) return true;
    ids.add(c.id);
  }
  for (const c of r.checks) {
    if (!hasOnly(c, ["id", "level", "checked", "failed"]) || !isCount(c.checked) || !isCount(c.failed)) return true;
    if (c.failed > c.checked || (isCount(d?.population?.size) && c.checked > d.population.size)) return true;
  }
  return r.not_measured.some((c) => !hasOnly(c, ["id", "level"]));
}

// Returns null for a valid record, otherwise one reason code. The rules run in
// the order the profile states, so each record gets exactly one reason.
export function evaluate(pointer, record, keySet) {
  if (!validUnicodeTree(record) || !validUnicodeTree(pointer) || !validUnicodeTree(keySet)) return "invalid_unicode";
  if (isMalformed(record)) return "malformed";

  // Requirement 2: pin the bytes.
  if (!isObject(pointer) || !isPin(pointer.sha256)) return "not_pinned";
  const population = record.definition?.population;
  if (population !== undefined && !isPin(population.sha256)) return "not_pinned";
  for (const name of ["method", "observations"]) {
    if (record.definition?.[name] !== undefined && !isPin(record.definition[name].sha256)) return "not_pinned";
  }
  if (pointer.sha256 !== sha256(jcs(record))) return "digest_mismatch";

  // Requirement 1: name the signing key, and verify with that key only.
  if (record.kid === undefined) return "key_not_named";
  const named = keySet.keys.filter((k) => k.kid === record.kid);
  if (named.length !== 1) return "key_unresolvable";
  const sig = /^ed25519:([A-Za-z0-9+/]{86}==)$/.exec(record.signature ?? "");
  if (!sig) return "signature_invalid";
  const { kty, crv, x } = named[0];
  const publicKey = createPublicKey({ key: { kty, crv, x }, format: "jwk" });
  const message = Buffer.from(jcs(withoutSignature(record)), "utf8");
  if (!verify(null, message, publicKey, Buffer.from(sig[1], "base64"))) return "signature_invalid";

  // Requirement 4: state the definition.
  const d = record.definition;
  const complete =
    isObject(d) &&
    ["probe_level", "unit", "as_of", "terms_source"].every((k) => k in d) &&
    isObject(d.population) &&
    isCount(d.population.size);
  if (!complete) return "definition_incomplete";
  const checks = record.profile === NEXT_PROFILE ? NEXT_CHECKS : CHECKS;
  if (record.checks.some((c) => !checks[c.id]?.defined)) return "definition_missing";
  if (record.not_measured.some((c) => !checks[c.id])) return "definition_missing";
  const httpChecks = record.checks.filter((c) => checks[c.id].probes);
  if (httpChecks.length && (!isObject(d.method) || !isObject(d.observations))) return "definition_incomplete";
  if (httpChecks.length && d.unit !== "resource") return "definition_mismatch";
  if (record.profile === NEXT_PROFILE && d.terms_source === "mixed" && !isObject(d.observations)) return "definition_incomplete";

  // Requirement 3: say what was not measured.
  if ([...record.checks, ...record.not_measured].some((c) => c.level !== checks[c.id].level)) {
    return "level_mismatch";
  }
  if (d.probe_level !== "permissioned" && record.checks.some((c) => c.level === "permissioned")) {
    return "result_above_probe_level";
  }
  if (httpChecks.some((c) => !checks[c.id].probes.includes(d.probe_level))) return "result_above_probe_level";
  return null;
}

function main() {
  const arg = process.argv.indexOf("--fixtures");
  const dir = arg === -1 ? join(root, "fixtures") : resolve(root, process.argv[arg + 1] ?? "fixtures");
  const fixtureFiles = readdirSync(dir)
    .filter((f) => f.endsWith(".json") && f !== "key-set.json")
    .sort();

  if (process.argv.includes("--write")) {
    const keys = TEST_KIDS.map((kid) => ({ kid, ...createPublicKey(testPrivateKey(kid)).export({ format: "jwk" }) }));
    writeFileSync(keySetPath, `${JSON.stringify({ keys }, null, 2)}\n`);
    for (const file of fixtureFiles) {
      const fixture = JSON.parse(readFileSync(join(dir, file), "utf8"));
      const record = withoutSignature(fixture.record);
      const signature = sign(null, Buffer.from(jcs(record), "utf8"), testPrivateKey(fixture.signed_with));
      fixture.record = { ...record, signature: `ed25519:${signature.toString("base64")}` };
      const pinned = fixture.digest_input === "indented" ? JSON.stringify(fixture.record, null, 2) : jcs(fixture.record);
      fixture.pointer.sha256 = sha256(pinned);
      writeFileSync(join(dir, file), `${JSON.stringify(fixture, null, 2)}\n`);
    }
    console.log(`wrote key-set.json and ${fixtureFiles.length} fixtures`);
  }

  const keySet = JSON.parse(readFileSync(keySetPath, "utf8"));
  let failures = 0;
  for (const file of fixtureFiles) {
    const { pointer, record, expect } = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const reason = evaluate(pointer, record, keySet);
    const got = reason === null ? "valid" : `invalid ${reason}`;
    const want = expect.verdict === "valid" ? "valid" : `invalid ${expect.reason}`;
    const ok = got === want && (expect.verdict === "valid") === (expect.reason === undefined);
    if (!ok) failures += 1;
    console.log(`${ok ? "ok  " : "FAIL"}  ${file.padEnd(28)} ${got}${ok ? "" : `  (fixture states: ${want})`}`);
  }
  console.log(`${fixtureFiles.length} fixtures, ${fixtureFiles.length - failures} reach their stated verdict`);
  process.exitCode = failures === 0 ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
