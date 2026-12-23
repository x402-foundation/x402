import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluate } from "../check-fixtures.mjs";
import { observeHttp, summarizeHttp } from "./observe-http.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const read = (path) => JSON.parse(readFileSync(root + path, "utf8"));
const python = JSON.parse(execFileSync("python3", [root + "check-python.py"], { encoding: "utf8" }));
const keys = read("../fixtures/key-set.json");
const signed_fixtures = [];
for (const directory of ["../fixtures/", "fixtures/"]) {
  for (const file of readdirSync(root + directory).filter((name) => name.endsWith(".json") && name !== "key-set.json").sort()) {
    const fixture = read(directory + file);
    const reason = evaluate(fixture.pointer, fixture.record, keys);
    signed_fixtures.push({ file, profile: fixture.record.profile, verdict: reason === null ? "valid" : "invalid", ...(reason === null ? {} : { reason }) });
  }
}
assert.deepEqual(python.signed_fixtures, signed_fixtures);
const observation_cases = read("cases.json").map((sample) => ({ name: sample.name, observation: observeHttp(sample.capture, sample.method) }));
assert.deepEqual(python.observation_cases, observation_cases);
const summary = summarizeHttp(read("population.json"), read("observations.json"), read("method.json"));
assert.deepEqual(python.summary, summary);
assert.deepEqual(python.controls, { source_byte_mutation: "rejected", resigned_false_count: "rejected", original_preserved: true });
console.log(JSON.stringify({ agreement: true, signed_fixtures: signed_fixtures.length, observation_cases: observation_cases.length,
  summary, controls: python.controls, scope: "separate Node and Python implementations, same operator; synthetic fixtures" }, null, 2));
