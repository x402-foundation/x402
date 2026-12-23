// Synthetic .example captures and public test keys only; never contacts a host.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { jcs } from "../check-fixtures.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const save = (name, value) => writeFileSync(root + name, JSON.stringify(value, null, 2) + "\n");
const url = "https://seller.example/news";
const method = { id: "x402-http-envelope/draft-2", request_method: "GET", timeout_ms: 15000, redirects: "manual", retries: 0, payment_expected: true };
const terms = { x402Version: 2, resource: { url }, accepts: [{ scheme: "exact", network: "eip155:84532", amount: "10000", asset: "USD", payTo: "merchant", maxTimeoutSeconds: 60 }] };
const body = JSON.stringify(terms);
const header = Buffer.from(body).toString("base64");
const capture = (status, h = null, b = null) => ({ url, outcome: "response", status, header: { observed: true, value: h }, body: { observed: true, value: b } });
const unavailable = { url, outcome: "unavailable", status: null, header: { observed: false, value: null }, body: { observed: false, value: null } };
const timeout = { ...unavailable, outcome: "no_response", error: "timeout" };
const conflicting = structuredClone(terms);
conflicting.accepts[0].amount = "20000";
const incomplete = structuredClone(terms);
delete incomplete.accepts[0].payTo;
const otherResource = structuredClone(terms);
otherResource.resource.url = "https://seller.example/different-resource";
const row = (name, observation, availability, challenge, source, agreement, override = {}) => ({ name, method: { ...method, ...override }, capture: observation, expect: { availability, challenge_correctness: challenge, terms_source: source, terms_agreement: agreement } });
save("cases.json", [
  row("header-only", capture(402, header), "pass", "pass", "header", "not_comparable"),
  row("body-only", capture(402, null, body), "pass", "fail", "body", "not_comparable"),
  row("both-match", capture(402, header, body), "pass", "pass", "both", "match"),
  row("both-conflict", capture(402, header, JSON.stringify(conflicting)), "pass", "pass", "both", "conflict"),
  { ...row("resource-url-mismatch", capture(402, Buffer.from(JSON.stringify(otherResource)).toString("base64")), "pass", "pass", "header", "not_comparable"),
    expect: { availability: "pass", challenge_correctness: "pass", terms_source: "header", terms_agreement: "not_comparable", resource_url_matches_request: false } },
  row("http-success-without-challenge", capture(200), "pass", "fail", "none", "not_comparable"),
  row("http-404", capture(404), "pass", "fail", "none", "not_comparable"),
  row("http-503", capture(503), "pass", "fail", "none", "not_comparable"),
  row("timeout", timeout, "fail", "not_measured", "unobserved", "unobserved"),
  row("lost-capture", unavailable, "not_measured", "not_measured", "unobserved", "unobserved"),
  row("hidden-header", { ...capture(402, null, body), header: { observed: false, value: null } }, "pass", "not_measured", "body", "unobserved"),
  row("bad-base64-header", capture(402, "!", body), "pass", "fail", "body", "not_comparable"),
  row("invalid-utf8-header", capture(402, "/w==", body), "pass", "fail", "body", "not_comparable"),
  row("missing-required-field", capture(402, Buffer.from(JSON.stringify(incomplete)).toString("base64")), "pass", "fail", "none", "not_comparable"),
  row("definition-unknown", capture(402, header), "not_measured", "not_measured", "header", "not_comparable", { id: "unagreed-method" }),
  row("payment-scope-unknown", capture(402, header), "pass", "not_measured", "header", "not_comparable", { payment_expected: null }),
  row("free-resource", capture(200), "pass", "not_measured", "none", "not_comparable", { payment_expected: false }),
]);
const population = [url, "https://seller.example/quotes", "https://seller.example/weather"];
save("method.json", method);
save("population.json", population);
save("observations.json", [capture(402, header), { ...capture(404), url: population[1] }, { ...timeout, url: population[2] }]);
const reference = (filename) => ({ uri: "https://publisher.example/fixtures/draft-2/" + filename, sha256: sha(readFileSync(root + filename)) });
const kid = "did:web:publisher.example#test-key-1";
const base = {
  profile: "x402-measurement-profile/draft-2", kid,
  definition: { probe_level: "unpaid_request", unit: "resource", population: { ...reference("population.json"), size: 3 },
    as_of: "2026-12-06T00:00:00Z", terms_source: "mixed", method: reference("method.json"), observations: reference("observations.json") },
  checks: [{ id: "x402.availability", level: "passive", checked: 3, failed: 1 }, { id: "x402.challenge-correctness", level: "passive", checked: 2, failed: 1 }],
  not_measured: [{ id: "x402.replay-protection", level: "permissioned" }, { id: "x402.settle-idempotency", level: "permissioned" }, { id: "x402.payto-key-storage", level: "permissioned" }],
};
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), createHash("sha256").update(`x402 measurement profile test key ${kid}`).digest()]), format: "der", type: "pkcs8" });
mkdirSync(root + "fixtures", { recursive: true });
for (const [name, change, reason] of [
  ["pass-http-partial", () => {}, null],
  ["undefined-check", (r) => { r.checks[1].id = "x402.not-a-defined-check"; }, "definition_missing"],
  ["unspecified-response-location", (r) => { r.definition.terms_source = "payment_required"; }, "malformed"],
  ["method-missing", (r) => { delete r.definition.method; }, "definition_incomplete"],
  ["observations-unpinned", (r) => { delete r.definition.observations.sha256; }, "not_pinned"],
  ["wrong-unit", (r) => { r.definition.unit = "host"; }, "definition_mismatch"],
  ["listing-cannot-observe-http", (r) => { r.definition.probe_level = "listing"; }, "result_above_probe_level"],
  ["unpaid-cannot-report-replay", (r) => { r.checks.push({ ...r.not_measured.shift(), checked: 1, failed: 0 }); }, "result_above_probe_level"],
]) {
  const record = structuredClone(base);
  change(record);
  record.signature = "ed25519:" + sign(null, Buffer.from(jcs(record)), privateKey).toString("base64");
  save("fixtures/" + name + ".json", { summary: "Synthetic draft-2 conformance case: " + name, signed_with: kid,
    pointer: { uri: "https://publisher.example/records/draft-2/" + name + ".json", sha256: sha(jcs(record)) }, record,
    expect: reason ? { verdict: "invalid", reason } : { verdict: "valid" } });
}
