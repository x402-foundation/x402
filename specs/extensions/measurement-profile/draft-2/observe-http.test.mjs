import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { observeHttp, summarizeHttp } from "./observe-http.mjs";
import { verifyHttpRecord } from "./replay.mjs";
import { jcs } from "../check-fixtures.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url));
test("all original draft-1 fixture bytes and the key set remain unchanged", () => {
  for (const file of JSON.parse(read("history.json")).files) {
    const bytes = read("../../../../" + file.path);
    assert.equal(bytes.length, file.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
  }
});
const cases = JSON.parse(read("cases.json"));
for (const sample of cases) {
  test(sample.name, () => {
    const result = observeHttp(sample.capture, sample.method);
    assert.deepEqual({ availability: result.availability.state, challenge_correctness: result.challenge_correctness.state,
      terms_source: result.terms_source, terms_agreement: result.terms_agreement }, sample.expect);
  });
}
const method = JSON.parse(read("method.json"));
const population = JSON.parse(read("population.json"));
const captures = JSON.parse(read("observations.json"));
test("timeout, 404 and header-only retain different denominators", () => {
  const result = summarizeHttp(population, captures, method);
  assert.deepEqual(result.checks, [
    { id: "x402.availability", level: "passive", checked: 3, failed: 1, not_measured: 0, coverage: "complete" },
    { id: "x402.challenge-correctness", level: "passive", checked: 2, failed: 1, not_measured: 1, coverage: "partial" },
  ]);
  assert.deepEqual(result.terms_source_counts, { header: 1, body: 0, both: 0, none: 1, unobserved: 1 });
  assert.equal(result.terms_source, "mixed");
});
test("missing captures and empty populations never become complete passes", () => {
  const result = summarizeHttp(population, [], method);
  assert(result.checks.every((check) => check.checked === 0 && check.not_measured === 3 && check.coverage === "unmeasured"));
  assert(summarizeHttp([], [], method).checks.every((check) => check.coverage === "unmeasured"));
});
test("duplicate or out-of-population captures are rejected", () => {
  assert.throws(() => summarizeHttp(population, [captures[0], captures[0]], method), /duplicate/);
  assert.throws(() => summarizeHttp(population, [{ ...captures[0], url: "https://outside.example/" }], method), /outside/);
});
test("malformed capture claims cannot silently become observations", () => {
  for (const changed of [{ ...captures[0], status: null }, { ...captures[0], header: { observed: false, value: "retained" } },
    { ...captures[2], error: undefined }, { ...captures[2], header: { observed: true, value: null } }]) {
    assert.throws(() => observeHttp(changed, method), TypeError);
  }
});
const keys = JSON.parse(read("../fixtures/key-set.json"));
const fixture = JSON.parse(read("fixtures/pass-http-partial.json"));
const bytes = Object.fromEntries(["population", "method", "observations"].map((name) => [name, read(name + ".json")]));
test("signed counts reproduce against exact pinned source bytes", () => {
  assert.equal(verifyHttpRecord(fixture, keys, bytes).verdict, "reproduced");
});
test("one-byte evidence mutation is rejected and original preserved", () => {
  const before = createHash("sha256").update(bytes.observations).digest("hex");
  const changed = { ...bytes, observations: Buffer.concat([bytes.observations, Buffer.from(" ")]) };
  assert.deepEqual(verifyHttpRecord(fixture, keys, changed), { verdict: "invalid_evidence", reason: "evidence_digest_mismatch", source: "observations" });
  assert.equal(createHash("sha256").update(bytes.observations).digest("hex"), before);
  assert.equal(verifyHttpRecord(fixture, keys, bytes).verdict, "reproduced");
});
test("a correctly re-signed false count remains invalid evidence", () => {
  const changed = structuredClone(fixture);
  changed.record.checks[1].failed = 0;
  delete changed.record.signature;
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
    createHash("sha256").update(`x402 measurement profile test key ${changed.record.kid}`).digest()]), format: "der", type: "pkcs8" });
  changed.record.signature = "ed25519:" + sign(null, Buffer.from(jcs(changed.record)), privateKey).toString("base64");
  changed.pointer.sha256 = createHash("sha256").update(jcs(changed.record)).digest("hex");
  assert.deepEqual(verifyHttpRecord(changed, keys, bytes), { verdict: "invalid_evidence", reason: "counts_mismatch", check: "x402.challenge-correctness" });
});
