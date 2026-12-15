import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { evaluate } from "../check-fixtures.mjs";
import { METHOD, isPin, sha256, summarizeCarriers } from "./observe-carriers.mjs";

/** Verify supplied bytes, then recompute both HTTP counts under the carrier method. Never follows record URIs. */
export function verifyCarrierRecord(fixture, keySet, bytes) {
  const reason = evaluate(fixture.pointer, fixture.record, keySet);
  if (reason !== null) return { verdict: "invalid_record", reason };
  if (fixture.record.profile !== "x402-measurement-profile/draft-2") return { verdict: "not_evaluated", reason: "profile_not_supported" };
  const definition = fixture.record.definition;
  for (const name of ["population", "method", "observations"]) {
    if (!definition[name] || !bytes[name]) return { verdict: "not_evaluated", reason: "evidence_unavailable", source: name };
    if (sha256(bytes[name]) !== definition[name].sha256) return { verdict: "invalid_evidence", reason: "evidence_digest_mismatch", source: name };
  }
  let population, method, captures;
  try {
    [population, method, captures] = ["population", "method", "observations"].map((name) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes[name])));
    if (!Array.isArray(population) || population.length !== definition.population.size) return { verdict: "invalid_evidence", reason: "population_mismatch" };
    if (method?.id !== METHOD) return { verdict: "not_evaluated", reason: "definition_missing" };
    if (method.request_method !== "GET" || !Number.isSafeInteger(method.timeout_ms) || method.timeout_ms <= 0
        || method.redirects !== "manual" || method.retries !== 0 || typeof method.payment_expected !== "boolean"
        || typeof method.network_map?.uri !== "string" || !isPin(method.network_map?.sha256)) {
      return { verdict: "not_evaluated", reason: "definition_incomplete" };
    }
    // The map is pinned through the method. Without its exact bytes the record is not reproduced.
    if (!bytes.network_map) return { verdict: "not_evaluated", reason: "evidence_unavailable", source: "network_map" };
    if (sha256(bytes.network_map) !== method.network_map.sha256) return { verdict: "invalid_evidence", reason: "evidence_digest_mismatch", source: "network_map" };
    const summary = summarizeCarriers(population, captures, method, bytes.network_map);
    if (summary.network_map.state !== "verified") return { verdict: "invalid_evidence", reason: summary.network_map.reason, source: "network_map" };
    if (!summary.checks.every((observed) => fixture.record.checks.some((check) => check.id === observed.id))) {
      return { verdict: "not_evaluated", reason: "both_http_results_required" };
    }
    for (const observed of summary.checks) {
      const stated = fixture.record.checks.find((check) => check.id === observed.id);
      if (stated.checked !== observed.checked || stated.failed !== observed.failed) return { verdict: "invalid_evidence", reason: "counts_mismatch", check: observed.id };
    }
    if (definition.terms_source !== summary.terms_source) return { verdict: "invalid_evidence", reason: "terms_source_mismatch" };
    return { verdict: "reproduced", scope: "two_unpaid_http_checks_under_the_carrier_method", summary };
  } catch (error) {
    return { verdict: "invalid_evidence", reason: "evidence_malformed", detail: error.message };
  }
}

function main() {
  const root = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL(".", import.meta.url));
  const read = (name) => readFileSync(resolve(root, name));
  const fixture = JSON.parse(read("fixtures/pass-carriers.json"));
  const keys = JSON.parse(readFileSync(new URL("../fixtures/key-set.json", import.meta.url)));
  const bytes = Object.fromEntries(["population", "method", "observations", "network-map"].map((name) => [name.replace("-", "_"), read(name + ".json")]));
  const { summary, ...result } = verifyCarrierRecord(fixture, keys, bytes);
  if (summary) {
    const { observations, ...aggregates } = summary;
    result.summary = aggregates;
  }
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.verdict === "reproduced" ? 0 : 2;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main();
