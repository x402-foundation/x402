# Measurement Profile: draft-3 complete check accounting and idempotency split

**Status:** proposed revision of [draft-2](draft-2.md) and [draft-1](../measurement-profile.md), for the [#4563 review](https://github.com/x402-foundation/x402/pull/4563). This is not an adopted x402 standard. It changes no SDK, payment or settlement behaviour.

This revision addresses [romeoreynolds's Python reproduction and negative-control findings](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7466060374): complete per-version check accounting, non-vacuous `checks` counts, minimum probe and readable-terms guards on `x402.payto-nonzero`, reviewer-asserted permission provenance, optional `not_measured` reasons, and splitting retry idempotency into buyer-side nonce reuse versus seller-side retry handling (referencing sarmadahsan's export in [#4367](https://github.com/x402-foundation/x402/issues/4367)). All ten `draft-1` fixtures and all eight `draft-2` fixtures remain byte-for-byte unchanged under their profile identifiers; `draft-3/history.json` pins all eighteen prior fixtures plus `key-set.json`.

## 1. Record changes

Use `profile: "x402-measurement-profile/draft-3"`. All `draft-2` rules continue except the explicit changes below.

| Member | Location | Meaning |
| --- | --- | --- |
| `permission` | `definition.permission` (optional, allowed only when `probe_level: "permissioned"`) | `{granted_by, scope, as_of, sha256}` naming who granted operator/code access (`granted_by`), what target/window it covered (`scope`), when it was granted (`as_of`, RFC 3339 UTC), and the lowercase SHA-256 digest of the grant artifact (`sha256`). |
| `reason` | `not_measured[]` item (optional) | One of `no_permission`, `out_of_scope`, `fetch_failed` or `not_defined`, separating checks the collector did not attempt from checks blocked by missing access, failed acquisition or absent profile failure criteria. |

### Reviewer-asserted nature of `permissioned` checks

A `permissioned` check result is reviewer-asserted. Even when `definition.permission` pins a grant artifact (`granted_by`, `scope`, `as_of`, `sha256`), profile validation verifies only the publisher's Ed25519 signature and the presence of a 64-hex `sha256` pin — not a counterparty signature from the target operator. Readers who require bilateral proof of authorization MUST verify the pinned grant artifact out-of-band.

## 2. Check table and split of `x402.settle-idempotency`

In `draft-1` and `draft-2`, `x402.settle-idempotency` combined two distinct behaviours: whether a retrying buyer re-signs a fresh payment authorization (producing a new `exact` nonce and therefore a distinct second payment, as shown in [#4367](https://github.com/x402-foundation/x402/issues/4367)), and whether a seller honours an intent key or stored settlement result when the same intent is retried after a lost response.

`draft-3` retires the combined `x402.settle-idempotency` identifier (naming it in a `draft-3` record rejects with `definition_missing`) and replaces it with two separate checks in the seven-entry `draft-3` check table:

| Id | Level | Allowed `probe_level` | Fails when |
| --- | --- | --- | --- |
| `x402.payto-nonzero` | `passive` | `listing`, `unpaid_request`, `paid_call`, `permissioned` (requires `terms_source` other than `none` or `unobserved`) | Any advertised `accepts[].payTo` is the zero address of its network. |
| `x402.availability` | `passive` | `unpaid_request` (requires pinned `method` + `observations`, `unit: "resource"`) | No HTTP response within the declared bound under `x402-http-envelope/draft-2`. |
| `x402.challenge-correctness` | `passive` | `unpaid_request` (requires pinned `method` + `observations`, `unit: "resource"`) | Non-402 response on a paid resource, or missing/unreadable canonical `PAYMENT-REQUIRED` header on 402. |
| `x402.client-intent-nonce` | `passive` | `paid_call`, `permissioned` | A buyer retry of the same payment intent signs a new authorization nonce instead of reusing the intent's original authorization. |
| `x402.seller-retry-idempotency` | `permissioned` | `permissioned` | A request retried with the same intent key or authorization after a lost settlement response settles a second payment. |
| `x402.replay-protection` | `permissioned` | `permissioned` | A payment payload that has already settled is accepted for settlement again. |
| `x402.payto-key-storage` | `permissioned` | *(not defined in `draft-3`; `not_measured` only)* | Not defined in this draft (`reason: "not_defined"` when annotated). |

## 3. Complete accounting, non-vacuous counts and terms guards

1. **Every table check accounted for once (`incomplete_check_accounting`):** Every check identifier in §2 MUST appear exactly once in a `draft-3` record, either in `checks` or in `not_measured`. Dropping unmeasured or `permissioned` checks so a record appears cleaner than one that discloses them is rejected.
2. **Non-vacuous `checks` (`zero_checked_in_results`):** Every entry in `checks` MUST have `checked >= 1`. A check that reached zero units (`checked: 0`) MUST appear in `not_measured` (for example with `reason: "fetch_failed"` or `reason: "out_of_scope"`), never in `checks` as a vacuous zero-failure result.
3. **Terms and probe floor on `x402.payto-nonzero`:** Because `x402.payto-nonzero` inspects advertised `accepts[].payTo` terms, reporting it in `checks` with `terms_source: "none"` or `terms_source: "unobserved"` fails with `terms_unavailable`, and reporting it at `probe_level: "chain_read"` fails with `result_above_probe_level`.

## 4. Validation additions

`draft-3` inherits the [8 December Unicode scalar and exact-count erratum](draft-2/UNICODE-ERRATUM.md) (addressing [DSHCorrectover's lone-surrogate divergence finding](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7473574722): unpaired surrogates and RFC 7493 §2.1 noncharacters reject with `invalid_unicode` before canonicalization or signature checks, and counts are restricted to nonnegative IEEE-754 safe integers) and preserves the validation order of `draft-1` and `draft-2`, inserting its new checks at their corresponding requirements:

| Reason | Requirement | Condition in `draft-3` |
| --- | --- | --- |
| `invalid_unicode` | — | Any string or property name in `record`, `pointer`, or `keySet` contains a lone UTF-16 surrogate (`U+D800..U+DFFF`) or RFC 7493 §2.1 noncharacter. |
| `malformed` | — | `definition.permission` appears when `probe_level` is not `permissioned`, has unknown/empty fields or invalid `as_of`, `not_measured[].reason` is outside `{no_permission, out_of_scope, fetch_failed, not_defined}`, or any count exceeds `Number.MAX_SAFE_INTEGER`. |
| `not_pinned` | 2 | `definition.permission` lacks a 64-character lowercase hex `sha256`. |
| `definition_missing` | 4 | A check id is outside §2 (including the retired combined `x402.settle-idempotency`), or `x402.payto-key-storage` appears in `checks`. |
| `terms_unavailable` | 4 | `x402.payto-nonzero` appears in `checks` while `definition.terms_source` is `none` or `unobserved`. |
| `zero_checked_in_results` | 3 | Any entry in `checks` has `checked: 0`. |
| `incomplete_check_accounting` | 3 | Fewer than all seven §2 checks appear across `checks` and `not_measured`. |
| `result_above_probe_level` | 3 | A check in `checks` is reported at a `probe_level` outside its allowed set in §2 (including `x402.payto-nonzero` at `chain_read`, or `x402.client-intent-nonce` at `unpaid_request` or `listing`). |

## 5. Reproduction

From the repository root:

```sh
node specs/extensions/measurement-profile/check-fixtures.mjs
node specs/extensions/measurement-profile/check-fixtures.mjs --fixtures draft-2/fixtures
node specs/extensions/measurement-profile/check-fixtures.mjs --fixtures draft-3/fixtures
node --test specs/extensions/measurement-profile/draft-2/observe-http.test.mjs
node --test specs/extensions/measurement-profile/draft-3/draft-3.test.mjs
python3 specs/extensions/measurement-profile/draft-3/check-python.py
node specs/extensions/measurement-profile/draft-3/cross-check.mjs
```

`draft-3/fixtures/` contains two valid records (`pass-complete-accounting.json` for an `unpaid_request` run and `pass-permissioned-grant.json` for a `permissioned` run with a pinned grant) and eight one-edit negative controls covering each new rule above. Both the zero-dependency Node checker and the independent Python checker (`cryptography` for Ed25519) evaluate all 28 signed fixtures across `draft-1`, `draft-2` and `draft-3`.
