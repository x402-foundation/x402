// Offline observations only. This module never sends a request or a payment.
// Carrier observations for x402-http-carriers/draft-1. Capture validation, the
// availability check and the header core projection are delegated to the
// unmodified draft-2 reducer; only the carrier rules are defined here.
import { createHash } from "node:crypto";
import { observeHttp } from "../draft-2/observe-http.mjs";

export const METHOD = "x402-http-carriers/draft-1";
export const NETWORK_MAP = "network-map/v1";
const ENVELOPE = "x402-http-envelope/draft-2";
const U = "unmeasured";
const SOURCES = ["both", "header", "body", "unobserved"];
const DEFINITION_FAULTS = ["network_map_undeclared", "network_map_pin_malformed"];
const CARRIER_FIELDS = ["header_state", "body_state", "terms_present", "terms_agree", "carrier_mismatch", "carriers_disjoint", "body_sha256"];
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const filled = (v) => typeof v === "string" && v.length > 0;
const pin = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const lower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const result = (state, reason) => ({ state, reason });
const decode = (bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const origin = (url) => { const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(url); return m ? lower(m[0]) : url; };
// A route is the origin plus the path as written, without query or fragment.
const route = (url) => { const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(url); return (m ? lower(m[0]) : "") + url.slice(m ? m[0].length : 0).split(/[?#]/)[0]; };

// JSON value equality: member order and whitespace do not count, types do.
function sameJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameJson(item, b[index]));
  }
  if (!object(a) || !object(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}

// A carrier is a JSON object with a nonempty accepts[]. Parsing as JSON is not enough.
function readCarrier(part, location) {
  if (!part.observed) return { state: U, reason: `${location}_unobserved` };
  if (part.value === null || part.value === "") return { state: "absent" };
  const header = location === "header";
  let text = part.value;
  if (header) {
    let binary;
    try { binary = atob(part.value); } catch { return { state: "malformed", reason: "header_not_base64" }; }
    try { text = decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))); } catch { return { state: "malformed", reason: "header_not_utf8" }; }
  }
  let document;
  try { document = JSON.parse(text); } catch { return header ? { state: "malformed", reason: "header_not_json" } : { state: "not_json" }; }
  if (!object(document) || !Array.isArray(document.accepts) || document.accepts.length === 0) {
    return header ? { state: "malformed", reason: "header_not_challenge" } : { state: "not_challenge" };
  }
  const version = document.x402Version === 1 ? "1" : document.x402Version === 2 ? "2" : "unknown";
  return { state: "challenge", text, document, version };
}

/** Resolve the declared map against the supplied bytes. Never follows the URI. */
export function readNetworkMap(method, bytes) {
  const declared = object(method) ? method.network_map : undefined;
  // Absence and a malformed pin are different faults; both leave the definition incomplete.
  if (declared === undefined || declared === null) return { state: U, reason: "network_map_undeclared" };
  if (!object(declared) || typeof declared.uri !== "string" || !pin(declared.sha256)) return { state: U, reason: "network_map_pin_malformed" };
  if (bytes === null || bytes === undefined) return { state: U, reason: "network_map_unavailable" };
  if (sha(bytes) !== declared.sha256) return { state: U, reason: "network_map_digest_mismatch" };
  try {
    const document = JSON.parse(decode(bytes));
    if (!object(document) || document.version !== NETWORK_MAP || !object(document.map)) throw new Error("unsupported");
    const table = new Map();
    for (const [name, entry] of Object.entries(document.map)) {
      if (!object(entry) || !filled(entry.caip2)) throw new Error("unsupported");
      table.set(name, entry.caip2);
    }
    return { state: "verified", version: NETWORK_MAP, sha256: declared.sha256, table };
  } catch {
    return { state: U, reason: "network_map_unsupported" };
  }
}

// Offer key under network-map/v1: (payTo lowercased, amount, asset lowercased, network via the map).
function offerKeys(document, table) {
  const keys = new Set();
  for (const option of document.accepts) {
    if (!object(option)) return null;
    const amount = typeof option.amount === "string" ? option.amount : option.maxAmountRequired;
    if (![option.payTo, amount, option.asset, option.network].every(filled)) return null;
    keys.add(JSON.stringify([lower(option.payTo), amount, lower(option.asset), table.has(option.network) ? table.get(option.network) : option.network]));
  }
  return keys;
}

// The ladder, in order. Each response stops at the first rung it reaches.
function agreement(header, body, map) {
  if (header.text === body.text) return { terms_agree: "bytes" };
  if (sameJson(header.document, body.document)) return { terms_agree: "json" };
  if (map.state !== "verified") return { terms_agree: U, reason: map.reason };
  const h = offerKeys(header.document, map.table);
  const b = offerKeys(body.document, map.table);
  // From here on the verified map has been applied to the pair, whatever the outcome.
  const applied = map.sha256;
  if (!h || !b) return { terms_agree: U, reason: "offer_key_unreadable", network_map_sha256: applied };
  const shared = [...h].filter((key) => b.has(key)).length;
  if (shared === h.size && shared === b.size) return { terms_agree: "offer", network_map_sha256: applied };
  return { terms_agree: "differ", network_map_sha256: applied, carrier_mismatch: shared === 0 ? "disjoint" : shared === b.size ? "header_superset" : shared === h.size ? "header_subset" : "partial_overlap" };
}

// The verdict of every header state x body state, for a 402 where payment is expected.
function verdict(header, body, output, envelope) {
  if (header.state === U) return result("not_measured", "header_unavailable");
  if (header.state === "malformed") return result("fail", header.reason);
  if (header.state === "challenge") {
    if (envelope.header.state !== "core_readable") return result("fail", "header_field_issues");
    if (body.state === "challenge" && output.terms_agree === U) return result("not_measured", output.unmeasured.terms_agree);
    if (output.carriers_disjoint === true) return result("not_measured", "carriers_disjoint");
    return result("pass", "canonical_header_core_readable");
  }
  if (body.state === U) return result("not_measured", "body_unobserved");
  if (body.state !== "challenge") return result("not_measured", "no_challenge_document");
  if (body.version === "2") return result("fail", "header_absent");
  return result("not_measured", body.version === "1" ? "v1_body_carrier" : "version_unknown");
}

/** Read a saved unpaid exchange under the declared carrier method and the supplied map bytes. */
export function observeCarriers(capture, method, networkMapBytes = null) {
  const known = object(method) && method.id === METHOD;
  const envelope = observeHttp(capture, object(method) ? { ...method, id: known ? ENVELOPE : `not:${method.id}` } : method);
  const map = readNetworkMap(method, networkMapBytes);
  const output = {
    url: capture.url, status: capture.status,
    availability: envelope.availability, challenge_correctness: envelope.challenge_correctness,
    terms_source: "unobserved", document_source: "unobserved",
    header_state: U, header_reason: null, body_state: U,
    terms_present: U, terms_agree: U, carrier_mismatch: U, carriers_disjoint: U,
    carrier_versions: `${U}/${U}`, body_sha256: U, network_map_sha256: null, unmeasured: {},
  };
  const complete = known && !DEFINITION_FAULTS.includes(map.reason);
  if (known && !complete) {
    output.availability = result("not_measured", "definition_incomplete");
    output.challenge_correctness = result("not_measured", "definition_incomplete");
  }
  if (capture.outcome !== "response") {
    for (const field of CARRIER_FIELDS) output.unmeasured[field] = capture.outcome === "no_response" ? "no_http_response" : "capture_unavailable";
    return output;
  }
  const header = readCarrier(capture.header, "header");
  const body = readCarrier(capture.body, "body");
  const fromHeader = header.state === "challenge";
  const fromBody = body.state === "challenge";
  const sawHeader = capture.header.observed;
  const sawBody = capture.body.observed;
  output.terms_source = fromHeader && fromBody ? "both" : fromHeader ? "header" : fromBody ? "body" : !sawHeader && !sawBody ? "unobserved" : "none";
  if (capture.status !== 402) {
    // Outside the 402 population: carrier fields do not apply, which is not the same as unmeasured.
    for (const field of [...CARRIER_FIELDS, "document_source", "carrier_versions"]) output[field] = null;
    return output;
  }
  output.document_source = sawHeader && sawBody ? "both" : sawHeader ? "header" : sawBody ? "body" : "unobserved";
  output.header_state = header.state;
  output.header_reason = header.state === "malformed" ? header.reason : null;
  output.body_state = body.state;
  if (!sawHeader) output.unmeasured.header_state = "header_unobserved";
  if (!sawBody) output.unmeasured.body_state = output.unmeasured.body_sha256 = "body_unobserved";
  const side = (carrier) => carrier.state === "challenge" ? carrier.version : carrier.state === U ? U : "none";
  output.carrier_versions = `${side(header)}/${side(body)}`;
  if (sawBody) {
    if (body.state !== "absent") { try { encodeURIComponent(capture.body.value); } catch { throw new TypeError("invalid_unicode"); } }
    output.body_sha256 = body.state === "absent" ? null : sha(Buffer.from(capture.body.value, "utf8"));
  }
  const compared = ["terms_present", "terms_agree", "carrier_mismatch", "carriers_disjoint"];
  if (!sawHeader || !sawBody) {
    // A location that was not read never becomes `none`, `null` or `false`.
    for (const field of compared) output.unmeasured[field] = sawHeader ? "body_unobserved" : "header_unobserved";
  } else {
    output.terms_present = fromHeader && fromBody ? "both" : fromHeader ? "header_only" : fromBody ? "body_only" : "none";
    output.carrier_mismatch = output.carriers_disjoint = null;
    if (output.terms_present === "none") output.terms_agree = null;
    else if (output.terms_present !== "both") output.terms_agree = "one_sided";
    else {
      const found = agreement(header, body, map);
      output.terms_agree = found.terms_agree;
      // null only when no verified map was applied to the pair (§4).
      if (found.network_map_sha256) output.network_map_sha256 = found.network_map_sha256;
      if (found.terms_agree === U) {
        output.carrier_mismatch = output.carriers_disjoint = U;
        for (const field of compared.slice(1)) output.unmeasured[field] = found.reason;
        if (found.reason.startsWith("network_map_")) output.network_map_sha256 = U, output.unmeasured.network_map_sha256 = found.reason;
      } else {
        output.carrier_mismatch = found.carrier_mismatch ?? null;
        output.carriers_disjoint = found.carrier_mismatch === "disjoint";
      }
    }
  }
  if (complete && envelope.availability.state === "pass" && method.payment_expected === true) {
    output.challenge_correctness = verdict(header, body, output, envelope);
  }
  return output;
}

function tally(rows, field, keys = []) {
  const totals = Object.fromEntries(keys.map((key) => [key, 0]));
  for (const row of rows) totals[String(row[field])] = (totals[String(row[field])] ?? 0) + 1;
  return totals;
}

/** Counts refer to the supplied population. Missing captures never become passes. */
export function summarizeCarriers(population, captures, method, networkMapBytes = null) {
  if (!Array.isArray(population) || population.some((url) => !filled(url)) || new Set(population).size !== population.length) {
    throw new TypeError("population must contain unique nonempty resource URLs");
  }
  if (!Array.isArray(captures)) throw new TypeError("captures must be an array");
  const byUrl = new Map();
  for (const capture of captures) {
    if (!population.includes(capture?.url) || byUrl.has(capture.url)) throw new TypeError("capture URL is duplicate or outside the population");
    byUrl.set(capture.url, capture);
  }
  const observations = population.map((url) => observeCarriers(byUrl.get(url) ?? {
    url, outcome: "unavailable", status: null,
    header: { observed: false, value: null }, body: { observed: false, value: null },
  }, method, networkMapBytes));
  const checks = ["availability", "challenge_correctness"].map((name) => {
    const checked = observations.filter((o) => o[name].state !== "not_measured").length;
    return {
      id: `x402.${name.replace("_", "-")}`, level: "passive", checked,
      failed: observations.filter((o) => o[name].state === "fail").length,
      not_measured: population.length - checked,
      coverage: checked === population.length && checked !== 0 ? "complete" : checked === 0 ? "unmeasured" : "partial",
    };
  });
  const terms_source_counts = tally(observations, "terms_source", ["header", "body", "both", "none", "unobserved"]);
  const sources = Object.keys(terms_source_counts).filter((source) => terms_source_counts[source] > 0);
  const answered = observations.filter((o) => o.status === 402);
  // One table per read source: a body-only reading is never merged with a header reading.
  const by_document_source = Object.fromEntries(SOURCES.map((source) => {
    const rows = answered.filter((o) => o.document_source === source);
    return [source, {
      responses: rows.length,
      terms_present: tally(rows, "terms_present", ["both", "header_only", "body_only", "none", U]),
      header_state: tally(rows, "header_state", ["challenge", "malformed", "absent", U]),
      body_state: tally(rows, "body_state", ["challenge", "not_challenge", "not_json", "absent", U]),
      terms_agree: tally(rows, "terms_agree", ["bytes", "json", "offer", "differ", "one_sided", "null", U]),
      carrier_mismatch: tally(rows, "carrier_mismatch", ["header_superset", "header_subset", "disjoint", "partial_overlap", "null", U]),
      carriers_disjoint: tally(rows, "carriers_disjoint", ["true", "false", "null", U]),
      carrier_versions: tally(rows, "carrier_versions"),
    }];
  }));
  const bodies = new Map();
  for (const o of answered) {
    if (!pin(o.body_sha256)) continue;
    const entry = bodies.get(o.body_sha256) ?? { sha256: o.body_sha256, bytes: Buffer.byteLength(byUrl.get(o.url).body.value, "utf8"), count: 0, origins: new Set() };
    entry.count += 1;
    entry.origins.add(origin(o.url));
    bodies.set(o.body_sha256, entry);
  }
  const body_duplicates = [...bodies.values()].filter((entry) => entry.count > 1)
    .map((entry) => ({ ...entry, origins: entry.origins.size }))
    .sort((a, b) => b.count - a.count || (a.sha256 < b.sha256 ? -1 : 1));
  // Distinct routes, not rows: a route is observed if any of its rows read the header,
  // and present if any row that read it found a value (challenge or malformed).
  const routes = new Map();
  for (const o of answered) {
    const entry = routes.get(route(o.url)) ?? { origin: origin(o.url), observed: false, present: false };
    if (o.header_state !== U) { entry.observed = true; if (o.header_state !== "absent") entry.present = true; }
    routes.set(route(o.url), entry);
  }
  const hosts = new Map();
  for (const path of routes.values()) {
    const entry = hosts.get(path.origin) ?? { origin: path.origin, header_present_paths: 0, paths_observed: 0, paths_unobserved: 0 };
    if (!path.observed) entry.paths_unobserved += 1;
    else { entry.paths_observed += 1; if (path.present) entry.header_present_paths += 1; }
    hosts.set(entry.origin, entry);
  }
  const map = readNetworkMap(method, networkMapBytes);
  return {
    schema: METHOD, size: population.length, checks,
    terms_source: sources.length === 1 ? sources[0] : sources.length === 0 ? "unobserved" : "mixed",
    terms_source_counts,
    network_map: map.state === "verified" ? { state: "verified", version: map.version, sha256: map.sha256 } : { state: U, reason: map.reason },
    answered_402: answered.length, by_document_source, body_duplicates,
    header_presence: [...hosts.values()].sort((a, b) => (a.origin < b.origin ? -1 : 1)),
    observations,
  };
}

export { count as isCount, pin as isPin, sha as sha256 };
