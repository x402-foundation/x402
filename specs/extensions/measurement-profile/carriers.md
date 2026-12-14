# Measurement Profile: carrier observations for the HTTP method

**Status:** proposed addition to [draft-2](draft-2.md), for the same [#4563 review](https://github.com/x402-foundation/x402/pull/4563). This is not an adopted x402 standard. It changes no SDK, payment or settlement behaviour, and it changes no existing file of the draft.

A 402 can carry its terms in two places: the `PAYMENT-REQUIRED` header and the response body. Draft-2 records where readable terms were obtained (`terms_source`) and whether two readable copies `match` or `conflict`. On 13 and 14 December minia2auk and luisbanasco-hub worked out, in the review thread, what else an observation has to keep so that two collectors grade the same response the same way. This document writes those fields up as one change, as [proposed](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707638391) and [accepted for review](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7709290653). The three points minia2auk asked not to lose are answered in §1 (signed-record versioning), §3 and §6 (where `header_malformed` lives, and the verdict of every combination) and §5 (`unmeasured` as a value).

## 1. What this adds, and what keeps its bytes

This text adds one method identifier, `x402-http-carriers/draft-1`, and the observation fields a reducer derives under it. It adds no member to the signed record:

- `profile` stays `x402-measurement-profile/draft-2` and the record member list is the draft-2 list.
- The capture shape is the draft-2 capture shape.
- The method is declared in the method file the record already pins through `definition.method.sha256`. The network map is pinned inside that file (§2).

Consequences:

1. Every signed fixture that exists today keeps its bytes, its pointer digest and its verdict. `carriers/base-files.json` lists the path, size and SHA-256 of the 42 files of the profile at base revision `3ce1d7ee9d74d5713e1d501cf893c335c63617e0`; the test suite fails if any of them changes.
2. Rules are selected by `method.id`. The draft-2 reducer returns `definition_missing` for evidence that declares the carrier method, and the carrier reducer returns `definition_missing` for evidence that declares `x402-http-envelope/draft-2`. A record measured under one method MUST NOT be re-read under the other.
3. If a later revision carries carrier aggregates inside the signed record, the member list changes. That revision MUST use a new profile string and its own fixture list: the record member list and the profile version move together. This text does not do that.

The synthetic vectors are one file, `carriers/observations.json`. The signed record `carriers/fixtures/pass-carriers.json` carries the SHA-256 of that file in `definition.observations`, the same way a sealed run pins its observations: changing one byte of any vector changes the digest and the record no longer reproduces.

## 2. Method declaration

```json
{
  "id": "x402-http-carriers/draft-1",
  "request_method": "GET",
  "timeout_ms": 15000,
  "redirects": "manual",
  "retries": 0,
  "payment_expected": true,
  "network_map": {
    "uri": "https://publisher.example/fixtures/carriers/network-map.json",
    "sha256": "0e037db4f997cf610075fdaa821f3f1e357749cf287474ce39976917872c35db"
  }
}
```

The first six members mean what they mean in draft-2. `network_map` is REQUIRED. Two faults are told apart: without the member (absent or `null`) the map reason is `network_map_undeclared`; with a member that is not an object holding a string `uri` and a `sha256` of exactly 64 lowercase hex characters (an uppercase digest, a wrong length) it is `network_map_pin_malformed`. Either way both HTTP checks are `not_measured` with reason `definition_incomplete`, and a pair that reaches the offer rung records the map reason in `unmeasured`. A verifier MUST NOT follow `network_map.uri`; it compares the SHA-256 of the bytes it was given.

## 3. Carriers and their states

A **carrier** is a location of the 402 response that holds a challenge document: a JSON object with a nonempty `accepts` array. Parsing as JSON is not enough; `{"error":"Payment required"}` is a JSON body and is not a carrier. The `PAYMENT-REQUIRED` header is the norm and the body is the counter.

Each location has its own state.

| `header_state` | Meaning |
|---|---|
| `challenge` | Base64 of UTF-8 JSON, and the JSON is a carrier |
| `malformed` | A header value is present and is not a carrier. `header_reason` says why: `header_not_base64`, `header_not_utf8`, `header_not_json`, `header_not_challenge` |
| `absent` | The header was read and has no value |
| `unmeasured` | The header was not read |

| `body_state` | Meaning |
|---|---|
| `challenge` | The body is JSON and is a carrier |
| `not_challenge` | The body is JSON and is not a carrier |
| `not_json` | The body is not JSON |
| `absent` | The body was read and is empty |
| `unmeasured` | The body was not read |

**Where `header_malformed` lives.** It is `header_state: malformed`, a field of its own, not a fifth value of `terms_present`. Reasons:

- `terms_present` answers one question, which locations hold a carrier. That is two yes/no answers, hence four values. A malformed header is a fact about one location and can occur with either answer for the body: `cGF5bWVudCByZXF1aXJlZA==` over a valid v2 body is `body_only` and malformed at once. A fifth value would force a choice between the two facts.
- The published split of `terms_present` keeps its meaning. Rows with a malformed header and no body carrier stay inside `none`, and `header_state` tells them apart from rows with no header at all.
- The body gets the symmetric treatment (`not_challenge`, `not_json`), so the "JSON but not a challenge" boundary is visible on both sides.

The name used in the thread, `header_malformed`, is `header_state: malformed`.

## 4. Observation fields

All fields are per response and are derived from the capture; none is signed.

| Field | Values | Meaning |
|---|---|---|
| `document_source` | `both`, `header`, `body`, `unobserved` | Which locations the capture read. Aggregates are always split by it (§8) |
| `header_state`, `header_reason` | §3 | |
| `body_state` | §3 | |
| `terms_present` | `both`, `header_only`, `body_only`, `none`, `unmeasured` | Which locations hold a carrier |
| `terms_agree` | `bytes`, `json`, `offer`, `differ`, `one_sided`, `null`, `unmeasured` | First rung of §7 the two carriers reach. `one_sided` when only one location holds a carrier; `null` when none does |
| `carrier_mismatch` | `header_superset`, `header_subset`, `disjoint`, `partial_overlap`, `null`, `unmeasured` | Relation of the offer sets when `terms_agree` is `differ`; otherwise `null` |
| `carriers_disjoint` | `true`, `false`, `null`, `unmeasured` | `true` when `carrier_mismatch` is `disjoint`; `null` unless both locations hold a carrier |
| `carrier_versions` | `"<header>/<body>"` | Each side is `1`, `2`, `unknown` (a carrier without a recognised `x402Version`), `none` (no carrier) or `unmeasured` |
| `body_sha256` | hex, `null`, `unmeasured` | SHA-256 of the body bytes; `null` when the body is empty |
| `network_map_sha256` | hex, `null`, `unmeasured` | Digest of the verified map whenever one was applied to the pair: on `offer` and `differ`, and on `unmeasured` with reason `offer_key_unreadable`. `unmeasured` when the pair needed the map and no verified map was available. `null` only when no verified map was applied to the pair |
| `unmeasured` | object | One reason per field whose value is `unmeasured` |

`availability` and `challenge_correctness` keep the draft-2 shape `{state, reason}`. For a response whose status is not 402 the carrier fields are `null`: they do not apply, which is different from not having been measured.

`document_source` here records what was read. The presence meaning it had early in the thread (`both` = terms in both places) is carried by `terms_present`.

## 5. `unmeasured` is a value

Every field in §4 that depends on something that can be missing has `unmeasured` in its value set, and the `unmeasured` object states the reason: `header_unobserved`, `body_unobserved`, `no_http_response`, `capture_unavailable`, `network_map_undeclared`, `network_map_pin_malformed`, `network_map_unavailable`, `network_map_digest_mismatch`, `network_map_unsupported`, `offer_key_unreadable`.

Rules:

1. A reducer MUST NOT turn "not captured" into `none`, `null`, `false` or `absent`. A capture that did not read the body cannot say `header_only`; it says `terms_present: unmeasured`.
2. `null` means the field does not apply. `unmeasured` means it applies and could not be established. They are counted separately.
3. `unmeasured` rows stay in every aggregate under their own key.
4. A missing or altered network map affects only the responses that reach the offer rung. `bytes`, `json`, `one_sided` and `null` do not need the map and keep their values.

## 6. Reducer: every combination has a verdict

For a response with status 402, a complete method and `payment_expected: true`, `challenge_correctness` is:

| `header_state` | body `challenge` | body `not_challenge`, `not_json`, `absent` | body `unmeasured` |
|---|---|---|---|
| `challenge`, core readable | `both`; ladder. `pass`, except `not_measured: carriers_disjoint` when the offer sets are disjoint, and `not_measured` with the reason of §5 when the relation is `unmeasured` | `header_only`, `one_sided`. `pass` | `terms_present: unmeasured`. `pass` |
| `challenge`, core fails | `fail: header_field_issues` | `fail: header_field_issues` | `fail: header_field_issues` |
| `malformed` | `body_only`, `one_sided`. `fail` with `header_reason` | `none`, `null`. `fail` with `header_reason` | `unmeasured`. `fail` with `header_reason` |
| `absent` | `body_only`, `one_sided`. v2 body: `fail: header_absent`. v1 body: `not_measured: v1_body_carrier`. No recognised version: `not_measured: version_unknown` | `none`, `null`. `not_measured: no_challenge_document` | `unmeasured`. `not_measured: body_unobserved` |
| `unmeasured` | `not_measured: header_unavailable` | `not_measured: header_unavailable` | `not_measured: header_unavailable` |

"Core readable" is the draft-2 header projection, unchanged; both implementations call the draft-2 code for it. A passing verdict has reason `canonical_header_core_readable`.

Two principles produce the table:

- A `fail` needs evidence that the response is an x402 attempt and that it is wrong: a `PAYMENT-REQUIRED` value that is not a readable challenge, or a v2 challenge sent only in the body. A valid body does not rescue a malformed header.
- A `pass` on the header stands only while nothing measured contradicts it. Disjoint carriers, or a relation that could not be established, give `not_measured`, not `pass` and not `fail`: the header is well formed and the response does not say which terms hold.

Where this differs from `x402-http-envelope/draft-2`, on the same capture:

| Case | Envelope method | Carrier method |
|---|---|---|
| No header, no body carrier | `fail: header_absent` | `not_measured: no_challenge_document` |
| No header, v1 or unversioned body carrier | `fail: header_absent` | `not_measured` |
| No header, body not read | `fail: header_absent` | `not_measured: body_unobserved` |
| Valid header, disjoint body carrier | `pass` | `not_measured: carriers_disjoint` |
| Valid header, relation not established | `pass` | `not_measured` |
| Header present and unreadable | `fail: header_unreadable` | `fail` with one of the four `header_reason` values |

Neither method reinterprets the other's records (§1).

## 7. Offer comparison and the pinned network map

When both locations hold a carrier, `terms_agree` is the first rung reached:

1. `bytes`: the decoded header text equals the body text.
2. `json`: the two documents are the same JSON value (member order and whitespace ignored, types not).
3. `offer`: the two sets of offer keys are equal.
4. `differ`: they are not; `carrier_mismatch` gives the relation.

The offer key of an `accepts` entry is (`payTo` ASCII-lowercased, amount, `asset` ASCII-lowercased, network through the map). The amount is `amount`, or `maxAmountRequired` in a v1 entry. A network name the map lists is replaced by its `caip2`; a name it does not list is compared literally and never guessed. If any entry of either carrier lacks one of the four parts as a nonempty string, the relation is `unmeasured` with reason `offer_key_unreadable`.

The map is `network-map/v1`, pinned by SHA-256 in the method (§2). `carriers/network-map.json` is the exact file whose digest was given in the thread. Rungs 3 and 4 are valid only under a verified map. Every pair the map was applied to records `network_map_sha256`, including a pair whose relation is `unmeasured: offer_key_unreadable`: the map was applied, and it was the offer keys that could not be read. Lowercasing is the rule the pinned map states; it is not correct for case-sensitive address encodings, and a later map version can change it without changing this text.

## 8. Aggregates

`summarizeCarriers` reports, over the responses with status 402:

- `by_document_source`: one table per read source (`both`, `header`, `body`, `unobserved`) with the counts of `terms_present`, `header_state`, `body_state`, `terms_agree`, `carrier_mismatch`, `carriers_disjoint` and `carrier_versions`. A body-only reading is never added to a header reading.
- `body_duplicates`: `{sha256, bytes, count, origins}` for each body digest seen more than once. It separates one shared error page from many distinct bodies.
- `header_presence`: per origin, `header_present_paths`, `paths_observed` and `paths_unobserved`, counted over distinct routes, not rows. A route is the origin plus the path as written, without query string or fragment: the same path asked with two query strings is one route. A route counts in `paths_observed` when at least one of its rows read the header, and otherwise in `paths_unobserved`. It counts in `header_present_paths` when at least one of its rows that read the header found it present (`header_state` `challenge` or `malformed`), so a route with rows both with and without the header counts as present. An origin with `0 / n` never sends the header; `k / n` with `0 < k < n` points at per-route configuration.

The record-level `checks` and `terms_source` are computed as in draft-2 and are the only values a signed record states.

## 9. Conformance vectors and reproduction

| File | Content |
|---|---|
| `carriers/observations.json` | 53 synthetic captures with their expected values, including the three vectors published in the thread (`published_as`), one vector for each of the 20 combinations of §6, a 57-byte error body repeated on two origins with its `body_sha256` stated (`body_duplicates` count 2), an `offer` vector that states `network_map_sha256`, and one route asked with three query strings for `header_presence` |
| `carriers/cases.json` | 13 cases that depend on the method or on the supplied map bytes: map missing, altered, unsupported or undeclared; a map pin in uppercase or of the wrong length; the map digest on an unreadable offer key; the envelope method; payment scope |
| `carriers/method.json`, `population.json`, `network-map.json` | The pinned definition |
| `carriers/fixtures/pass-carriers.json` | Signed record over the vector file |
| `carriers/observe-carriers.mjs`, `carriers/check-python.py` | Separate Node and Python reducers |
| `carriers/replay.mjs` | Recomputes the record counts from supplied bytes |
| `carriers/base-files.json` | The 42 files of the base revision |

All hosts are `.example` and every `payTo` is a placeholder. Expected values are written by hand in `build-fixtures.mjs`; neither reducer produces them.

```bash
node specs/extensions/measurement-profile/carriers/build-fixtures.mjs
node --test specs/extensions/measurement-profile/carriers/observe-carriers.test.mjs
python3 specs/extensions/measurement-profile/carriers/check-python.py
node specs/extensions/measurement-profile/carriers/cross-check.mjs
node specs/extensions/measurement-profile/carriers/replay.mjs
```

`cross-check.mjs` requires the Node and Python observations, case results and aggregates to be equal member by member. The two implementations have the same operator; agreement between them is not independent confirmation.

## 10. Worked example

The only real data in this text are aggregates of one sealed run, `c-20261213T032008Z`, each already published in the review thread. The observations behind them are not part of this change.

| Aggregate | Value | Published in |
|---|---|---|
| Responses with status 402 | 8,390 | [7670020006](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7670020006); run id in [7674659607](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7674659607) |
| `terms_present`: `both` / `header_only` / `body_only` / `none` | 6,000 / 2,316 / 50 / 24 | [7699818196](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7699818196) |
| `terms_agree`: `bytes` / `json` / `offer` / `differ` / `one_sided` | 2,133 / 300 / 3,179 / 388 / 2,249 | [7682756259](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682756259) |
| `carrier_mismatch` of the 388: `header_superset` / `header_subset` / `disjoint` | 323 / 20 / 45 | [7680728971](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7680728971); unchanged with the network in the key, [7681649015](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681649015) |

Reading them with this text:

- 6,000 + 2,316 + 50 + 24 = 8,390: every 402 has a `terms_present` value.
- 2,133 + 300 + 3,179 + 388 = 6,000: the four rungs cover the `both` rows.
- The 45 `disjoint` rows are the ones §6 grades `not_measured: carriers_disjoint`.
- The published `one_sided` figure, 2,249, was counted before the carrier definition was settled, over the rows where both locations parsed as JSON. Under §3 a JSON body without `accepts` is not a carrier, so `one_sided` is the `header_only` and `body_only` rows. The figure is kept here as published and is not recomputed.

## 11. Where each field was agreed

Links are to comments on [#4563](https://github.com/x402-foundation/x402/pull/4563). "Raised" is the comment that asked for the field, "settled" the one that fixed its definition.

| Field or rule | Raised | Settled |
| --- | --- | --- |
| `document_source`: the read source is a column, and body-only reads are historical | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7676008841) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7676496415) |
| `PAYMENT-REQUIRED` is the norm and the body is the counter | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7680510355) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7680728971) |
| A carrier is a document that parses as a challenge with a nonempty `accepts[]`; `terms_present: both \| header_only \| body_only \| none` | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7697999412) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7699818196), [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7703555244) |
| `header_malformed` as a carrier state, apart from absence | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7705546579) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7705662098) |
| `header_not_json` as the challenge-check reason, and the two fixture boundaries | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707489936) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707638391) |
| `terms_agree: bytes \| json \| offer \| differ \| one_sided \| null`, a level and not a boolean | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682620634) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682756259), [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682778126) |
| `one_sided` keeps its direction | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682778126) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7695266843), [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7699818196) |
| `carrier_mismatch` is its own reported value, with a denominator and a split by offer-set intersection | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7678274247), [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7680510355) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7680728971) |
| `carriers_disjoint`, with challenge correctness `not_measured` and not `failed` | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681534867) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681649015) |
| `carrier_versions`, and byte equality asserted only within one version | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681534867) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681649015) |
| The network map is pinned by digest, and the digest travels next to the level | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681534867), [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682778126) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7681649015), [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7695266843) |
| A body-only challenge is graded by its version; an unversioned one stays `version: unknown` | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7703555244) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7703706389), [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7705546579) |
| A 402 with no challenge document has not established terms: `not_measured`, not `failed` | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7673741387), [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7678274247) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707638391) |
| `body_sha256` with a duplicate count | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707489936) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707638391) |
| `header_present_paths / paths_observed` per origin | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707489936) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707638391) |
| The three synthetic vectors | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707489936) | [luisbanasco-hub](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7707638391) |
| The three review points answered here | [minia2auk](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7709290653) | this document |

## 12. Remaining review decisions

1. **Per-offer provenance.** A `source` on each offer was raised in [7682778126](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7682778126). It is not in this text: `terms_present` already gives the direction of every `one_sided` row, and `carrier_mismatch` gives the relation of the two sets. A per-offer field would be an addition to the capture reading, not a change to the fields above.
2. **v1 carriers sent only in the body.** They are graded `not_measured: v1_body_carrier`. The profile defines a core projection for the v2 header only; grading a v1 body needs a v1 projection that does not exist yet.
3. **`document_source`.** This text uses it for what the capture read and moves the presence meaning to `terms_present` (§4). If reviewers prefer the earlier meaning, the read source needs another name; the values and the aggregates do not change.
4. **Carrier aggregates inside the signed record.** Not done here. It changes the record member list and therefore needs a new profile string and fixture list (§1).
5. **Address case.** The pinned map states ASCII lowercasing for `payTo` and `asset`. A map version that is exact for case-sensitive encodings would be pinned by its own digest.
