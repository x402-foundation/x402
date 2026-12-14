import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluate } from "../check-fixtures.mjs";
import { observeCarriers, summarizeCarriers } from "./observe-carriers.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const bytes = (path) => readFileSync(root + path);
const read = (path) => JSON.parse(bytes(path));
const python = JSON.parse(execFileSync("python3", [root + "check-python.py"], { encoding: "utf8", maxBuffer: 1 << 26 }));
const fixture = read("fixtures/pass-carriers.json");
const reason = evaluate(fixture.pointer, fixture.record, read("../fixtures/key-set.json"));
assert.deepEqual(python.signed_fixture, { file: "pass-carriers.json", profile: fixture.record.profile, verdict: reason === null ? "valid" : "invalid" });
const method = read("method.json");
const map = bytes("network-map.json");
const vectors = read("observations.json").map((vector) => ({ name: vector.name, observation: observeCarriers(vector, method, map) }));
assert.deepEqual(python.vectors, vectors);
const supplied = (state) => typeof state === "object" ? Buffer.from(state.text) : { supplied: map, missing: null, altered: Buffer.concat([map, Buffer.from(" ")]) }[state];
const cases = read("cases.json").map((sample) => ({ name: sample.name, observation: observeCarriers(sample.capture, sample.method, supplied(sample.network_map)) }));
assert.deepEqual(python.cases, cases);
const summary = summarizeCarriers(read("population.json"), read("observations.json"), method, map);
assert.deepEqual(python.summary, summary);
const lost = summarizeCarriers(read("population.json"), read("observations.json"), method, null);
assert.deepEqual(python.controls, { vector_file_pinned_in_record: true, source_byte_mutation: "rejected", map_byte_mutation: "rejected",
  challenge_checked_without_map: lost.checks[1].checked });
const { observations, ...aggregates } = summary;
console.log(JSON.stringify({ agreement: true, signed_fixtures: 1, vectors: vectors.length, cases: cases.length, summary: aggregates,
  controls: python.controls, scope: "separate Node and Python implementations, same operator; synthetic vectors" }, null, 2));
