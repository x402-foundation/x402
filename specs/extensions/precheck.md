# Extension: `precheck`

## Summary

The `precheck` extension defines a non-custodial, pre-payment counterparty, endpoint, and intent-binding verification contract for x402 v2. Before signing and settling an irreversible payment authorization, a buyer (or facilitator acting on the buyer's policy) obtains a cryptographically signed clearance receipt from an independent verification issuer and binds that receipt to the payment authorization.

This specification defines two binding modes:

- **Mode 1 (`receipt_first_eip3009_nonce`) — Normative & Conformance-Frozen:** For EIP-3009 (`transferWithAuthorization`) settlements, the verifier signs the clearance receipt first and the payer commits to `receiptDigest` as the EIP-3009 authorization `nonce`. The onchain `AuthorizationUsed(authorizer, nonce)` event then permanently binds the settlement to a receipt that existed prior to signing.
- **Mode 2 (Non-EIP-3009 / Smart-Account & Nonce-First Bindings) — Informative / Follow-Up:** Reserved for settlement rails without a payer-chosen 32-byte `nonce` (for example, ERC-7579 / smart-account hooks verifying an EVM ECDSA/EIP-712 clearance attestation prior to ordinary ERC-20 `transfer`). Mode 2 conformance vectors are follow-up work.

All 93 conformance vectors pinned by this specification cover **Mode 1** only.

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
- `payer`: Payer EVM address matching `authorization.from` (case-insensitive).
- `resource`: Exact requested resource URL (`requestedUrl`).
- `termsHash`: `"0x"` + 64 lowercase hex characters matching `SHA-256(JCS(accepted))`.
- `verdict`: MUST equal `"approve"` for settlement binding (`"warn"`, `"deny"`, or unknown values fail with `NOT_APPROVED`).
- `standing`: Evidence object `{ "outcome": "..." }`; `outcome` MUST equal `"pass"`.
- `intentBinding`: Evidence object `{ "outcome": "...", "policyVersion": "sha256:<64-lowercase-hex>" }`; `outcome` MUST equal `"pass"` and `policyVersion` MUST equal `"sha256:" + lowercase_hex(SHA-256(JCS(policyObject)))`.
- `payToProof`: Evidence object `{ "outcome": "..." }`; `outcome` MUST be one of `"verified"`, `"absent"`, `"unchecked"`, `"forwarded"`, or `"malformed"`. `"mismatch"` or any unknown outcome fails with `PAYTO_FAILED`. Outcomes are defined in the payout proof proposal (#4524), where a seller lists its payout addresses in a `_x402-payto` DNS TXT record and the quoted `payTo` is compared with it. Buyers MAY independently re-verify `payToProof` via public DNS lookup.
- `checkedAt`: UNIX timestamp (seconds) when the check was executed.
- `expiry`: UNIX timestamp (seconds) after which the receipt MUST NOT authorize settlement.
- `keyId`: Identifier (`kid`) of the issuer's Ed25519 public key in `{issuer}/.well-known/jwks.json`.
- `alg`: **REQUIRED.** MUST be explicitly present and equal `"Ed25519"`. Implementations MUST NOT apply an implicit default when `alg` is absent (`MISSING_ALGORITHM`); any other value fails closed (`WRONG_ALGORITHM`).
- `signature`: `"0x"` + 128 lowercase hex characters containing the Ed25519 signature over the **raw 32-byte** `receiptDigest` (NOT over the ASCII hex string).

A Mode 1 receipt MUST NOT contain `"nonce"` or `"authorizationHash"`. Presence of either fails closed with `NONCE_IN_RECEIPT`.

Additional extension fields on the receipt object are permitted and MUST be included in `JCS(receipt_without_signature)` when computing `receiptDigest`.

### 3. Authorization Binding & Required Authorization Fields

The EIP-3009 `authorization` object MUST provide non-null, non-empty `from`, `to`, `value`, `validBefore`, and `nonce`. Verifiers MUST fail closed if any required authorization field (including `validBefore`) is absent, `null`, or empty (`""`); a missing `validBefore` MUST NOT skip expiry enforcement. Absent required `authorization` fields return the result code of the rule they belong to:

- `authorization.nonce` MUST be present and `lowercase(authorization.nonce)` MUST equal `receiptDigest` (`NONCE_NOT_RECEIPT_DIGEST`).
- `authorization.from` MUST be present and `lowercase(receipt.payer)` MUST equal `lowercase(authorization.from)` (`PAYER_MISMATCH`).
- `authorization.to` and `authorization.value` MUST be present, `lowercase(authorization.to)` MUST equal `lowercase(accepted.payTo)`, and `String(authorization.value)` MUST equal `String(accepted.amount)` (`PAYMENT_NOT_TERMS`).
- `authorization.validBefore` MUST be present (non-`null`, non-empty) and less than or equal to `receipt.expiry` (`AUTHORIZATION_OUTLIVES_RECEIPT`).
- Settlement time `settledAt` MUST fall within `[receipt.checkedAt, receipt.expiry]` (`OUTSIDE_RECEIPT_WINDOW`).

**Retries across receipts.** Binding `authorization.nonce` to `receiptDigest` prevents one receipt from paying twice. A new receipt yields a new `receiptDigest` and therefore a new nonce, so the following rules govern the client across receipts for the same purchase.

A purchase is one instance of the client's intent to obtain a resource. Any further attempt to fulfill that intent is the same purchase, even if the `PaymentRequired`, `accepted` terms, `payer`, `issuer`, facilitator, or transfer method differ. A separate, intentional purchase of the same resource is a different purchase.

Once the client has released a signed `PaymentPayload` for a purchase and has not received the resource (for example after a timeout, an error, `settlement_pending`, or a new `402` response):

- The client SHOULD retry with the same `PaymentPayload`.
- The client MUST NOT sign another payment authorization for the same purchase, whether under a new receipt or through another payment method, until the first authorization has expired unused onchain or has been cancelled onchain. It has expired unused only when a block with `timestamp >= authorization.validBefore` exists on the `accepted.network` of the first payment and `authorizationState(authorization.from, authorization.nonce)` on the `accepted.asset` contract of that payment returns `false` as of that same block or a later one. It has been cancelled only when the `accepted.asset` contract on the `accepted.network` of the first payment has emitted `AuthorizationCanceled` for `authorization.from` and `authorization.nonce`. The client's local clock, an error response, a cancellation the client sent but has not seen confirmed, or a failed or inconclusive onchain read does not establish either.
- If that `authorizationState` call returns `true` at any block, the client MUST NOT pay again for the same purchase unless the `accepted.asset` contract emitted `AuthorizationCanceled` for that `authorizer` and `nonce`. After that event the first authorization can no longer settle, and the client MAY sign a new one. Otherwise the client MUST treat the first payment as settled and SHOULD request the resource with the same `PaymentPayload`. Because a cancellation can lose the race to settlement, the emitted event decides, not the fact that the client sent a cancellation.
- The client SHOULD read this state, and any `AuthorizationCanceled` event it relies on, at a block with the confirmation depth its own policy requires, and SHOULD persist the released `PaymentPayload` before sending it, so that the same rules hold after a restart and across concurrent attempts.

The wait is bounded because `authorization.validBefore` cannot exceed `receipt.expiry`, and an asset that implements the optional EIP-3009 `cancelAuthorization` lets the client end it early. For an asset without it, only expiry applies. These rules bind the client across receipts. A verifier that sees one receipt and one authorization cannot detect a violation, so no result code is assigned to them.

### 4. Issuer Key Discovery & Unified Artifact Retention

Issuers publish signing public keys as an RFC 7517 JWK Set at `{issuer}/.well-known/jwks.json`, with `kty: "OKP"` and `crv: "Ed25519"`.

**Unified retention requirement:** Any `policyObject` referenced by `intentBinding.policyVersion` and any public key (`kid`) that signed a receipt MUST remain retrievable for at least **30 days** after the receipt's `expiry` (or longer when an issuer's or deployment's audit and dispute-resolution policy specifies a longer retention window):

- Rotated signing keys MUST remain published (verify-only) in `{issuer}/.well-known/jwks.json` for the full retention window.
- A `kid` MUST NOT be reused for different key material.
- RFC 7638 SHA-256 JWK thumbprints (`base64url(SHA-256(JCS({ crv, kty, x })))`) provide content-addressed key identity without breaking standard RFC 7517 JWKS discovery.
- If the referenced `kid` is absent, ambiguous, or not an `OKP`/`Ed25519` key, verification fails closed with `KEY_NOT_PUBLISHED`.
- If the referenced `policyObject` is unavailable, verification fails closed with `POLICY_UNAVAILABLE`; if `SHA-256(JCS(policyObject))` does not match `intentBinding.policyVersion`, verification fails closed with `POLICY_MISMATCH`.

### 5. Self-Issuance Prevention (`ISSUER_IS_SELLER`)

Verifiers MUST derive the registrable domain with the Public Suffix List algorithm, including its default rule `*` when no rule matches. IP literals, and hosts that are themselves a public suffix, are compared as whole hosts.

If `issuer` and `resource` resolve to the same registrable domain under this rule, the verifier MUST reject the receipt with `ISSUER_IS_SELLER`. Verifiers MUST NOT use string prefix or substring matching.

Verifiers MUST always surface `issuer` (and the signing key's RFC 7638 thumbprint) to the buyer/caller so the buyer can enforce its own trusted-issuer policy.

### 6. Buyer Issuer Allowlist (`acceptedKeys`)

A buyer MAY configure a list of accepted issuer keys, given as RFC 7638 thumbprints. This check is applied last, to a receipt that passes every other check. If the signing key is not on the list, the verifier MUST return `ISSUER_NOT_ALLOWED`. If no list is configured, this check does not apply. A list that is configured and empty accepts no issuer.

*Security note:* `acceptedKeys` pins signing keys rather than domains, so a domain handover with a new key fails closed by default. Because a receipt alone cannot distinguish routine issuer key rotation from an ownership handover, any unpinned key remains `ISSUER_NOT_ALLOWED` until the buyer explicitly adds it out of band. Signed key-succession records are deferred to a future revision.

---

## Canonical Result Codes (Mode 1)

Checks run in the order of this table, and the first failure is the result.

| Result Code | Meaning |
|---|---|
| `BOUND` | Receipt and authorization satisfy all normative Mode 1 checks (and `acceptedKeys`, if configured). |
| `NONCE_IN_RECEIPT` | Receipt unlawfully contains `nonce` or `authorizationHash`. |
| `MISSING_FIELD` | One or more required receipt fields other than `alg` are missing or empty. A receipt that lacks only `alg` returns `MISSING_ALGORITHM`. |
| `WRONG_MODE` | `version` is not `"1"` or `mode` is not `"receipt_first_eip3009_nonce"`. |
| `NOT_CANONICAL` | Receipt or accepted-terms JSON contains a non-finite number, a number whose absolute value is 2^53 or more, or a string with an unpaired surrogate. |
| `NONCE_NOT_RECEIPT_DIGEST` | `authorization.nonce` is absent or does not match recomputed `receiptDigest`. |
| `ISSUER_NOT_ORIGIN` | `issuer` is not a valid `https:` URL origin. |
| `MISSING_ALGORITHM` | `alg` field is omitted. |
| `WRONG_ALGORITHM` | `alg` is not `"Ed25519"`. |
| `KEY_NOT_PUBLISHED` | `keyId` does not resolve uniquely to an `OKP`/`Ed25519` JWK in the issuer's JWKS. |
| `BAD_SIGNATURE` | Signature format is invalid or Ed25519 verification over the 32-byte `receiptDigest` failed. |
| `TERMS_MISMATCH` | `termsHash` does not match `0x + SHA-256(JCS(accepted))`. |
| `RESOURCE_MISMATCH` | `resource` does not equal `requestedUrl`. |
| `ISSUER_IS_SELLER` | `issuer` and `resource` share the same PSL registrable domain. |
| `PAYER_MISMATCH` | `authorization.from` is absent or does not match `receipt.payer`. |
| `PAYMENT_NOT_TERMS` | `authorization.to` or `authorization.value` is absent or does not match `accepted.payTo` / `accepted.amount`. |
| `NOT_APPROVED` | `verdict` is not `"approve"`. |
| `EVIDENCE_FAILED` | `standing.outcome` or `intentBinding.outcome` is not `"pass"`. |
| `PAYTO_FAILED` | `payToProof.outcome` is `"mismatch"` or outside the allowed set. |
| `POLICY_NOT_PINNED` | `intentBinding.policyVersion` is not a valid `sha256:<64-lowercase-hex>` digest. |
| `POLICY_UNAVAILABLE` | Referenced `policyObject` is not retrievable. |
| `POLICY_MISMATCH` | `SHA-256(JCS(policyObject))` does not match `intentBinding.policyVersion`. |
| `AUTHORIZATION_OUTLIVES_RECEIPT` | `authorization.validBefore` is absent, `null`, empty (`""`), or exceeds `receipt.expiry`. |
| `OUTSIDE_RECEIPT_WINDOW` | `settledAt` is outside `[receipt.checkedAt, receipt.expiry]`. |
| `ISSUER_NOT_ALLOWED` | Configured `acceptedKeys` allowlist does not contain the signing key's RFC 7638 thumbprint (including an empty list). |

---

## Conformance Test Suite

The Mode 1 normative specification is backed by a **93-case**, zero-network, cross-language conformance suite (81 core vectors in `vectors.json` + 12 buyer-allowlist vectors in `buyer_list.json`), verified identically by independent Python (`check.py`) and Node.js (`check.mjs`) implementations:

- **Pinned commit:** [`2935add86600de31d8b7d6bf069557557cdff085`](https://github.com/babyblueviper1/invinoveritas/tree/2935add86600de31d8b7d6bf069557557cdff085/examples/payment-receipt/receipt-first)
- **SHA-256 digests:**
  - `vectors.json` (81 cases): `aa951402cd3a0a462e3997e01aa180ad1e24c5ce031d8f8c4288733d1f3fd431`
  - `buyer_list.json` (12 cases): `fc33a78a82adab436aef992344607e2dbaf1a44a4c8d5422f99adc794ed97792`
- **Scope:** All 93 vectors cover **Mode 1** (`receipt_first_eip3009_nonce`). Mode 2 conformance vectors are follow-up work.
- **Reference SDK:** [`TyFuGotchu/valid8tion-x402`](https://github.com/TyFuGotchu/valid8tion-x402) (MIT).

---

## Security Considerations

- **Non-custodial:** `precheck` never holds, escrows, or routes buyer funds. Verification issuers produce signed risk evidence and authorization decisions only.
- **Fail-closed verification:** Missing required fields (including `alg` and `authorization.validBefore`), unpublished keys, missing/mismatched policy objects, and configured empty `acceptedKeys` lists MUST fail closed.
- **Issuer trust boundary:** Registrable-domain isolation (`ISSUER_IS_SELLER`) blocks obvious same-owner self-issuance, while `acceptedKeys` (RFC 7638 thumbprints) gives buyers cryptographic control over which verification issuers they trust across domain lookalikes and handovers.
