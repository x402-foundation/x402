import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluate } from "../check-fixtures.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const read = (name) => readFileSync(new URL(name, import.meta.url));
const keys = JSON.parse(read("../fixtures/key-set.json"));

test("all prior draft-1 and draft-2 fixture bytes and key-set remain byte-for-byte unchanged", () => {
  const history = JSON.parse(read("history.json"));
  assert.equal(history.files.length, 19);
  for (const entry of history.files) {
    const bytes = read("../../../../" + entry.path);
    assert.equal(bytes.length, entry.bytes, entry.path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256, entry.path);
  }
});

test("draft-3 Node and Python checkers agree on invalid_unicode and unsafe-count boundaries", () => {
  const base = JSON.parse(read("fixtures/pass-complete-accounting.json"));
  const surrogate = structuredClone(base);
  surrogate.record.definition.population.uri += "\ud800";
  const nonchar = structuredClone(base);
  nonchar.record.definition.population.uri += "\ufdd0";
  const unsafeCount = structuredClone(base);
  unsafeCount.record.definition.population.size = 9007199254740992;

  assert.equal(evaluate(surrogate.pointer, surrogate.record, keys), "invalid_unicode");
  assert.equal(evaluate(nonchar.pointer, nonchar.record, keys), "invalid_unicode");
  assert.equal(evaluate(unsafeCount.pointer, unsafeCount.record, keys), "malformed");

  const pyScript = [
    "import importlib.util, json, sys",
    `spec = importlib.util.spec_from_file_location('c3', ${JSON.stringify(root + "check-python.py")})`,
    "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
    "data = json.load(sys.stdin)",
    "print(json.dumps([m.evaluate(f, data['keys']) for f in data['cases']]))",
  ].join("; ");
  const pyOut = JSON.parse(
    execFileSync("python3", ["-c", pyScript], {
      input: JSON.stringify({ keys, cases: [surrogate, nonchar, unsafeCount] }),
      encoding: "utf8",
    }),
  );
  assert.deepEqual(pyOut, ["invalid_unicode", "invalid_unicode", "malformed"]);
});

for (const file of readdirSync(new URL("fixtures", import.meta.url))
  .filter((f) => f.endsWith(".json"))
  .sort()) {
  test(`draft-3 fixture: ${file}`, () => {
    const fixture = JSON.parse(read(`fixtures/${file}`));
    const reason = evaluate(fixture.pointer, fixture.record, keys);
    const actual = reason === null ? { verdict: "valid" } : { verdict: "invalid", reason };
    assert.deepEqual(actual, fixture.expect);
  });
}
