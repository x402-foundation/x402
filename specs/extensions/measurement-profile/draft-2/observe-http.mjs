// Offline observations only. This module never sends a request or a payment.
export const METHOD = "x402-http-envelope/draft-2";
const FIELDS = ["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds"];
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v) => typeof v === "string" && v.trim().length > 0;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const result = (state, reason) => ({ state, reason });

function readTerms(value, observed, encoded) {
  if (!observed) return { state: "unavailable" };
  if (value === null || value === "") return { state: "absent" };
  let document;
  try {
    const json = encoded
      ? new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)))
      : value;
    document = JSON.parse(json);
  } catch {
    return { state: "unreadable" };
  }
  const issues = [];
  if (!object(document)) return { state: "field_issues", issues: ["$"] };
  if (document.x402Version !== 2) issues.push("x402Version");
  if (!object(document.resource) || !text(document.resource.url)) issues.push("resource.url");
  if (!Array.isArray(document.accepts) || document.accepts.length === 0) {
    issues.push("accepts");
  } else {
    document.accepts.forEach((option, index) => {
      for (const key of FIELDS) {
        const value = option?.[key];
        const valid = key === "maxTimeoutSeconds"
          ? typeof value === "number" && Number.isFinite(value) && value >= 0
          : key === "amount" ? typeof value === "string" && /^[0-9]+$/.test(value) : text(value);
        if (!valid) issues.push(`accepts[${index}].${key}`);
      }
    });
  }
  if (issues.length) return { state: "field_issues", issues };
  return {
    state: "core_readable",
    terms: {
      x402Version: 2,
      resource_url: document.resource.url,
      accepts: document.accepts.map((option) => Object.fromEntries(FIELDS.map((key) => [key, option[key]]))),
    },
  };
}

function validateCapture(capture) {
  if (!object(capture) || !text(capture.url)) throw new TypeError("capture.url is required");
  if (!["response", "no_response", "unavailable"].includes(capture.outcome)) throw new TypeError("invalid capture.outcome");
  if (capture.outcome === "response") {
    if (!Number.isInteger(capture.status) || capture.status < 100 || capture.status > 599) throw new TypeError("response requires an HTTP status");
  } else if (capture.status !== null) throw new TypeError("a capture without a response requires status=null");
  if (capture.outcome === "no_response" && !["timeout", "dns", "tls", "connection"].includes(capture.error)) {
    throw new TypeError("no_response requires the recorded transport error");
  }
  for (const location of ["header", "body"]) {
    const part = capture[location];
    if (!object(part) || typeof part.observed !== "boolean" || !(part.value === null || typeof part.value === "string")) {
      throw new TypeError(`${location} requires {observed:boolean,value:string|null}`);
    }
    if (!part.observed && part.value !== null) throw new TypeError(`${location} cannot contain unobserved bytes`);
    if (capture.outcome !== "response" && (part.observed || part.value !== null)) throw new TypeError("no response fields without a response");
  }
}

/** Read a saved unpaid exchange under the explicitly declared acquisition method. */
export function observeHttp(capture, method) {
  validateCapture(capture);
  const header = readTerms(capture.header.value, capture.header.observed, true);
  const body = readTerms(capture.body.value, capture.body.observed, false);
  const fromHeader = header.state === "core_readable";
  const fromBody = body.state === "core_readable";
  const terms_source = fromHeader && fromBody ? "both" : fromHeader ? "header" : fromBody ? "body"
    : !capture.header.observed && !capture.body.observed ? "unobserved" : "none";
  const terms_agreement = fromHeader && fromBody
    ? JSON.stringify(header.terms) === JSON.stringify(body.terms) ? "match" : "conflict"
    : !capture.header.observed || !capture.body.observed ? "unobserved" : "not_comparable";
  const output = {
    url: capture.url, status: capture.status,
    availability: result("not_measured", "definition_incomplete"),
    challenge_correctness: result("not_measured", "definition_incomplete"),
    terms_source, terms_agreement,
    inspected: { header: capture.header.observed, body: capture.body.observed },
    header, body,
    resource_url_matches_request: fromHeader ? header.terms.resource_url === capture.url : null,
  };
  if (!object(method) || method.id !== METHOD) {
    output.availability.reason = output.challenge_correctness.reason = "definition_missing";
    return output;
  }
  if (method.request_method !== "GET" || !count(method.timeout_ms) || method.timeout_ms === 0
      || method.redirects !== "manual" || method.retries !== 0) return output;
  if (capture.outcome === "unavailable") {
    output.availability.reason = output.challenge_correctness.reason = "capture_unavailable";
    return output;
  }
  if (capture.outcome === "no_response") {
    output.availability = result("fail", capture.error);
    output.challenge_correctness = result("not_measured", "no_http_response");
    return output;
  }
  output.availability = result("pass", "http_response");
  if (method.payment_expected !== true) {
    output.challenge_correctness.reason = method.payment_expected === false ? "payment_not_expected" : "definition_incomplete";
  } else if (capture.status !== 402) {
    output.challenge_correctness = result("fail", "status_not_402");
  } else if (!capture.header.observed) {
    output.challenge_correctness = result("not_measured", "header_unavailable");
  } else {
    output.challenge_correctness = fromHeader ? result("pass", "canonical_header_core_readable")
      : result("fail", `header_${header.state}`);
  }
  return output;
}

/** Counts refer to the supplied population. Missing captures never become passes. */
export function summarizeHttp(population, captures, method) {
  if (!Array.isArray(population) || population.some((url) => !text(url)) || new Set(population).size !== population.length) {
    throw new TypeError("population must contain unique nonempty resource URLs");
  }
  if (!Array.isArray(captures)) throw new TypeError("captures must be an array");
  const byUrl = new Map();
  for (const capture of captures) {
    if (!population.includes(capture?.url) || byUrl.has(capture.url)) throw new TypeError("capture URL is duplicate or outside the population");
    byUrl.set(capture.url, capture);
  }
  const observations = population.map((url) => observeHttp(byUrl.get(url) ?? {
    url, outcome: "unavailable", status: null,
    header: { observed: false, value: null }, body: { observed: false, value: null },
  }, method));
  const checks = ["availability", "challenge_correctness"].map((name) => {
    const checked = observations.filter((o) => o[name].state !== "not_measured").length;
    return {
      id: `x402.${name.replace("_", "-")}`, level: "passive", checked,
      failed: observations.filter((o) => o[name].state === "fail").length,
      not_measured: population.length - checked,
      coverage: checked === population.length && checked !== 0 ? "complete" : checked === 0 ? "unmeasured" : "partial",
    };
  });
  const terms_source_counts = Object.fromEntries(["header", "body", "both", "none", "unobserved"].map((source) => [source,
    observations.filter((o) => o.terms_source === source).length]));
  const sources = Object.keys(terms_source_counts).filter((source) => terms_source_counts[source] > 0);
  return {
    schema: METHOD, size: population.length, checks,
    terms_source: sources.length === 1 ? sources[0] : sources.length === 0 ? "unobserved" : "mixed",
    terms_source_counts,
    terms_conflicts: observations.filter((o) => o.terms_agreement === "conflict").length,
    observations,
  };
}
