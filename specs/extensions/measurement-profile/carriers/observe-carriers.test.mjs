import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { evaluate, jcs } from "../check-fixtures.mjs";
import { observeHttp } from "../draft-2/observe-http.mjs";
import { verifyHttpRecord } from "../draft-2/replay.mjs";
import { METHOD, observeCarriers, readNetworkMap, summarizeCarriers } from "./observe-carriers.mjs";
import { verifyCarrierRecord } from "./replay.mjs";

const read = (name) => readFileSync(new URL(name, import.meta.url));
const json = (name) => JSON.parse(read(name));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const U = "unmeasured";
const FIELDS = ["header_state", "body_state", "terms_present", "terms_agree", "carrier_mismatch", "carriers_disjoint", "body_sha256"];
const method = json("method.json");
const population = json("population.json");
const vectors = json("observations.json");
const cases = json("cases.json");
const keys = json("../fixtures/key-set.json");
const fixture = json("fixtures/pass-carriers.json");
const map = read("network-map.json");
const bytes = { population: read("population.json"), method: read("method.json"), observations: read("observations.json"), network_map: map };
const stated = (result, expect) => Object.fromEntries(Object.keys(expect).map((key) => [key,
  key === "challenge_reason" ? result.challenge_correctness.reason : ["availability", "challenge_correctness"].includes(key) ? result[key].state : result[key]]));

test("every file of the profile at the base revision keeps its bytes", () => {
  const base = json("base-files.json");
  assert.equal(base.files.length, 42);
  for (const file of base.files) {
    const content = read("../../../../" + file.path);
    assert.equal(content.length, file.bytes, file.path);
    assert.equal(sha(content), file.sha256, file.path);
  }
});
test("existing signed records keep their verdicts under the unmodified checker", () => {
  let total = 0;
  for (const directory of ["../fixtures/", "../draft-2/fixtures/"]) {
    for (const file of readdirSync(new URL(directory, import.meta.url)).filter((name) => name.endsWith(".json") && name !== "key-set.json")) {
      const { pointer, record, expect } = json(directory + file);
      const reason = evaluate(pointer, record, keys);
      assert.deepEqual(reason === null ? { verdict: "valid" } : { verdict: "invalid", reason }, expect, file);
      total += 1;
    }
  }
  assert.equal(total, 18);
});
test("the network map is the one pinned in the review thread, and the method declares it", () => {
  assert.equal(sha(map), "0e037db4f997cf610075fdaa821f3f1e357749cf287474ce39976917872c35db");
  assert.equal(method.network_map.sha256, sha(map));
  assert.equal(JSON.parse(map).version, "network-map/v1");
});
for (const vector of vectors) {
  test(`vector ${vector.name}`, () => {
    assert.deepEqual(stated(observeCarriers(vector, method, map), vector.expect), vector.expect);
  });
}
const supplied = (state) => typeof state === "object" ? Buffer.from(state.text) : { supplied: map, missing: null, altered: Buffer.concat([map, Buffer.from(" ")]) }[state];
for (const sample of cases) {
  test(`case ${sample.name}`, () => {
    assert.deepEqual(stated(observeCarriers(sample.capture, sample.method, supplied(sample.network_map)), sample.expect), sample.expect);
  });
}
test("every header state x body state has a vector", () => {
  const seen = new Set(vectors.filter((vector) => vector.status === 402).map((vector) => `${vector.expect.header_state}/${vector.expect.body_state}`));
  for (const header of ["challenge", "malformed", "absent", U]) {
    for (const body of ["challenge", "not_challenge", "not_json", "absent", U]) assert(seen.has(`${header}/${body}`), `${header}/${body}`);
  }
});
test("a location that was not read never becomes none, null or false", () => {
  for (const vector of vectors.filter((v) => v.status === 402 && (!v.header.observed || !v.body.observed))) {
    const result = observeCarriers(vector, method, map);
    for (const field of ["terms_present", "terms_agree", "carrier_mismatch", "carriers_disjoint"]) assert.equal(result[field], U, vector.name);
  }
  for (const data of [map, null]) {
    for (const vector of vectors) {
      const result = observeCarriers(vector, method, data);
      for (const [field, reason] of Object.entries(result.unmeasured)) assert(result[field] === U && reason.length > 0, vector.name);
      for (const field of FIELDS) assert(result[field] !== U || field in result.unmeasured, `${vector.name} ${field}`);
    }
  }
});
test("an absent network_map and a malformed pin have different reasons", () => {
  const { network_map: _, ...absent } = method;
  const pins = { absent, null: { ...method, network_map: null },
    uppercase: { ...method, network_map: { ...method.network_map, sha256: method.network_map.sha256.toUpperCase() } },
    short: { ...method, network_map: { ...method.network_map, sha256: method.network_map.sha256.slice(0, 63) } },
    no_uri: { ...method, network_map: { sha256: method.network_map.sha256 } } };
  assert.deepEqual(Object.fromEntries(Object.entries(pins).map(([name, m]) => [name, readNetworkMap(m, map).reason])), {
    absent: "network_map_undeclared", null: "network_map_undeclared", uppercase: "network_map_pin_malformed",
    short: "network_map_pin_malformed", no_uri: "network_map_pin_malformed" });
  for (const m of Object.values(pins)) assert.equal(summarizeCarriers(population, vectors, m, map).checks.every((check) => check.checked === 0), true);
});
test("a lost map leaves only the rows that reach the offer rung unmeasured", () => {
  const complete = summarizeCarriers(population, vectors, method, map);
  const lost = summarizeCarriers(population, vectors, method, null);
  assert.deepEqual(lost.network_map, { state: U, reason: "network_map_unavailable" });
  const moved = complete.observations.filter((row, index) => JSON.stringify(row) !== JSON.stringify(lost.observations[index]));
  assert.deepEqual(moved.map((row) => row.terms_agree).sort(), ["differ", "differ", "differ", "differ", "differ", "differ", "offer", "offer", "offer", U]);
  assert(lost.observations.every((row) => !["offer", "differ"].includes(row.terms_agree) && row.carriers_disjoint !== true));
  assert.equal(lost.by_document_source.both.terms_agree[U], 10);
  assert.equal(lost.by_document_source.both.terms_agree.null, complete.by_document_source.both.terms_agree.null);
  assert.equal(lost.checks[1].failed, complete.checks[1].failed);
  assert.equal(lost.checks[1].checked, complete.checks[1].checked - 6);
});
test("aggregates keep the read source, shared bodies and per-origin header presence", () => {
  const result = summarizeCarriers(population, vectors, method, map);
  assert.deepEqual(result.checks, [
    { id: "x402.availability", level: "passive", checked: 52, failed: 1, not_measured: 1, coverage: "partial" },
    { id: "x402.challenge-correctness", level: "passive", checked: 32, failed: 18, not_measured: 21, coverage: "partial" },
  ]);
  assert.equal(result.answered_402, 49);
  assert.deepEqual(Object.fromEntries(Object.entries(result.by_document_source).map(([source, table]) => [source, table.responses])),
    { both: 40, header: 3, body: 5, unobserved: 1 });
  assert.deepEqual(result.by_document_source.both.terms_present, { both: 14, header_only: 5, body_only: 8, none: 13, [U]: 0 });
  assert.deepEqual(result.by_document_source.both.terms_agree, { bytes: 3, json: 1, offer: 3, differ: 6, one_sided: 13, null: 13, [U]: 1 });
  assert.deepEqual(result.by_document_source.both.carrier_mismatch,
    { header_superset: 1, header_subset: 1, disjoint: 3, partial_overlap: 1, null: 33, [U]: 1 });
  assert.equal(result.by_document_source.both.carrier_versions["2/1"], 6);
  assert.deepEqual(result.by_document_source.body.terms_present, { both: 0, header_only: 0, body_only: 0, none: 0, [U]: 5 });
  assert.deepEqual(result.body_duplicates.map(({ bytes, count, origins }) => ({ bytes, count, origins })),
    [{ bytes: 53, count: 8, origins: 2 }, { bytes: 55, count: 3, origins: 1 }, { bytes: 57, count: 2, origins: 2 }]);
  assert.deepEqual(result.body_duplicates.find((entry) => entry.bytes === 57),
    { sha256: "491589a05200b26feeb26168097fd874ac4de8cb7c8f01750325cc5e92d7e1d7", bytes: 57, count: 2, origins: 2 });
  assert.deepEqual(result.header_presence, [
    { origin: "https://errors-a.example", header_present_paths: 0, paths_observed: 1, paths_unobserved: 0 },
    { origin: "https://errors-b.example", header_present_paths: 0, paths_observed: 1, paths_unobserved: 0 },
    { origin: "https://noheader.example", header_present_paths: 0, paths_observed: 2, paths_unobserved: 0 },
    { origin: "https://other.example", header_present_paths: 0, paths_observed: 1, paths_unobserved: 0 },
    { origin: "https://query.example", header_present_paths: 1, paths_observed: 1, paths_unobserved: 0 },
    { origin: "https://route.example", header_present_paths: 1, paths_observed: 2, paths_unobserved: 0 },
    { origin: "https://seller.example", header_present_paths: 27, paths_observed: 34, paths_unobserved: 5 },
  ]);
});
test("header_presence counts distinct routes, and a route is present if any row that read the header found one", () => {
  const rows = vectors.filter((vector) => vector.url.startsWith("https://query.example/item?"));
  assert.equal(rows.length, 3);
  const host = (captures) => summarizeCarriers(captures.map((c) => c.url), captures, method, map).header_presence;
  assert.deepEqual(host(rows), [{ origin: "https://query.example", header_present_paths: 1, paths_observed: 1, paths_unobserved: 0 }]);
  // Row order does not change the result, and a route whose only reading found no header stays at 0 / 1.
  assert.deepEqual(host([...rows].reverse()), host(rows));
  assert.deepEqual(host([rows[1], rows[2]]), [{ origin: "https://query.example", header_present_paths: 0, paths_observed: 1, paths_unobserved: 0 }]);
  assert.deepEqual(host([rows[2]]), [{ origin: "https://query.example", header_present_paths: 0, paths_observed: 0, paths_unobserved: 1 }]);
});
test("neither reducer reinterprets evidence pinned to the other method", () => {
  const envelope = json("../draft-2/method.json");
  assert.equal(observeHttp(vectors[0], method).challenge_correctness.reason, "definition_missing");
  assert.equal(observeCarriers(vectors[0], envelope, map).challenge_correctness.reason, "definition_missing");
  assert.equal(verifyHttpRecord(fixture, keys, bytes).reason, "definition_missing");
  const draft2 = json("../draft-2/fixtures/pass-http-partial.json");
  const draft2Bytes = Object.fromEntries(["population", "method", "observations"].map((name) => [name, read(`../draft-2/${name}.json`)]));
  assert.equal(verifyCarrierRecord(draft2, keys, { ...draft2Bytes, network_map: map }).reason, "definition_missing");
  assert.equal(verifyHttpRecord(draft2, keys, draft2Bytes).verdict, "reproduced");
});
test("the signed record pins the vector file and its counts reproduce", () => {
  assert.equal(fixture.record.profile, "x402-measurement-profile/draft-2");
  assert.equal(fixture.record.definition.observations.sha256, sha(bytes.observations));
  assert.equal(JSON.parse(bytes.method).id, METHOD);
  assert.equal(verifyCarrierRecord(fixture, keys, bytes).verdict, "reproduced");
});
test("missing or altered evidence is never reproduced", () => {
  const altered = (name) => ({ ...bytes, [name]: Buffer.concat([bytes[name], Buffer.from(" ")]) });
  assert.deepEqual(verifyCarrierRecord(fixture, keys, altered("observations")), { verdict: "invalid_evidence", reason: "evidence_digest_mismatch", source: "observations" });
  assert.deepEqual(verifyCarrierRecord(fixture, keys, altered("network_map")), { verdict: "invalid_evidence", reason: "evidence_digest_mismatch", source: "network_map" });
  assert.deepEqual(verifyCarrierRecord(fixture, keys, { ...bytes, network_map: undefined }), { verdict: "not_evaluated", reason: "evidence_unavailable", source: "network_map" });
});
test("a correctly re-signed false count remains invalid evidence", () => {
  const changed = structuredClone(fixture);
  changed.record.checks[1].failed = 0;
  delete changed.record.signature;
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"),
    createHash("sha256").update(`x402 measurement profile test key ${changed.record.kid}`).digest()]), format: "der", type: "pkcs8" });
  changed.record.signature = "ed25519:" + sign(null, Buffer.from(jcs(changed.record)), privateKey).toString("base64");
  changed.pointer.sha256 = sha(jcs(changed.record));
  assert.deepEqual(verifyCarrierRecord(changed, keys, bytes), { verdict: "invalid_evidence", reason: "counts_mismatch", check: "x402.challenge-correctness" });
});
test("the vectors that state body_sha256 or network_map_sha256 agree with the bytes and the map", () => {
  const bodies = vectors.filter((vector) => "body_sha256" in vector.expect);
  assert.deepEqual(bodies.map((vector) => vector.name), ["error-body-57-first-origin", "error-body-57-second-origin"]);
  for (const vector of bodies) assert.equal(vector.expect.body_sha256, sha(Buffer.from(vector.body.value, "utf8")));
  assert.notEqual(new URL(bodies[0].url).origin, new URL(bodies[1].url).origin);
  const mapped = vectors.filter((vector) => "network_map_sha256" in vector.expect);
  assert.deepEqual(mapped.map((vector) => [vector.name, vector.expect.terms_agree, vector.expect.network_map_sha256]),
    [["both-offer-records-map-digest", "offer", sha(map)]]);
});
test("the three published vectors keep their header and body bytes", () => {
  const published = vectors.filter((vector) => vector.published_as);
  assert.deepEqual(published.map((vector) => vector.published_as), ["valid_v2_header_error_only_json_body", "header_base64_not_json", "no_header_error_only_json_body"]);
  assert.deepEqual(published.map((vector) => sha(JSON.stringify([vector.header.value, vector.body.value]))), [
    sha(JSON.stringify([published[0].header.value, "{\"error\":\"Payment required to access this resource.\"}"])),
    sha(JSON.stringify(["cGF5bWVudCByZXF1aXJlZA==", "Payment Required"])),
    sha(JSON.stringify([null, "{\"error\":\"Payment required to access this resource.\"}"])),
  ]);
});
