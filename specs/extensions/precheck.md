# Extension: `precheck`

## Summary

The `precheck` extension defines a non-custodial, pre-payment counterparty, endpoint, and intent-binding verification contract for x402 v2. Before signing and settling an irreversible payment authorization, a buyer (or facilitator acting on the buyer's policy) obtains a cryptographically signed clearance receipt from an independent verification issuer and binds that receipt to the payment authorization.

This specification defines two binding modes:

- **Mode 1 (`receipt_first_eip3009_nonce`) — Normative & Conformance-Frozen:** For EIP-3009 (`transferWithAuthorization`) settlements, the verifier signs the clearance receipt first and the payer commits to `receiptDigest` as the EIP-3009 authorization `nonce`. The onchain `AuthorizationUsed(authorizer, nonce)` event then permanently binds the settlement to a receipt that existed prior to signing.
- **Mode 2 (Non-EIP-3009 / Smart-Account & Nonce-First Bindings) — Informative / Follow-Up:** Reserved for settlement rails without a payer-chosen 32-byte `nonce` (for example, ERC-7579 / smart-account hooks verifying an EVM ECDSA/EIP-712 clearance attestation prior to ordinary ERC-20 `transfer`). Mode 2 conformance vectors are follow-up work.

All 142 conformance vectors pinned by this specification cover **Mode 1** only.

---

## `PaymentRequired`

A resource server MAY advertise optional `precheck` metadata in `PaymentRequired.extensions`:

```json
{
  "extensions": {
    "precheck": {
      "info": {
        "supportedModes": ["receipt_first_eip3009_nonce"],
        "required": false
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "supportedModes": {
            "type": "array",
            "items": { "type": "string" }
          },
          "required": { "type": "boolean" }
        },
        "required": ["required"]
      }
    }
  }
}
```

Buyers MAY use `precheck` unilaterally even when a resource server does not advertise it in `PaymentRequired`.

---

## `PaymentPayload`

When attaching a Mode 1 clearance receipt to a `PaymentPayload`, the client includes the signed receipt object under `extensions.precheck.info.receipt`:

```json
{
  "extensions": {
    "precheck": {
      "info": {
        "receipt": {
          "version": "1",
          "mode": "receipt_first_eip3009_nonce",
          "issuer": "https://verifier.example",
          "payer": "0x1111111111111111111111111111111111111111",
          "resource": "https://seller.example/api/paid",
          "termsHash": "0x...",
          "verdict": "approve",
          "standing": { "outcome": "pass" },
          "intentBinding": {
            "outcome": "pass",
            "policyVersion": "sha256:..."
          },
          "payToProof": { "outcome": "verified" },
          "checkedAt": 1766900000,
          "expiry": 1766900300,
          "keyId": "v8clr_070800ab3b1ac135",
          "alg": "Ed25519",
          "signature": "0x..."
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "receipt": {
            "type": "object",
            "required": [
              "version",
              "mode",
              "issuer",
              "payer",
              "resource",
              "termsHash",
              "verdict",
              "standing",
              "intentBinding",
              "payToProof",
              "checkedAt",
              "expiry",
              "keyId",
              "alg",
              "signature"
            ]
          }
        },
        "required": ["receipt"]
      }
    }
  }
}
```

When the resource server advertised `precheck` in `PaymentRequired`, the client keeps the advertised `info` fields (`supportedModes`, `required`) and adds `receipt` alongside them, following the x402 v2 extension echo rule. The example above shows a client using `precheck` unilaterally. A resource server decides whether a receipt is required from its own configuration and MUST NOT rely on the echoed `required` value.

The `schema` above lists only the required receipt fields. Field types and formats are defined by the normative text below, and a receipt that satisfies this `schema` alone has not been verified.

---

## Mode 1 Normative Specification (`receipt_first_eip3009_nonce`)

### 1. Canonicalization & Digest

All JSON digests in this specification use **RFC 8785 (JSON Canonicalization Scheme, JCS)** with strict JSON number handling (implementations MUST reject non-finite numbers and follow RFC 8785 number serialization).

The receipt digest is computed over every field of the receipt **except** `"signature"`:

```text
receiptDigest = "0x" + lowercase_hex(SHA-256(JCS(receipt_without_signature)))
```

Verifiers MUST recompute `receiptDigest` directly from the receipt fields and MUST NOT trust any self-declared digest field.

The accepted terms digest is computed over the accepted payment requirements object (`accepted`):

```text
termsHash = "0x" + lowercase_hex(SHA-256(JCS(accepted)))
```

### 2. Receipt Structure & Required Fields

A Mode 1 receipt MUST contain all of the following non-empty fields:

- `version`: MUST equal `"1"`.
- `mode`: MUST equal `"receipt_first_eip3009_nonce"`.
- `issuer`: MUST be an `https:` WHATWG URL origin (`scheme://host[:port]`, no path, query, or fragment).
- `payer`: Payer address, compared with `authorization.from` as text (case-insensitive).
- `resource`: Exact requested resource URL (`requestedUrl`).
- `termsHash`: `"0x"` + 64 lowercase hex characters matching `SHA-256(JCS(accepted))`.
- `verdict`: MUST equal `"approve"` for settlement binding (`"warn"`, `"deny"`, or unknown values fail with `NOT_APPROVED`).
- `standing`: Evidence object `{ "outcome": "..." }`; `outcome` MUST equal `"pass"`. It MAY also carry `checks`, an array of names. Each name stands for one check the issuer completed before it wrote `outcome`. An issuer MUST NOT name a check it could not complete. Names defined here:
  - `payto_spendable`: `accepted.payTo` is not an address that nobody can spend from, such as the zero address, a precompile or a burn address.
  - `payto_keeps_payment`: the code of `accepted.payTo` was read, and a payment simulated to it on the latest block did not leave again in the same transaction.
  - `payto_network_matches_payment`: the seller's `_x402-payto` record covers `accepted.network` for this address, under the rules in #4524.
  - `payto_record_matches_file`: for `accepted.network`, the address in that record is also in the seller's `/.well-known/x402`.

  Issuers MAY use other names. Verifiers do not judge `checks`. They do not validate its type either. They return it to the buyer together with the result, as they do with `issuer`, and the buyer decides whether a missing name stops the payment.
- `intentBinding`: Evidence object `{ "outcome": "...", "policyVersion": "sha256:<64-lowercase-hex>" }`; `outcome` MUST equal `"pass"` and `policyVersion` MUST equal `"sha256:" + lowercase_hex(SHA-256(JCS(policyObject)))`.
- `payToProof`: Evidence object `{ "outcome": "..." }`; `outcome` MUST be one of `"verified"`, `"absent"`, `"unchecked"`, `"forwarded"`, or `"malformed"`. `"mismatch"` or any unknown outcome fails with `PAYTO_FAILED`. Outcomes are defined in the payout proof proposal (#4524), where a seller lists its payout addresses in a `_x402-payto` DNS TXT record and the quoted `payTo` is compared with it. Buyers MAY independently re-verify `payToProof` via public DNS lookup.
- `checkedAt`: UNIX timestamp in seconds, as a JSON number with no fractional part, when the check was executed.
- `expiry`: UNIX timestamp in seconds, as a JSON number with no fractional part, after which the receipt MUST NOT authorize settlement.
- `keyId`: Identifier (`kid`) of the issuer's Ed25519 public key in `{issuer}/.well-known/jwks.json`.
- `alg`: **REQUIRED.** MUST be explicitly present and equal `"Ed25519"`. Implementations MUST NOT apply an implicit default when `alg` is absent (`MISSING_ALGORITHM`); any other value fails closed (`WRONG_ALGORITHM`).
- `signature`: `"0x"` + 128 lowercase hex characters containing the Ed25519 signature over the **raw 32-byte** `receiptDigest` (NOT over the ASCII hex string).

"A JSON number with no fractional part" is judged on the parsed value, so `1798300000`, `1798300000.0` and `1.7983e9` are the same timestamp and all pass. The rule deliberately does not require the integer lexical form: RFC 8785 JCS writes `1000.0` as `1000`, so the receipt digest is identical either way, and a JavaScript verifier cannot tell `1000.0` from `1000` after `JSON.parse`. A lexical requirement would therefore be unenforceable in JavaScript and would reject receipts that every other implementation accepts. Strings (including strings of digits), booleans, arrays, objects and numbers with a fractional part are not accepted and fail with `MISSING_FIELD`; verifiers MUST NOT coerce or truncate them. A number whose absolute value is 2^53 or more, or a non-finite number, passes this check and fails later with `NOT_CANONICAL`.

A Mode 1 receipt MUST NOT contain `"nonce"` or `"authorizationHash"`. Presence of either fails closed with `NONCE_IN_RECEIPT`.

Additional extension fields on the receipt object are permitted and MUST be included in `JCS(receipt_without_signature)` when computing `receiptDigest`.

### 3. Authorization Binding & Required Authorization Fields

The EIP-3009 `authorization` object MUST provide non-null, non-empty `from`, `to`, `value`, `validBefore`, and `nonce`. Verifiers MUST fail closed if any required authorization field (including `validBefore`) is absent, `null`, or empty (`""`); a missing `validBefore` MUST NOT skip expiry enforcement. Absent required `authorization` fields return the result code of the rule they belong to:

- `authorization.nonce` MUST be present and `lowercase(authorization.nonce)` MUST equal `receiptDigest` (`NONCE_NOT_RECEIPT_DIGEST`).
- `authorization.from` MUST be present and `lowercase(receipt.payer)` MUST equal `lowercase(authorization.from)` (`PAYER_MISMATCH`).
- `authorization.to` and `authorization.value` MUST be present, `lowercase(authorization.to)` MUST equal `lowercase(accepted.payTo)`, and `String(authorization.value)` MUST equal `String(accepted.amount)` (`PAYMENT_NOT_TERMS`). `accepted.payTo` and `accepted.amount` MUST also be present.
- `authorization.validBefore` MUST be present (non-`null`, non-empty), MUST be a string of ASCII digits or a non-negative JSON integer below 2^53, and MUST be less than or equal to `receipt.expiry` (`AUTHORIZATION_OUTLIVES_RECEIPT`).
- Settlement time `settledAt` MUST fall within `[receipt.checkedAt, receipt.expiry]` (`OUTSIDE_RECEIPT_WINDOW`).

**Verification context.** Besides the receipt, a verifier works from a context: `accepted`, `authorization`, `requestedUrl`, `jwks`, `policyObject`, `publicSuffixes`, and, after settlement, `settledAt`. `acceptedKeys` is optional, and a string `policyBody` may stand in for `policyObject` (§4). After settlement, the verifier supplies `settledAt` itself, read from the block that included the settlement transaction; it is a UNIX timestamp in seconds and a JSON number with no fractional part. These rules apply to the context:

- After settlement, if `settledAt` is absent, `null`, or not a JSON number with no fractional part (for example `"soon"`, `"1798300060"`, `1798300060.5`, `true` or `[1798300060]`), the result is `MISSING_FIELD`. If any of `accepted`, `authorization`, `requestedUrl`, `jwks`, `policyObject` or `publicSuffixes` is absent, the result is also `MISSING_FIELD`. The one exception is `policyObject`, which may be absent when `policyBody` is a string. Verifiers MUST NOT coerce `settledAt`.
- This context check runs before the result-code table, so a malformed context is reported as `MISSING_FIELD` whatever the receipt contains.
- When `policyBody` is a string, it holds the text of a `200` response for the policy. Before the context check, the verifier derives `policyObject` from it under the rules of §4, replacing any `policyObject` also present: the parsed value, `null` when the body parses to `null`, or a value that cannot be canonicalized when the body is not valid JSON. The result is then decided at the usual place in the table. A `policyBody` that is not a string is ignored.
- A context key that is present but `null` is not absent. `policyObject: null` means the policy could not be retrieved (`POLICY_UNAVAILABLE`), and a `null` or unusable `jwks` means the key is not published (`KEY_NOT_PUBLISHED`). The same holds for every other required context key: the verifier runs the result-code table in order, and the `null` value fails at the check that uses it. `accepted: null` is hashed as the JSON value `null` and fails with `TERMS_MISMATCH`, or with `PAYMENT_NOT_TERMS` if `termsHash` happens to equal that digest. `authorization: null` has none of the required authorization fields and fails with `NONCE_NOT_RECEIPT_DIGEST`. `requestedUrl: null` fails with `RESOURCE_MISMATCH`. `publicSuffixes: null`, or any other `publicSuffixes` value that is not an array, is treated as an empty rule list, so only the default rule `*` of §5 applies; this can refuse two owners on a shared suffix (`ISSUER_IS_SELLER`). `acceptedKeys: null` means no list is configured (§6).
- Before settlement there is no `settledAt`, and its absence is not `MISSING_FIELD`; the verifier uses its current time, as described below. An implementation MAY provide a separate pre-settlement entry point that takes no `settledAt` and applies the pre-settlement rule to the current time; otherwise the caller supplies that time as `settledAt` in the way described under "Time before and after settlement".
- A `settledAt` of positive or negative infinity after settlement, or a current time of positive or negative infinity before settlement, is a JSON number with no fractional part, so it passes the context check (`NaN` has no such property and is `MISSING_FIELD`; a `NaN` `checkedAt` or `expiry` in the receipt is not covered by this rule and fails with `NOT_CANONICAL`); after settlement it fails the window comparison with `OUTSIDE_RECEIPT_WINDOW`, because positive infinity is after `receipt.expiry` and negative infinity is before `receipt.checkedAt`, while before settlement only the upper bound applies, so a current time of positive infinity is after `receipt.expiry` and fails with `OUTSIDE_RECEIPT_WINDOW`, and a current time of negative infinity is not after `receipt.expiry` and does not fail that comparison.

In the comparisons of `nonce`, `from`, `to` and `value` above, each side MUST be a non-empty string or a JSON integer whose absolute value is below 2^53. Any other value, including an array, object, boolean or fractional number, matches nothing and fails with the result code of that comparison. A JSON number that is non-finite or whose absolute value is 2^53 or more therefore matches nothing, even when its decimal form equals the other side: `NONCE_NOT_RECEIPT_DIGEST` for `nonce`, `PAYER_MISMATCH` for `from`, and `PAYMENT_NOT_TERMS` for `to` or `value`. The same kind of number in `authorization.validBefore` fails with `AUTHORIZATION_OUTLIVES_RECEIPT`. A parser that reads JSON numbers as IEEE 754 doubles cannot keep such a value exact, so `9007199254740993` could otherwise equal `"9007199254740992"`. Amounts of 2^53 or more MUST be strings; strings are not subject to this limit. On the receipt and accepted-terms side such a number has already failed with `NOT_CANONICAL`. In `authorization` it is not `NOT_CANONICAL`, and it fails only at its own check's place in the table. Verifiers do not check that these values are well-formed addresses or amounts.

**Time before and after settlement.** Before settlement, whether the buyer is checking before it signs or another party (such as a resource server or facilitator) is checking a signed authorization, the verifier runs every check in the order of the result code table, using its current time in place of `settledAt`. At that stage the lower bound is not applied to the current time: the current time and `receipt.checkedAt` MUST each be no later than `receipt.expiry` (`OUTSIDE_RECEIPT_WINDOW`).

**Before signing.** Before signing, the buyer requires both `authorization.validBefore <= receipt.expiry` and `now + expected_settlement_latency < authorization.validBefore`, where `expected_settlement_latency` is at least one block time, or the chain's inclusion bound when that is longer. An EIP-3009 asset rejects settlement at or after `validBefore`, so an authorization that meets both conditions cannot settle after `receipt.expiry`. This is a client rule. It adds no result code and no tolerance to any result code.

A verifier that reuses the post-settlement check MAY do this by passing the later of its current time and `receipt.checkedAt` as `settledAt`. After settlement, `settledAt` is the timestamp of the block that settled the payment, and the full `[receipt.checkedAt, receipt.expiry]` rule applies. No clock allowance is applied to either bound. Any margin for clock differences belongs to the issuer: an issuer whose clock may differ from block time sets `checkedAt` early enough to cover it.

**Retries across receipts.** Binding `authorization.nonce` to `receiptDigest` prevents one receipt from paying twice. A new receipt yields a new `receiptDigest` and therefore a new nonce, so the following rules govern the client across receipts for the same purchase.

A purchase is one instance of the client's intent to obtain a resource. Any further attempt to fulfill that intent is the same purchase, even if the `PaymentRequired`, `accepted` terms, `payer`, `issuer`, facilitator, or transfer method differ. A separate, intentional purchase of the same resource is a different purchase.

Once the client has released a signed `PaymentPayload` for a purchase and has not received the resource (for example after a timeout, an error, `settlement_pending`, or a new `402` response):

- The client SHOULD retry with the same `PaymentPayload`.
- The client MUST NOT sign another payment authorization for the same purchase, whether under a new receipt or through another payment method, until the first authorization has expired unused onchain or has been cancelled onchain. It has expired unused only when a block with `timestamp >= authorization.validBefore` exists on the `accepted.network` of the first payment and `authorizationState(authorization.from, authorization.nonce)` on the `accepted.asset` contract of that payment returns `false` as of that same block or a later one. It has been cancelled only when the `accepted.asset` contract on the `accepted.network` of the first payment has emitted `AuthorizationCanceled` for `authorization.from` and `authorization.nonce`. The client's local clock, an error response, a cancellation the client sent but has not seen confirmed, or a failed or inconclusive onchain read does not establish either.
- If that `authorizationState` call returns `true` at any block, the client MUST NOT pay again for the same purchase unless the `accepted.asset` contract emitted `AuthorizationCanceled` for that `authorizer` and `nonce`. After that event the first authorization can no longer settle, and the client MAY sign a new one. Otherwise the client MUST treat the first payment as settled and SHOULD request the resource with the same `PaymentPayload`. Because a cancellation can lose the race to settlement, the emitted event decides, not the fact that the client sent a cancellation.
- The client SHOULD read this state, and any `AuthorizationCanceled` event it relies on, at a block with the confirmation depth its own policy requires, and SHOULD persist the released `PaymentPayload` before sending it, so that the same rules hold after a restart and across concurrent attempts.

The wait is bounded because the buyer signs only when `authorization.validBefore <= receipt.expiry`, and an asset that implements the optional EIP-3009 `cancelAuthorization` lets the client end it early. For an asset without it, only expiry applies. These rules bind the client across receipts. A verifier that sees one receipt and one authorization cannot detect a violation, so no result code is assigned to them.

### 4. Issuer Key Discovery & Unified Artifact Retention

Issuers publish signing public keys as an RFC 7517 JWK Set at `{issuer}/.well-known/jwks.json`, with `kty: "OKP"` and `crv: "Ed25519"`.

Issuers MUST serve each `policyObject` at `{issuer}/.well-known/precheck-policy/<64-lowercase-hex>.json`, where the hex is the digest in `intentBinding.policyVersion` without its `sha256:` prefix. The response body MUST be the `policyObject` itself as JSON, not wrapped in another object. Verifiers MUST validate `policyVersion` (`POLICY_NOT_PINNED`) before building this URL. To check a fetched object, the verifier parses the body and compares `SHA-256(JCS(policyObject))` with `policyVersion`; the bytes served need not be in canonical form. A `404`, any other non-success response, or a transport failure (DNS, connection, timeout) means the object is unavailable (`POLICY_UNAVAILABLE`). A `200` response whose body is not valid JSON, or whose parsed value (other than `null`) has `SHA-256(JCS(parsed))` different from the hex in the path, fails with `POLICY_MISMATCH`. A body that parses to the JSON value `null` means the object is unavailable (`POLICY_UNAVAILABLE`), as in both reference checkers. A parsed value that cannot be canonicalized fails with `POLICY_MISMATCH`. The comparison uses the JCS form of the parsed value, never the raw bytes, so a pretty-printed body whose JCS digest matches is accepted even though the hash of its raw bytes differs. Because the location is content-addressed, verifiers MAY reuse a previously verified copy for the same digest. A conformance case or caller that supplies the text of a `200` response as `policyBody` (§3) gets the same results.

**Unified retention requirement:** Any `policyObject` referenced by `intentBinding.policyVersion` and any public key (`kid`) that signed a receipt MUST remain retrievable for at least **30 days** after the receipt's `expiry` (or longer when an issuer's or deployment's audit and dispute-resolution policy specifies a longer retention window):

- Rotated signing keys MUST remain published (verify-only) in `{issuer}/.well-known/jwks.json` for the full retention window.
- A `kid` MUST NOT be reused for different key material.
- RFC 7638 SHA-256 JWK thumbprints (`base64url(SHA-256(JCS({ crv, kty, x })))`) provide content-addressed key identity without breaking standard RFC 7517 JWKS discovery.
- If the referenced `kid` is absent, ambiguous, or not an `OKP`/`Ed25519` key, verification fails closed with `KEY_NOT_PUBLISHED`.
- If the referenced `policyObject` is unavailable (404, another non-success response, a transport failure, or a body that parses to `null`), verification fails closed with `POLICY_UNAVAILABLE`; otherwise, if the body is not valid JSON, or `SHA-256(JCS(policyObject))` does not match `intentBinding.policyVersion`, verification fails closed with `POLICY_MISMATCH`.

### 5. Self-Issuance Prevention (`ISSUER_IS_SELLER`)

Verifiers MUST derive the registrable domain with the Public Suffix List algorithm, including its default rule `*` when no rule matches. With an empty rule list, which includes `publicSuffixes: null` (§3), only the default rule `*` applies. IP literals, and hosts that are themselves a public suffix, are compared as whole hosts.

If `issuer` and `resource` resolve to the same registrable domain under this rule, the verifier MUST reject the receipt with `ISSUER_IS_SELLER`. Verifiers MUST NOT use string prefix or substring matching.

Verifiers MUST always surface `issuer` (and the signing key's RFC 7638 thumbprint) to the buyer/caller so the buyer can enforce its own trusted-issuer policy.

### 6. Buyer Issuer Allowlist (`acceptedKeys`)

A buyer MAY configure a list of accepted issuer keys, given as RFC 7638 thumbprints. This check is applied last, to a receipt that passes every other check. If the signing key is not on the list, the verifier MUST return `ISSUER_NOT_ALLOWED`. If no list is configured (`acceptedKeys` absent or `null`), this check does not apply. A list that is configured and empty accepts no issuer. A configured `acceptedKeys` that is not an array fails closed with `ISSUER_NOT_ALLOWED`; a string is not a list, even one that contains the thumbprint.

*Security note:* `acceptedKeys` pins signing keys rather than domains, so a domain handover with a new key fails closed by default. Because a receipt alone cannot distinguish routine issuer key rotation from an ownership handover, any unpinned key remains `ISSUER_NOT_ALLOWED` until the buyer explicitly adds it out of band. Signed key-succession records are deferred to a future revision.

---

## Canonical Result Codes (Mode 1)

Checks run in the order of this table, and the first failure is the result.

| Result Code | Meaning |
|---|---|
| `BOUND` | Receipt and authorization satisfy all normative Mode 1 checks (and `acceptedKeys`, if configured). |
| `NONCE_IN_RECEIPT` | Receipt unlawfully contains `nonce` or `authorizationHash`. |
| `MISSING_FIELD` | One or more required receipt fields other than `alg` are missing or empty, `checkedAt` or `expiry` is not a JSON number with no fractional part, after settlement `settledAt` is absent or not a JSON number with no fractional part, or a required context key (`accepted`, `authorization`, `requestedUrl`, `jwks`, `policyObject`, `publicSuffixes`) is absent, except that a string `policyBody` may replace `policyObject`. The context check runs before this table (§3). A receipt that lacks only `alg` returns `MISSING_ALGORITHM`. |
| `WRONG_MODE` | `version` is not `"1"` or `mode` is not `"receipt_first_eip3009_nonce"`. |
| `NOT_CANONICAL` | Receipt or accepted-terms JSON contains a non-finite number, a number whose absolute value is 2^53 or more, or a string with an unpaired surrogate. |
| `NONCE_NOT_RECEIPT_DIGEST` | `authorization.nonce` is absent or does not match recomputed `receiptDigest`. |
| `ISSUER_NOT_ORIGIN` | `issuer` is not a valid `https:` URL origin. |
| `MISSING_ALGORITHM` | `alg` field is omitted. |
| `WRONG_ALGORITHM` | `alg` is not `"Ed25519"`. |
| `KEY_NOT_PUBLISHED` | `keyId` does not resolve uniquely to an `OKP`/`Ed25519` JWK in the issuer's JWKS. |
| `BAD_SIGNATURE` | Signature format is invalid or Ed25519 verification over the 32-byte `receiptDigest` failed. |
| `TERMS_MISMATCH` | `termsHash` does not exactly equal `0x + lowercase_hex(SHA-256(JCS(accepted)))`. |
| `RESOURCE_MISMATCH` | `resource` does not equal `requestedUrl`. |
| `ISSUER_IS_SELLER` | `issuer` and `resource` share the same PSL registrable domain. |
| `PAYER_MISMATCH` | `authorization.from` is absent or does not match `receipt.payer`. |
| `PAYMENT_NOT_TERMS` | `authorization.to`, `authorization.value`, `accepted.payTo` or `accepted.amount` is absent, or `authorization.to` / `authorization.value` does not match `accepted.payTo` / `accepted.amount`. A non-finite number, or a number whose absolute value is 2^53 or more, matches nothing. |
| `NOT_APPROVED` | `verdict` is not `"approve"`. |
| `EVIDENCE_FAILED` | `standing.outcome` or `intentBinding.outcome` is not `"pass"`. |
| `PAYTO_FAILED` | `payToProof.outcome` is `"mismatch"` or outside the allowed set. |
| `POLICY_NOT_PINNED` | `intentBinding.policyVersion` is not a valid `sha256:<64-lowercase-hex>` digest. |
| `POLICY_UNAVAILABLE` | Referenced `policyObject` is not retrievable: `404`, another non-success response, a transport failure, a body that parses to `null`, or `policyObject: null` in the context. |
| `POLICY_MISMATCH` | `SHA-256(JCS(policyObject))` does not match `intentBinding.policyVersion`, the fetched body is not valid JSON, or the parsed value cannot be canonicalized. |
| `AUTHORIZATION_OUTLIVES_RECEIPT` | `authorization.validBefore` is absent, `null`, empty (`""`), not a valid unsigned integer, a number of 2^53 or more, or exceeds `receipt.expiry`. |
| `OUTSIDE_RECEIPT_WINDOW` | `settledAt` is outside `[receipt.checkedAt, receipt.expiry]`, or, before settlement, the verifier's current time or `receipt.checkedAt` is after `receipt.expiry`. |
| `ISSUER_NOT_ALLOWED` | Configured `acceptedKeys` allowlist does not contain the signing key's RFC 7638 thumbprint (including an empty list), or a configured `acceptedKeys` is not an array. |

---

## Conformance Test Suite

The Mode 1 normative specification is backed by a **142-case**, zero-network, cross-language conformance suite (122 core vectors in `vectors.json` + 16 buyer-allowlist vectors in `buyer_list.json` + 4 policy-fetch vectors in `policy_fetch.json`), verified identically by independent Python (`check.py`) and Node.js (`check.mjs`) implementations:

- **Pinned commit:** [`b9becd1302668d1290c3d54a477c37770fbd71a8`](https://github.com/babyblueviper1/invinoveritas/tree/b9becd1302668d1290c3d54a477c37770fbd71a8/examples/payment-receipt/receipt-first)
- **SHA-256 digests:**
  - `vectors.json` (122 cases): `16bf776a103c609178c92b698939ba267599ac1fb99ff1bb85f29698c53ef7a7`
  - `buyer_list.json` (16 cases): `198a84c57a786e755837ee365e8b31e58e6b5ea294cd0dc1063e01ecedb40c79`
  - `policy_fetch.json` (4 cases): `48b65caf5572137b7f1fe7314616bc157775c69269659217cc9c2205c8d2bc45`
- **Scope:** All 142 vectors cover **Mode 1** (`receipt_first_eip3009_nonce`). Mode 2 conformance vectors are follow-up work.
- **Reference SDK:** [`TyFuGotchu/valid8tion-x402`](https://github.com/TyFuGotchu/valid8tion-x402) (MIT).

---

## Security Considerations

- **Non-custodial:** `precheck` never holds, escrows, or routes buyer funds. Verification issuers produce signed risk evidence and authorization decisions only.
- **Fail-closed verification:** Missing required fields (including `alg` and `authorization.validBefore`), unpublished keys, missing/mismatched policy objects, and configured empty `acceptedKeys` lists MUST fail closed.
- **Issuer trust boundary:** Registrable-domain isolation (`ISSUER_IS_SELLER`) blocks obvious same-owner self-issuance, while `acceptedKeys` (RFC 7638 thumbprints) gives buyers cryptographic control over which verification issuers they trust across domain lookalikes and handovers.
- **Fetching from an issuer:** `issuer` is chosen by whoever presents the receipt. Verifiers that fetch keys or policy objects SHOULD refuse private and internal addresses and SHOULD limit response size and time.
