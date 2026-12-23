import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluate } from "../check-fixtures.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const read = (path) => JSON.parse(readFileSync(root + path, "utf8"));
const python = JSON.parse(execFileSync("python3", [root + "check-python.py"], { encoding: "utf8" }));
const keys = read("../fixtures/key-set.json");

const signed_fixtures = [];
for (const directory of ["../fixtures/", "../draft-2/fixtures/", "fixtures/"]) {
  for (const file of readdirSync(root + directory)
    .filter((name) => name.endsWith(".json") && name !== "key-set.json")
    .sort()) {
    const fixture = read(directory + file);
    const reason = evaluate(fixture.pointer, fixture.record, keys);
    signed_fixtures.push({
      file,
      profile: fixture.record.profile,
      verdict: reason === null ? "valid" : "invalid",
      ...(reason === null ? {} : { reason }),
    });
  }
}

assert.deepEqual(python.signed_fixtures, signed_fixtures);
console.log(
  JSON.stringify(
    {
      agreement: true,
      signed_fixtures: signed_fixtures.length,
      profiles: ["draft-1", "draft-2", "draft-3"],
      scope: "separate Node and Python implementations across all 28 signed fixtures",
    },
    null,
    2,
  ),
);
