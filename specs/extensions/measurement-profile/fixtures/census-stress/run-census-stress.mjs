import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluate } from "../../check-fixtures.mjs";

// Census-stress runner: validates the out-of-domain fixture with the reference
// Node implementation, unmodified. Exits nonzero on any expectation miss.
const root = fileURLToPath(new URL(".", import.meta.url));
const keys = JSON.parse(readFileSync(root + "../key-set.json", "utf8"));
const fixture = JSON.parse(readFileSync(root + "record.json", "utf8"));

const reason = evaluate(fixture.pointer, fixture.record, keys);
const verdict = reason === null ? "valid" : "invalid";
assert.equal(verdict, fixture.expect.verdict, reason ?? "expected valid, got invalid");

// Pre-registered expected output (stated in advance in README.md):
// every x402 check unmeasured, no denominator invented.
const record = fixture.record;
assert.equal(record.profile, "x402-measurement-profile/draft-2");
assert.equal(record.checks.length, 0, "no x402 check may be reported from a listing census");
assert.equal(record.not_measured.length, 6, "all six defined x402 checks must sit in not_measured");
assert.equal(record.definition.population.size, 6423);
const measured = record.checks.reduce((sum, c) => sum + c.checked, 0);
assert.equal(measured, 0);

console.log(JSON.stringify({
  fixture: "census-stress",
  verdict,
  x402_checks_measured: measured,
  x402_checks_unmeasured: record.not_measured.length,
  population_size: record.definition.population.size,
  size_minus_checked: record.definition.population.size - measured,
  denominator_invented: false,
  population_sha256: record.definition.population.sha256,
  scope: "out-of-domain stress fixture; NOT an x402 conformance result",
}, null, 2));
