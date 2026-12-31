// Synthetic .example captures and public test keys only; never contacts a host.
// Every expectation below is stated by hand. The reducers are not used to produce them.
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { jcs } from "../check-fixtures.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const save = (name, value) => writeFileSync(root + name, JSON.stringify(value, null, 2) + "\n");
const J = JSON.stringify;
const b64 = (value) => Buffer.from(value).toString("base64");

// network-map.json is an outside artifact pinned in the #4563 thread. It is read, never rewritten.
const MAP_SHA256 = "0e037db4f997cf610075fdaa821f3f1e357749cf287474ce39976917872c35db";
if (sha(readFileSync(root + "network-map.json")) !== MAP_SHA256) throw new Error("network-map.json is not the pinned network-map/v1");

const reference = (filename) => ({ uri: "https://publisher.example/fixtures/carriers/" + filename, sha256: sha(readFileSync(root + filename)) });
const method = { id: "x402-http-carriers/draft-1", request_method: "GET", timeout_ms: 15000, redirects: "manual", retries: 0, payment_expected: true,
  network_map: { uri: "https://publisher.example/fixtures/carriers/network-map.json", sha256: MAP_SHA256 } };

const PAY_TO = "0x0000000000000000000000000000000000000001";
const PAY_TO_2 = "0x0000000000000000000000000000000000000002";
const PAY_TO_3 = "0x0000000000000000000000000000000000000003";
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
// The three vectors published in the thread (carrier-vectors.json, sha256 152d4fdabf23abe5...4d0211): same header and body bytes.
const PUBLISHED_HEADER = "eyJ4NDAyVmVyc2lvbiI6MiwicmVzb3VyY2UiOnsidXJsIjoiaHR0cHM6Ly9zZWxsZXIuZXhhbXBsZS9kYXRhIn0sImFjY2VwdHMiOlt7InNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzIiwiYXNzZXQiOiIweDgzMzU4OWZDRDZlRGI2RTA4ZjRjN0MzMkQ0ZjcxYjU0YmRBMDI5MTMiLCJwYXlUbyI6IjB4MDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMSIsImFtb3VudCI6IjEwMDAwIiwibWF4VGltZW91dFNlY29uZHMiOjYwfV19";
const NOT_JSON_HEADER = "cGF5bWVudCByZXF1aXJlZA==";
const ERROR_BODY = "{\"error\":\"Payment required to access this resource.\"}";
const TEXT_BODY = "Payment Required";
// Same shape as the 21 error-only rows of the run (one `error` member, 57 bytes); synthetic text. Digest stated by hand.
const ERROR_BODY_57 = "{\"error\":\"A payment is required to access this resource\"}";
const ERROR_BODY_57_SHA256 = "491589a05200b26feeb26168097fd874ac4de8cb7c8f01750325cc5e92d7e1d7";
if (Buffer.byteLength(ERROR_BODY_57) !== 57 || sha(ERROR_BODY_57) !== ERROR_BODY_57_SHA256) throw new Error("ERROR_BODY_57 is not the stated 57 bytes");
const HTML_BODY = "<html><body><h1>402 Payment Required</h1></body></html>";

const option2 = (change = {}) => ({ scheme: "exact", network: "eip155:8453", asset: ASSET, payTo: PAY_TO, amount: "10000", maxTimeoutSeconds: 60, ...change });
const option1 = (url, change = {}) => ({ scheme: "exact", network: "base", maxAmountRequired: "10000", resource: url, description: "", mimeType: "application/json",
  payTo: PAY_TO, maxTimeoutSeconds: 60, asset: ASSET.toLowerCase(), ...change });
const v2 = (url, options = [option2()]) => ({ x402Version: 2, resource: { url }, accepts: options });
const v1 = (url, options = [option1(url)]) => ({ x402Version: 1, error: "X-PAYMENT header is required", accepts: options });
const without = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

const CORE = "canonical_header_core_readable";
const U = "unmeasured";
// expect: check states and reasons, then the carrier fields. Defaults are the values of a response read in both locations.
const expect = (challenge_correctness, challenge_reason, header_state, body_state, terms_present, terms_agree, carrier_versions, change = {}) => ({
  availability: "pass", challenge_correctness, challenge_reason, document_source: "both", header_state, header_reason: null, body_state,
  terms_present, terms_agree, carrier_mismatch: null, carriers_disjoint: null, carrier_versions, ...change });
const blind = (document_source) => ({ document_source, terms_present: U, terms_agree: U, carrier_mismatch: U, carriers_disjoint: U });
const malformed = (reason, change = {}) => ({ header_reason: reason, ...change });
const outside = { document_source: null, header_state: null, body_state: null, terms_present: null, terms_agree: null, carrier_versions: null };

const vectors = [];
function add(name, build, expected, extra = {}) {
  const url = extra.url ?? "https://seller.example/" + name;
  const [header, body, change = {}] = build(url);
  const observed = (value) => value === undefined ? { observed: false, value: null } : { observed: true, value };
  vectors.push({ name, ...(extra.published_as ? { published_as: extra.published_as } : {}), url, outcome: "response", status: 402,
    header: observed(header), body: observed(body), ...change, expect: expected });
}
const doc = (url) => J(v2(url));

// The three published vectors.
add("header-v2-error-body", () => [PUBLISHED_HEADER, ERROR_BODY],
  expect("pass", CORE, "challenge", "not_challenge", "header_only", "one_sided", "2/none"),
  { url: "https://seller.example/data", published_as: "valid_v2_header_error_only_json_body" });
add("header-not-json", () => [NOT_JSON_HEADER, TEXT_BODY],
  expect("fail", "header_not_json", "malformed", "not_json", "none", null, "none/none", malformed("header_not_json")),
  { published_as: "header_base64_not_json" });
add("no-header-error-body", () => [null, ERROR_BODY],
  expect("not_measured", "no_challenge_document", "absent", "not_challenge", "none", null, "none/none"),
  { published_as: "no_header_error_only_json_body" });

// Both carriers present: the terms_agree ladder.
add("both-bytes", (url) => [b64(doc(url)), doc(url)],
  expect("pass", CORE, "challenge", "challenge", "both", "bytes", "2/2", { carriers_disjoint: false }));
add("both-json", (url) => [b64(doc(url)), JSON.stringify({ accepts: v2(url).accepts, resource: { url }, x402Version: 2 }, null, 2)],
  expect("pass", CORE, "challenge", "challenge", "both", "json", "2/2", { carriers_disjoint: false }));
add("both-offer-v2-header-v1-body", (url) => [b64(doc(url)), J(v1(url))],
  expect("pass", CORE, "challenge", "challenge", "both", "offer", "2/1", { carriers_disjoint: false }));
add("both-differ-header-superset", (url) => [b64(J(v2(url, [option2(), option2({ payTo: PAY_TO_2 })]))), J(v1(url))],
  expect("pass", CORE, "challenge", "challenge", "both", "differ", "2/1", { carrier_mismatch: "header_superset", carriers_disjoint: false }));
add("both-differ-header-subset", (url) => [b64(doc(url)), J(v2(url, [option2(), option2({ payTo: PAY_TO_2 })]))],
  expect("pass", CORE, "challenge", "challenge", "both", "differ", "2/2", { carrier_mismatch: "header_subset", carriers_disjoint: false }));
add("both-differ-partial-overlap", (url) => [b64(J(v2(url, [option2(), option2({ payTo: PAY_TO_2 })]))), J(v2(url, [option2(), option2({ payTo: PAY_TO_3 })]))],
  expect("pass", CORE, "challenge", "challenge", "both", "differ", "2/2", { carrier_mismatch: "partial_overlap", carriers_disjoint: false }));
add("both-disjoint", (url) => [b64(doc(url)), J(v2(url, [option2({ payTo: PAY_TO_2 })]))],
  expect("not_measured", "carriers_disjoint", "challenge", "challenge", "both", "differ", "2/2", { carrier_mismatch: "disjoint", carriers_disjoint: true }));
add("both-unmapped-network-literal", (url) => [b64(J(v2(url, [option2({ network: "testnet.example" })]))), J(v1(url, [option1(url, { network: "testnet.example" })]))],
  expect("pass", CORE, "challenge", "challenge", "both", "offer", "2/1", { carriers_disjoint: false }));
add("both-unmapped-network-not-guessed", (url) => [b64(doc(url)), J(v1(url, [option1(url, { network: "testnet.example" })]))],
  expect("not_measured", "carriers_disjoint", "challenge", "challenge", "both", "differ", "2/1", { carrier_mismatch: "disjoint", carriers_disjoint: true }));
add("both-body-option-without-payto", (url) => [b64(doc(url)), J(v1(url, [without(option1(url), "payTo")]))],
  expect("not_measured", "offer_key_unreadable", "challenge", "challenge", "both", U, "2/1", { carrier_mismatch: U, carriers_disjoint: U }));
// Offer rung under the verified map: the vector states the digest of the map that was applied.
add("both-offer-records-map-digest", (url) => [b64(doc(url)), J(v1(url))],
  expect("pass", CORE, "challenge", "challenge", "both", "offer", "2/1", { carriers_disjoint: false, network_map_sha256: MAP_SHA256 }));

// A header that is a carrier and fails the draft-2 core projection.
add("header-field-issues-error-body", (url) => [b64(J(v2(url, [without(option2(), "maxTimeoutSeconds")]))), ERROR_BODY],
  expect("fail", "header_field_issues", "challenge", "not_challenge", "header_only", "one_sided", "2/none"));
add("header-field-issues-body-disjoint", (url) => [b64(J(v2(url, [without(option2(), "maxTimeoutSeconds")]))), J(v2(url, [option2({ payTo: PAY_TO_2 })]))],
  expect("fail", "header_field_issues", "challenge", "challenge", "both", "differ", "2/2", { carrier_mismatch: "disjoint", carriers_disjoint: true }));
add("header-v1-document", (url) => [b64(J(v1(url))), null],
  expect("fail", "header_field_issues", "challenge", "absent", "header_only", "one_sided", "1/none"));

// A header that is present and is not a carrier: header_malformed, whatever the body says.
add("header-not-utf8", () => ["/w==", ERROR_BODY],
  expect("fail", "header_not_utf8", "malformed", "not_challenge", "none", null, "none/none", malformed("header_not_utf8")));
add("header-not-base64-empty-body", () => ["!", null],
  expect("fail", "header_not_base64", "malformed", "absent", "none", null, "none/none", malformed("header_not_base64")));
add("header-json-without-accepts", () => [b64(ERROR_BODY), ERROR_BODY],
  expect("fail", "header_not_challenge", "malformed", "not_challenge", "none", null, "none/none", malformed("header_not_challenge")));
add("header-empty-accepts", (url) => [b64(J({ ...v2(url), accepts: [] })), null],
  expect("fail", "header_not_challenge", "malformed", "absent", "none", null, "none/none", malformed("header_not_challenge")));
add("header-not-json-body-v2-challenge", (url) => [NOT_JSON_HEADER, doc(url)],
  expect("fail", "header_not_json", "malformed", "challenge", "body_only", "one_sided", "none/2", malformed("header_not_json")));
add("header-not-json-body-v1-challenge", (url) => [NOT_JSON_HEADER, J(v1(url))],
  expect("fail", "header_not_json", "malformed", "challenge", "body_only", "one_sided", "none/1", malformed("header_not_json")));
add("header-not-json-error-body", () => [NOT_JSON_HEADER, ERROR_BODY],
  expect("fail", "header_not_json", "malformed", "not_challenge", "none", null, "none/none", malformed("header_not_json")));
add("header-not-json-body-unobserved", () => [NOT_JSON_HEADER, undefined],
  expect("fail", "header_not_json", "malformed", U, U, U, "none/unmeasured", malformed("header_not_json", blind("header"))));

// A valid header with a body that is not a carrier, or that was not read.
add("header-v2-html-body", (url) => [b64(doc(url)), HTML_BODY],
  expect("pass", CORE, "challenge", "not_json", "header_only", "one_sided", "2/none"));
add("header-v2-empty-body", (url) => [b64(doc(url)), null],
  expect("pass", CORE, "challenge", "absent", "header_only", "one_sided", "2/none"));
add("header-v2-body-unobserved", (url) => [b64(doc(url)), undefined],
  expect("pass", CORE, "challenge", U, U, U, "2/unmeasured", blind("header")));

// No header: the body decides between a v2 producer bug, a v1 carrier and no challenge document.
add("no-header-body-v2", (url) => [null, doc(url)],
  expect("fail", "header_absent", "absent", "challenge", "body_only", "one_sided", "none/2"), { url: "https://noheader.example/a" });
add("no-header-body-v2-second-path", (url) => [null, doc(url)],
  expect("fail", "header_absent", "absent", "challenge", "body_only", "one_sided", "none/2"), { url: "https://noheader.example/b" });
add("no-header-body-v1", (url) => [null, J(v1(url))],
  expect("not_measured", "v1_body_carrier", "absent", "challenge", "body_only", "one_sided", "none/1"));
add("no-header-body-unversioned", (url) => [null, J({ accepts: [option1(url)] })],
  expect("not_measured", "version_unknown", "absent", "challenge", "body_only", "one_sided", "none/unknown"));
add("no-header-empty-object-body", () => [null, "{}"],
  expect("not_measured", "no_challenge_document", "absent", "not_challenge", "none", null, "none/none"));
add("no-header-html-body", () => [null, HTML_BODY],
  expect("not_measured", "no_challenge_document", "absent", "not_json", "none", null, "none/none"));
add("no-header-empty-body", () => [null, null],
  expect("not_measured", "no_challenge_document", "absent", "absent", "none", null, "none/none"));
add("no-header-body-unobserved", () => [null, undefined],
  expect("not_measured", "body_unobserved", "absent", U, U, U, "none/unmeasured", blind("header")));

// The header was not read: nothing about it is concluded.
add("header-unobserved-body-v2", (url) => [undefined, doc(url)],
  expect("not_measured", "header_unavailable", U, "challenge", U, U, "unmeasured/2", blind("body")));
add("header-unobserved-error-body", () => [undefined, ERROR_BODY],
  expect("not_measured", "header_unavailable", U, "not_challenge", U, U, "unmeasured/none", blind("body")));
add("header-unobserved-html-body", () => [undefined, HTML_BODY],
  expect("not_measured", "header_unavailable", U, "not_json", U, U, "unmeasured/none", blind("body")));
add("header-unobserved-empty-body", () => [undefined, null],
  expect("not_measured", "header_unavailable", U, "absent", U, U, "unmeasured/none", blind("body")));
add("both-unobserved", () => [undefined, undefined],
  expect("not_measured", "header_unavailable", U, U, U, U, "unmeasured/unmeasured", blind("unobserved")));

// Per-origin header presence and a body shared across origins.
add("route-config-with-header", (url) => [b64(doc(url)), doc(url)],
  expect("pass", CORE, "challenge", "challenge", "both", "bytes", "2/2", { carriers_disjoint: false }), { url: "https://route.example/a" });
add("route-config-without-header", (url) => [null, doc(url)],
  expect("fail", "header_absent", "absent", "challenge", "body_only", "one_sided", "none/2"), { url: "https://route.example/b" });
add("shared-error-body-other-origin", () => [null, ERROR_BODY],
  expect("not_measured", "no_challenge_document", "absent", "not_challenge", "none", null, "none/none"), { url: "https://other.example/x" });
// The 57-byte error body on two origins: body_sha256 is stated, and body_duplicates reports count 2 over 2 origins.
add("error-body-57-first-origin", () => [null, ERROR_BODY_57],
  expect("not_measured", "no_challenge_document", "absent", "not_challenge", "none", null, "none/none", { body_sha256: ERROR_BODY_57_SHA256 }),
  { url: "https://errors-a.example/pay" });
add("error-body-57-second-origin", () => [null, ERROR_BODY_57],
  expect("not_measured", "no_challenge_document", "absent", "not_challenge", "none", null, "none/none", { body_sha256: ERROR_BODY_57_SHA256 }),
  { url: "https://errors-b.example/pay" });
// One route asked with three query strings: header_presence counts it once in paths_observed. Its rows disagree
// (header present, header absent, header not read); the route counts as present because one row that read the header found a value.
add("route-query-with-header", (url) => [b64(doc(url)), doc(url)],
  expect("pass", CORE, "challenge", "challenge", "both", "bytes", "2/2", { carriers_disjoint: false }), { url: "https://query.example/item?id=1" });
add("route-query-without-header", (url) => [null, doc(url)],
  expect("fail", "header_absent", "absent", "challenge", "body_only", "one_sided", "none/2"), { url: "https://query.example/item?id=2" });
add("route-query-header-unobserved", (url) => [undefined, doc(url)],
  expect("not_measured", "header_unavailable", U, "challenge", U, U, "unmeasured/2", blind("body")), { url: "https://query.example/item?id=3" });

// Outside the 402 population, and responses that were never captured.
add("not-402-success", () => [null, null, { status: 200 }],
  expect("fail", "status_not_402", null, null, null, null, null, outside));
add("not-402-not-found", () => [null, null, { status: 404 }],
  expect("fail", "status_not_402", null, null, null, null, null, outside));
add("timeout", () => [undefined, undefined, { outcome: "no_response", status: null, error: "timeout" }],
  expect("not_measured", "no_http_response", U, U, U, U, "unmeasured/unmeasured", { availability: "fail", ...blind("unobserved") }));
add("lost-capture", () => [undefined, undefined, { outcome: "unavailable", status: null }],
  expect("not_measured", "capture_unavailable", U, U, U, U, "unmeasured/unmeasured", { availability: "not_measured", ...blind("unobserved") }));

save("method.json", method);
save("population.json", vectors.map((vector) => vector.url));
save("observations.json", vectors);

// Cases whose result depends on the method declaration or on the supplied map bytes.
const capture = (name) => { const { name: _, published_as, expect: __, ...rest } = vectors.find((vector) => vector.name === name); return rest; };
const lost = (reason) => ({ terms_agree: U, carrier_mismatch: U, carriers_disjoint: U, challenge_correctness: "not_measured", challenge_reason: reason });
const offerRow = expect("pass", CORE, "challenge", "challenge", "both", "offer", "2/1", { carriers_disjoint: false });
const headerOnly = expect("pass", CORE, "challenge", "not_challenge", "header_only", "one_sided", "2/none");
// The map reason a pair at the offer rung records when the definition itself is at fault.
const mapReason = (reason) => ({ network_map_sha256: U, unmeasured: { terms_agree: reason, carrier_mismatch: reason, carriers_disjoint: reason, network_map_sha256: reason } });
const pinned = (sha256) => ({ ...method, network_map: { ...method.network_map, sha256 } });
const otherMap = "{\"version\":\"network-map/v0\",\"map\":{}}";
const envelope = JSON.parse(readFileSync(root + "../draft-2/method.json", "utf8"));
save("cases.json", [
  { name: "map-missing-offer-rung", method, network_map: "missing", capture: capture("both-offer-v2-header-v1-body"), expect: { ...offerRow, ...lost("network_map_unavailable") } },
  { name: "map-missing-bytes-rung", method, network_map: "missing", capture: capture("both-bytes"),
    expect: expect("pass", CORE, "challenge", "challenge", "both", "bytes", "2/2", { carriers_disjoint: false }) },
  { name: "map-missing-header-only", method, network_map: "missing", capture: capture("header-v2-error-body"), expect: headerOnly },
  { name: "map-altered-differ-rung", method, network_map: "altered", capture: capture("both-differ-header-superset"),
    expect: { ...offerRow, ...lost("network_map_digest_mismatch") } },
  { name: "map-unsupported-version", method: { ...method, network_map: { ...method.network_map, sha256: sha(otherMap) } }, network_map: { text: otherMap },
    capture: capture("both-offer-v2-header-v1-body"), expect: { ...offerRow, ...lost("network_map_unsupported") } },
  // The verified map was applied to the pair even though one option has no payTo: its digest is recorded.
  { name: "offer-key-unreadable-records-map", method, network_map: "supplied", capture: capture("both-body-option-without-payto"),
    expect: { challenge_correctness: "not_measured", challenge_reason: "offer_key_unreadable", terms_agree: U, network_map_sha256: MAP_SHA256 } },
  { name: "offer-key-unreadable-map-missing", method, network_map: "missing", capture: capture("both-body-option-without-payto"),
    expect: { challenge_correctness: "not_measured", challenge_reason: "network_map_unavailable", terms_agree: U, network_map_sha256: U } },
  { name: "map-undeclared", method: without(method, "network_map"), network_map: "supplied", capture: capture("both-offer-v2-header-v1-body"),
    expect: { ...offerRow, ...lost("definition_incomplete"), availability: "not_measured", ...mapReason("network_map_undeclared") } },
  { name: "map-pin-uppercase", method: pinned(MAP_SHA256.toUpperCase()), network_map: "supplied", capture: capture("both-offer-v2-header-v1-body"),
    expect: { ...offerRow, ...lost("definition_incomplete"), availability: "not_measured", ...mapReason("network_map_pin_malformed") } },
  { name: "map-pin-wrong-length", method: pinned(MAP_SHA256.slice(0, 63)), network_map: "supplied", capture: capture("both-offer-v2-header-v1-body"),
    expect: { ...offerRow, ...lost("definition_incomplete"), availability: "not_measured", ...mapReason("network_map_pin_malformed") } },
  { name: "envelope-method-not-reinterpreted", method: envelope, network_map: "supplied", capture: capture("header-v2-error-body"),
    expect: { ...headerOnly, availability: "not_measured", challenge_correctness: "not_measured", challenge_reason: "definition_missing" } },
  { name: "payment-scope-unknown", method: { ...method, payment_expected: null }, network_map: "supplied", capture: capture("header-v2-error-body"),
    expect: { ...headerOnly, challenge_correctness: "not_measured", challenge_reason: "definition_incomplete" } },
  { name: "free-resource", method: { ...method, payment_expected: false }, network_map: "supplied", capture: capture("header-v2-error-body"),
    expect: { ...headerOnly, challenge_correctness: "not_measured", challenge_reason: "payment_not_expected" } },
]);

// Counts stated by hand from the expectations above: 53 vectors, one lost capture, one timeout;
// challenge correctness passes 14, fails 18 and is not measured in 21.
const kid = "did:web:publisher.example#test-key-1";
const record = {
  profile: "x402-measurement-profile/draft-2", kid,
  definition: { probe_level: "unpaid_request", unit: "resource", population: { ...reference("population.json"), size: 53 },
    as_of: "2026-12-14T00:00:00Z", terms_source: "mixed", method: reference("method.json"), observations: reference("observations.json") },
  checks: [{ id: "x402.availability", level: "passive", checked: 52, failed: 1 }, { id: "x402.challenge-correctness", level: "passive", checked: 32, failed: 18 }],
  not_measured: [{ id: "x402.replay-protection", level: "permissioned" }, { id: "x402.settle-idempotency", level: "permissioned" }, { id: "x402.payto-key-storage", level: "permissioned" }],
};
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), createHash("sha256").update(`x402 measurement profile test key ${kid}`).digest()]), format: "der", type: "pkcs8" });
record.signature = "ed25519:" + sign(null, Buffer.from(jcs(record)), privateKey).toString("base64");
mkdirSync(root + "fixtures", { recursive: true });
save("fixtures/pass-carriers.json", { summary: "Synthetic carrier conformance case: the vector file is pinned as definition.observations", signed_with: kid,
  pointer: { uri: "https://publisher.example/records/carriers/pass-carriers.json", sha256: sha(jcs(record)) }, record, expect: { verdict: "valid" } });
console.log(`wrote ${vectors.length} vectors, ${JSON.parse(readFileSync(root + "cases.json")).length} cases and 1 signed record`);
