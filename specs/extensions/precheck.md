# Extension: `precheck`

## Summary

The `precheck` extension defines a non-custodial, pre-payment counterparty, endpoint, and intent-binding verification contract for x402 v2. Before signing and settling an irreversible payment authorization, a buyer (or facilitator acting on the buyer's policy) obtains a cryptographically signed clearance receipt from an independent verification issuer and binds that receipt to the payment authorization.

This specification defines two binding modes:

- **Mode 1 (`receipt_first_eip3009_nonce`) — Normative & Conformance-Frozen:** For EIP-3009 (`transferWithAuthorization`) settlements, the verifier signs the clearance receipt first and the payer commits to `receiptDigest` as the EIP-3009 authorization `nonce`. The onchain `AuthorizationUsed(authorizer, nonce)` event then permanently binds the settlement to a receipt that existed prior to signing.
- **Mode 2 (Non-EIP-3009 / Smart-Account & Nonce-First Bindings) — Informative / Follow-Up:** Reserved for settlement rails without a payer-chosen 32-byte `nonce` (for example, ERC-7579 / smart-account hooks verifying an EVM ECDSA/EIP-712 clearance attestation prior to ordinary ERC-20 `transfer`). Mode 2 conformance vectors are follow-up work.

All 125 conformance vectors pinned by this specification cover **Mode 1** only.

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
- `payer`: Payer EVM address matching `authorization.from` (case-insensitive).
- `resource`: Exact requested resource URL (`requestedUrl`).
- `termsHash`: `"0x"` + 64 lowercase hex characters matching `SHA-256(JCS(accepted))`.
- `verdict`: MUST equal `"approve"` for settlement binding (`"warn"`, `"deny"`, or unknown values fail with `NOT_APPROVED`).
- `standing`: Evidence object `{ "outcome": "..." }`; `outcome` MUST equal `"pass"`.
- `intentBinding`: Evidence object `{ "outcome": "...", "policyVersion": "sha256:<64-lowercase-hex>" }`; `outcome` MUST equal `"pass"` and `policyVersion` MUST equal `"sha256:" + lowercase_hex(SHA-256(JCS(policyObject)))`.
- `payToProof`: Evidence object `{ "outcome": "..." }`; `outcome` MUST be one of `"verified"`, `"absent"`, `"unchecked"`, `"forwarded"`, or `"malformed"`. `"mismatch"` or any unknown outcome fails with `PAYTO_FAILED`. Outcomes are defined in the payout proof proposal (#4524), where a seller lists its payout addresses in a `_x402-payto` DNS TXT record and the quoted `payTo` is compared with it. Buyers MAY independently re-verify `payToProof` via public DNS lookup.
- `checkedAt`: UNIX timestamp in seconds, as a JSON number with no fractional part, when the check was executed.
- `expiry`: UNIX timestamp in seconds, as a JSON number with no fractional part, after which the receipt MUST NOT authorize settlement.
- `keyId`: Identifier (`kid`) of the issuer's Ed25519 public key in `{issuer}/.well-known/jwks.json`.
- `alg`: **REQUIRED.** MUST be explicitly present and equal `"Ed25519"`. Implementations MUST NOT apply an implicit default when `alg` is absent (`MISSING_ALGORITHM`); any other value fails closed (`WRONG_ALGORITHM`).
- `signature`: `"0x"` + 128 lowercase hex characters containing the Ed25519 signature over the **raw 32-byte** `receiptDigest` (NOT over the ASCII hex string).

"A JSON number with no fractional part" is judged on the parsed value, so `1798300000`, `1798300000.0` and `1.7983e9` are the same timestamp and all pass. The rule deliberately does not require the integer lexical form: RFC 8785 JCS writes `1000.0` as `1000`, so the receipt digest is identical either way, and a JavaScript verifier cannot tell `1000.0` from `1000` after `JSON.parse`. A lexical requirement would therefore be unenforceable in JavaScript and would reject receipts that every other implementation accepts. Strings (including strings of digits), booleans, arrays, objects and numbers with a fractional part are not accepted and fail with `MISSING_FIELD`; verifiers MUST NOT coerce or truncate them. A number whose absolute value is 2^53 or more, or a non-finite number, passes this check and fails later with `NOT_CANONICAL`.

A Mode 1 receipt MUST NOT contain `"no
