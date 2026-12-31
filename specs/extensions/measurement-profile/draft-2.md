# Measurement Profile: draft-2 HTTP observations

**Status:** proposed revision of [draft-1](../measurement-profile.md), for the same [#4563 review](https://github.com/x402-foundation/x402/pull/4563) (succeeded by [draft-3](draft-3.md) for check-table accounting and idempotency split). This is not an adopted x402 standard. It changes no SDK, payment or settlement behaviour.

This revision addresses [meloliva14's two reporting gaps](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7334838422): availability and challenge failure definitions, and where a collector read payment terms. The original ten signed fixtures remain unchanged under `x402-measurement-profile/draft-1`. In particular, draft-1's `undefined-check.json` still rejects `x402.challenge-correctness` as `definition_missing`. The checker selects rules by `record.profile`; a newer table MUST NOT reinterpret an older signed record.

## 1. Record changes

Use `profile: "x402-measurement-profile/draft-2"`. All draft-1 rules continue except the explicit changes below.

| Definition member | Meaning |
| --- | --- |
| `terms_source` | `header`, `body`, `both`, `none`, `unobserved`, `listing` or `mixed`. `payment_required` is retained only by draft-1, where its location remains unspecified. |
| `method` | `{uri, sha256}` identifying the exact acquisition and interpretation method. Required when either new HTTP check has a result. |
| `observations` | `{uri, sha256}` identifying the retained per-resource observations. Required for either new HTTP result or `terms_source: "mixed"`. |

These references pin the exact served bytes, not a reserialisation. The existing record pointer still pins the record's JCS bytes. Readers MUST verify each pin before using its evidence. A record whose signature validates can still contain false counts; evidence reconstruction is a separate operation.

`terms_source` records where readable terms were obtained, not which locations were inspected. Per-response observations MUST also say whether the header and body were observable. A readable header and an unobservable body give `header`, with body inspection false; they do not establish that the body lacked terms. When neither location was inspectable, use `unobserved`. When inspected locations supplied no readable terms, use `none`. A mixed population MUST retain per-response sources and their counts in pinned observations.

## 2. Added checks and denominators

| Id | Level / probe / unit | Checked | Failed |
| --- | --- | --- | --- |
| `x402.availability` | `passive` / `unpaid_request` / `resource` | A completed attempt under the pinned method | No HTTP response within the declared bound, with a recorded timeout, DNS, TLS or connection error |
| `x402.challenge-correctness` | `passive` / `unpaid_request` / `resource` | A resource declared to require payment, with enough captured HTTP evidence to decide the envelope test below | Status other than 402; or, on 402 with observable headers, a missing, unreadable or structurally unreadable canonical `PAYMENT-REQUIRED` header |

A 404, 410 or 500 is an HTTP response, so it passes the narrow availability check and fails challenge correctness for an in-scope paid resource. This is reachability, not successful service or paid delivery. A 200 response is treated the same way when payment was declared expected. For a declared free resource, challenge correctness is not measured.

A completed timeout fails availability but leaves challenge correctness unmeasured. A lost capture or an unknown acquisition method leaves the affected checks unmeasured. A 402 whose headers were hidden by the collector leaves challenge correctness unmeasured; an observed absent header fails. A captured non-402 status is already sufficient to fail challenge correctness, even when the header was unavailable.

`checked` excludes unmeasured units; `failed` is a subset of `checked`. `population.size - checked` MUST remain visible, and MUST NOT be included as passed. A zero-size or zero-checked population does not establish complete coverage. Record validity means the stated rules were met, not that all resources passed or that coverage is complete.

The two new checks cannot be reported from `listing`, `chain_read`, `paid_call` or `permissioned` records. An unpaid phase accompanying another probe MUST be represented separately with its own method and evidence. Existing permissioned checks retain draft-1's rules.

## 3. Pinned HTTP method

The accompanying executable method is `x402-http-envelope/draft-2`. Its acquisition declaration requires:

```json
{
  "id": "x402-http-envelope/draft-2",
  "request_method": "GET",
  "timeout_ms": 15000,
  "redirects": "manual",
  "retries": 0,
  "payment_expected": true
}
```

`timeout_ms` MUST be a positive safe integer; the example value is not mandatory. This method interprets one unpaid GET per resource, without redirects or retries. Other acquisition policies require a different named method; the reference reducer reports `definition_missing` or `definition_incomplete` rather than inventing a denominator. `payment_expected` MUST be explicitly true to assess challenge correctness. False means outside that check's scope; absent or null leaves its definition incomplete.

The method MUST retain the population, observation date, acquisition policy and per-resource capture, including failures. Its captures have this shape:

```json
{
  "url": "https://seller.example/news",
  "outcome": "response",
  "status": 402,
  "header": { "observed": true, "value": "base64 of the captured PAYMENT-REQUIRED value" },
  "body": { "observed": true, "value": null }
}
```

`outcome` is `response`, `no_response` or `unavailable`. `no_response` requires a recorded `error` of `timeout`, `dns`, `tls` or `connection`. A capture without a response MUST have status null and both locations unobserved with value null. For an observable location, value null records absence; for an unobservable location, value MUST be null. An omitted population member is unavailable, not a pass. Duplicate and out-of-population captures are rejected.

### Canonical header check

HTTP v2 places protocol information in headers; the response body is the server's to define. See [HTTP transport](../../transports-v2/http.md#payment-required-signaling) and [PaymentRequired](../../x402-specification-v2.md#51-paymentrequired-schema).

This method checks the following bounded core projection, in every advertised option:

- Base64 decoding, valid UTF-8 and a JSON object.
- `x402Version` equal to 2.
- A `resource` object with a nonempty string `url`.
- A nonempty `accepts` array.
- Nonempty strings `scheme`, `network`, `asset` and `payTo`.
- A decimal digit string `amount`, retained as a string.
- A finite non-negative number `maxTimeoutSeconds`.

These are core-field readability checks, not complete scheme or extension validation. They do not establish address validity, chain availability, facilitator support, an EIP-712 domain, a recognised payment flow, signature validity, settlement or delivery. Optional metadata and extensions are outside this projection. A collector claiming full schema or stock-client payment compatibility MUST name a stricter method and its supported schemes.

A header-only challenge can pass. A body-only response can provide terms for a compatibility collector but fails this canonical HTTP check. When both locations contain readable core terms, the method retains `match` or `conflict` over protocol version, resource URL and all six option fields in option order. Body conflict does not change the canonical header's structural result; a consumer can separately hold the discrepancy. A non-comparable or unobserved body MUST NOT be reported as a match. Exact resource-URL equality is also reported separately, without asserting equivalence of differently encoded URLs.

## 4. Validation additions

Reference checker correction (8 December): see [Unicode and exact-count erratum](draft-2/UNICODE-ERRATUM.md). The existing JCS input boundary applies before digest/signature checks; invalid Unicode returns `invalid_unicode`. The original signed fixtures are unchanged.

**Exact-count change (8 December).** The reference checker returns `malformed` for a count outside the nonnegative safe-integer range (0 through 9,007,199,254,740,991). Earlier JavaScript checks could accept an imprecise count after rounding.

The draft-1 validation order remains. Before level checks, apply these additions:

| Reason | Condition |
| --- | --- |
| `malformed` | A draft-2 term source is not in §1, or a reference has an unknown member or wrong type. |
| `not_pinned` | A method or observation reference lacks its lowercase SHA-256. |
| `definition_incomplete` | A new HTTP result lacks method or observations, or a mixed source lacks observations. |
| `definition_mismatch` | A new HTTP result uses a unit other than resource. |
| `result_above_probe_level` | A new HTTP result uses a probe other than unpaid_request. |

These checks validate the signed record, not the referenced source contents. The offline evidence verifier additionally compares all three supplied byte digests, population size, both named check counts and the aggregate term source. It never follows a URI. `reproduced` is limited to those two counts under the declared method; it does not validate other checks or establish that an operator actually made the captures at the signed time.

## 5. Reproduction

From the repository root:

```sh
node specs/extensions/measurement-profile/check-fixtures.mjs
node specs/extensions/measurement-profile/check-fixtures.mjs --fixtures draft-2/fixtures
node --test specs/extensions/measurement-profile/draft-2/observe-http.test.mjs
node specs/extensions/measurement-profile/draft-2/replay.mjs
python3 specs/extensions/measurement-profile/draft-2/check-python.py
node specs/extensions/measurement-profile/draft-2/cross-check.mjs
```

Node uses built-ins only. The separate Python implementation uses `cryptography` for Ed25519 and does not invoke or import the JavaScript checker. The tested Python environment is Python 3.12 with `cryptography==50.0.0`; install that dependency in an isolated environment before the last two commands. Its agreement is a second implementation in the same operator's test, not a new outside review. Fixture captures are synthetic `.example` exchanges; no wallet, signature of a payment, network probe or settlement is performed.

`build-fixtures.mjs` regenerates only draft-2 synthetic cases. The original ten fixtures and key set remain at their original paths, with an immutable source reference in `draft-2/history.json`. A new unknown-id negative control uses `x402.not-a-defined-check`, so the historical draft-1 negative case is not silently changed into a positive.

## 6. Remaining review decisions

- This method deliberately measures an HTTP core envelope. Broader stock-client compatibility, optional extensions and scheme-specific fields require further definitions.
- A failed-payment check needs an actual paid-call method that distinguishes terminal failure from pending settlement and unknown outcomes. No unpaid observation establishes it; this revision does not define or exercise that check.
- The reviewer's offer to map a census is not an accepted mapping or endorsement of draft-2. DSHCorrectover [independently reran the corrected reference checker](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7504796444). The census mapping and maintainer decision remain open.
- Placement, names, detached Ed25519 versus JWS, trust-anchor/rotation policy and permissioned check methods remain maintainer decisions from draft-1.

Credit for the absent-verifier discussion also includes DSHCorrectover's [reported edge run](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7237487058), [record replay](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7237538411) and [agreement](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7248102082). Those are the contributors' separate reported results, not tests performed by this revision.
