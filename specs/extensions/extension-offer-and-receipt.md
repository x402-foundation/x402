# Offer and Receipt Extension

**1. Overview**

The Offer and Receipt Extension adds **server-side signatures** to x402, enabling:

1. **Signed offers**: the resource server can cryptographically commit to the payment terms it presents in `accepts[]`.
2. **Signed receipts**: after successful payment and service delivery, the resource server can return a signed receipt confirming the transaction.

This extension supports downstream use cases including:

- dispute evidence and auditability,
- user-review attestations (e.g., "I paid and received service"),
- verifiable proof of commercial interactions for reputation systems.

The signed offer and receipt payloads are **x402 version-agnostic** and work identically for both x402 v1 and v2.

**2. Status, Evolution, and Forward Compatibility**

This extension is specified as an optional, composable addition to x402. The x402 ecosystem may introduce additional extensions over time.

Accordingly:

- **Wire shape and field placement are not considered stable** and may change to align with x402 canonical extension architecture once standardized.
- **Behavioral requirements are stable**: the payload structures, signature formats, and verification rules in this document are normative and MUST be implemented as written, independent of serialization details.
- Implementers SHOULD design with forward compatibility in mind and SHOULD treat unknown extension-specific fields as unsupported rather than attempting best-effort interpretation.

**3. Signed Artifact Structure**

This extension defines exactly two signed artifacts:

1. **Offer** — placed in the `extensions` field, corresponding to `accepts[]` entries
2. **Receipt** — returned only on success

Both artifacts use the same top-level structure, differing only in their payload fields.

**3.1 Common Object Shape**

Both `offer` and `receipt` objects MUST have the following structure:

| Field        | Type    | Required     | Description                                              |
| ------------ | ------- | ------------ | -------------------------------------------------------- |
| `format`     | string  | Yes          | `"eip712"` or `"jws"`                                    |
| `payload`    | object  | EIP-712 only | The canonical payload fields (omit for JWS)              |
| `signature`  | string  | Yes          | The signature (format-specific encoding)                 |
| `acceptIndex`| integer | No           | Index into `accepts[]` (offers only)                     |

See §4.1.1 for `acceptIndex` usage and verification requirements.

**3.1.1 Format-Specific Rules**

**When `format = "eip712"`:**
- `payload` is REQUIRED and contains the canonical payload fields
- `signature` is a hex-encoded ECDSA signature (`0x`-prefixed, 65 bytes: r+s+v)
- `network` MUST be `eip155:<chainId>` and `payTo` MUST be a valid EVM address

**When `format = "jws"`:**
- `payload` MUST be omitted (the JWS compact string already contains the payload)
- `signature` is a JWS Compact Serialization string (`header.payload.signature`)

The `payload` field is omitted for JWS to avoid duplication and ambiguity — the payload is already encoded inside the JWS compact string.

**3.2 EIP-712 Domain**

All EIP-712 signatures in this extension use the following domain structure:

```javascript
{
  name: "<artifact-specific name>",
  version: "1",
  chainId: 1
}
```

Where `name` is:
- `"x402 offer"` for signed offers
- `"x402 receipt"` for receipts

The `chainId` is hardcoded to `1` (Ethereum mainnet) for all EIP-712 signatures in this extension. This is intentional: EIP-712 is used here purely as an off-chain signing format, not for on-chain transaction submission. The payment network is already identified by the `network` field in the payload. Using a constant `chainId` ensures EIP-712 signing works uniformly regardless of the payment network (including non-EVM networks like Solana).

> **Versioning note:** EIP-712 artifacts have two distinct version fields:
> - **Domain `version`** (string `"1"`): Indicates the EIP-712 schema version. Changing the canonical `types` or `primaryType` requires bumping this version.
> - **Payload `version`** (integer `1`): Indicates the offer/receipt semantic version. This field is part of the signed payload and travels with the artifact for use outside x402.

**3.2.1 EIP-712 Schema Is Normative and Not Transmitted**

For `format = "eip712"`, the signing digest is computed using the EIP-712 domain, the message (the artifact payload), and the canonical `types` and `primaryType` defined in this specification.

- The canonical `types` and `primaryType` definitions MUST NOT be included in transmitted x402 messages (offers/receipts).
- Signers MUST use the canonical `types` and `primaryType` definitions from this specification when producing EIP-712 signatures.
- Verifiers MUST obtain and use the same canonical `types` and `primaryType` definitions from this specification when verifying EIP-712 signatures.
- Because EIP-712 hashes the schema into the signature, any change to the canonical `types` or `primaryType` constitutes a breaking change and MUST be accompanied by explicit versioning (e.g., bumping the EIP-712 domain `version` or publishing a new spec version).

> **Non-normative note:** Conceptually, EIP-712 maps to JWS as follows: `domain` ≈ signing context (like a header), `message` ≈ payload, `signature` ≈ signature. The EIP-712 schema (`types` and `primaryType`) is "implicit" only in the sense that it is not transmitted on the wire — it is not optional.

> **Interoperability note:** Some ecosystems represent EIP-712 signatures as `{ domain, message, signature }`. This extension transmits EIP-712 artifacts as `{ format, payload, signature }`, where `payload` corresponds to the EIP-712 `message`. Implementations may wrap or translate these fields for use in external proof or attestation formats.

**3.3 JWS Header Requirements**

For JWS format, the header MUST include `alg` and `kid`, and MAY include `jwk`:

| Field | Type   | Required | Description                                                                                   |
| ----- | ------ | -------- | --------------------------------------------------------------------------------------------- |
| `alg` | string | Yes      | Signing algorithm (e.g., `ES256K`, `EdDSA`, `ML-DSA-65`)                                      |
| `kid` | string | Yes      | Key identifier (DID URL) for key lookup                                                       |
| `jwk` | object | No       | Public key matching `kid`, per [RFC 7515 §4.1.3](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.3). Key material only; see §4.5.1 |

**3.3.1 ML-DSA-65**

`alg` MAY be `ML-DSA-65` as defined in [RFC 9964](https://www.rfc-editor.org/rfc/rfc9964.html): pure ML-DSA-65 ([FIPS 204](https://doi.org/10.6028/NIST.FIPS.204)) with an empty context string over the JWS Signing Input, with the 3309-byte signature base64url-encoded. Signers MAY use either FIPS 204 signing variant, hedged or deterministic; verification is the same for both.

- `kid` MUST resolve to a JWK with `kty` `"AKP"`, `alg` `"ML-DSA-65"` and `pub` set to the base64url-encoded 1952-byte public key. A `jwk` header parameter (§3.3), when present, MUST have the same form. Neither may contain `priv`, and verifiers MUST reject a key that does.
- The JWK thumbprint used to compare the two keys (§4.5) is computed over `alg`, `kty` and `pub`, as specified in RFC 9964 Section 6.
- Verifiers MUST reject the signature if the key's `alg` differs from the JWS header `alg`.

See Appendix A for a test vector.


**4. Signed Offer**

A signed offer is a cryptographic commitment by the resource server to the payment terms presented in an `accepts[]` entry.

**4.1 Placement**

Signed offers are placed in the `extensions` field of the payment requirements response, following the v2 extension structure:

```
extensions["offer-receipt"].info.offers[]
```

Each offer in the `info.offers` array corresponds to an entry in `accepts[]`. Servers SHOULD maintain the same ordering between `offers[]` and `accepts[]` as a convenience, but clients MUST match offers to `accepts[]` entries by comparing payload fields (`network`, `asset`, `payTo`, `amount`, etc.) rather than relying on array index ordering. For JWS format, clients extract the payload by base64url-decoding the JWS payload component.

See §6.1 for complete examples.

**4.1.1 acceptIndex Handling**

Servers SHOULD include `acceptIndex` as an unsigned convenience field to help clients match offers to `accepts[]` entries. It is NOT part of the signed payload and MUST NOT be relied upon for integrity or binding.

**Within the x402 session (clients):**

When `acceptIndex` is present, clients SHOULD:
- Check that `acceptIndex` is in-range for the `accepts[]` array
- Validate that `accepts[acceptIndex]` terms match the signed payload fields (`network`, `asset`, `payTo`, `amount`, etc.)

Clients MUST NOT treat `acceptIndex` as authoritative — field matching against the signed payload is the source of truth.

**Outside the x402 session (external verifiers):**

When an offer is stored or transmitted outside the x402 negotiation context (e.g., in attestations or reputation systems), `acceptIndex` MAY be omitted without affecting signature verification. External verifiers SHOULD ignore `acceptIndex` since the corresponding `accepts[]` list is not available.

**4.2 Offer Payload Fields**

Each element of the offers[] array contains the following fields:

| Field         | Type   | Required | Description                                                        |
| ------------- | ------ | -------- | ------------------------------------------------------------------ |
| `version`     | number | Yes      | Offer payload schema version (currently `1`)                       |
| `resourceUrl` | string | Yes      | The paid resource URL                                              |
| `scheme`      | string | Yes      | Payment scheme identifier (e.g., "exact")                          |
| `network`     | string | Yes      | Blockchain network identifier (CAIP-2 format, e.g., "eip155:8453") |
| `asset`       | string | Yes      | Token contract address or "native"                                 |
| `payTo`       | string | Yes      | Recipient wallet address                                           |
| `amount`      | string | Yes      | Required payment amount                                            |
| `validUntil`  | number | Optional | Unix timestamp (seconds) when the offer expires                    |

**Note**: For x402 v1, servers copy `maxAmountRequired` to `amount` when constructing the offer payload. Servers MUST convert v1 network identifiers (e.g., "base-sepolia") to CAIP-2 format (e.g., "eip155:84532") in the offer payload.

**4.3 EIP-712 Types for Offer (Normative Schema)**

The following `types` and `primaryType` are the canonical EIP-712 schema for offers. Per §3.2.1, these definitions are used for signing and verification but MUST NOT be transmitted on the wire.

```javascript
{
  "primaryType": "Offer",
  "types": {
    "EIP712Domain": [
      { "name": "name", "type": "string" },
      { "name": "version", "type": "string" },
      { "name": "chainId", "type": "uint256" }
    ],
    "Offer": [
      { "name": "version", "type": "uint256" },
      { "name": "resourceUrl", "type": "string" },
      { "name": "scheme", "type": "string" },
      { "name": "network", "type": "string" },
      { "name": "asset", "type": "string" },
      { "name": "payTo", "type": "string" },
      { "name": "amount", "type": "string" },
      { "name": "validUntil", "type": "uint256" }
    ]
  }
}
```

For the optional `validUntil` field, implementations MUST set unused fields to `0`. This rule applies only to EIP-712 signing, where fixed schemas require all fields to be present. Verifiers MUST treat zero-value optional fields as equivalent to absence.

**4.4 Offer Examples**

**EIP-712 format:**

```json
{
  "format": "eip712",
  "acceptIndex": 0,
  "payload": {
    "version": 1,
    "resourceUrl": "https://api.example.com/premium-data",
    "scheme": "exact",
    "network": "eip155:8453",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "amount": "10000",
    "validUntil": 1703123516
  },
  "signature": "0x1234567890abcdef..."
}
```

**JWS format:**

```json
{
  "format": "jws",
  "acceptIndex": 0,
  "signature": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJ2ZXJzaW9uIjoxLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzIiwiYXNzZXQiOiIweDgzMzU4OWZDRDZlRGI2RTA4ZjRjN0MzMkQ0ZjcxYjU0YmRBMDI5MTMiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsImFtb3VudCI6IjEwMDAwIiwidmFsaWRVbnRpbCI6MTcwMzEyMzUxNn0.sig"
}
```

**4.5 Offer Verification**

**For EIP-712:**
1. Extract `offer.payload` and `offer.signature`
2. Check `payload.version` to select the appropriate EIP-712 types (currently only version `1` is defined; see §4.3)
3. Construct the EIP-712 typed data hash using the domain (`name: "x402 offer"`, `version: "1"`, `chainId: 1`) and the types for the payload version. The `offer.payload` object MUST be used exactly as transmitted; verifiers MUST NOT reconstruct or infer payload fields from surrounding x402 context.
4. Verify the signature and recover the signer address
5. Confirm the signer is authorized to sign for the service identified by `payload.resourceUrl` (see §4.5.1)

**For JWS:**
1. Parse the JWS compact string from `offer.signature`
2. Extract `kid` from the JWS header; extract the payload by base64url-decoding the JWS payload component
3. Check the payload's `version` to determine how to interpret the remaining fields (currently only version `1` is defined)
4. Obtain the public key: if `jwk` is present in the header, the verifier MAY use it instead of resolving `kid`; otherwise resolve `kid`. If `jwk` is present and `kid` resolution succeeds, the two keys MUST match, and the verifier MUST reject the artifact if they differ. Two keys match when, after the resolved key is expressed as a JWK, both have the same JWK thumbprint per [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)
5. Verify the JWS signature over the complete payload
6. Confirm the key is authorized to sign for the service identified by the payload's `resourceUrl` (see §4.5.1)

**4.5.1 Signer Authorization**

Verifiers MUST distinguish between signature validity and signer authorization. A valid signature proves that a specific key signed the artifact. It does not prove that the key was authorized to sign on behalf of the service identified by `resourceUrl`.

Without authorization verification, an attacker can generate a valid key pair, sign an offer or receipt for any `resourceUrl`, and present it as legitimate — the signature will verify, but the key has no relationship to the service.

Verifiers MUST confirm that the signing key is authorized to act on behalf of the service identified by `resourceUrl`. This specification does not mandate a specific authorization mechanism. Common approaches include:

- **`payTo` address signing**: The simplest approach — the service signs with the private key corresponding to the `payTo` address. Verifiers accept the signature if the recovered signer matches `payTo`. Note: coupling payment receipt and signing into a single key increases risk if the key is compromised. Production deployments SHOULD use a dedicated signing key separate from the `payTo` address.
- **DID document (`did:web`)**: The service publishes the signing key in a [DID document](https://www.w3.org/TR/did-core/) at `/.well-known/did.json` associated with the `resourceUrl` domain. Verifiers resolve the DID URL in `kid` and confirm the key is listed in `verificationMethod`. See the [W3C DID Core specification](https://www.w3.org/TR/did-core/) and the [did:web method specification](https://w3c-ccg.github.io/did-method-web/).
- **DNS TXT records**: The service publishes a TXT record at `_controllers.<domain>` binding the signing key to the service domain. The TXT value begins with a version prefix followed by one or more controller identifiers in DID format, separated by semicolons: `v=1;controller=did:pkh:eip155:1:<address>;controller=did:jwk:<base64url-encoded-public-jwk>`. Multiple `controller` values indicate co-controllers. The domain holder SHOULD enable DNSSEC, and verifiers SHOULD validate DNSSEC when available.
- **External key registry**: An external system (e.g., on-chain attestations, transparency logs, or other key binding mechanisms) maps the signing key or `kid` to the service identity. See the [x402 Offer & Receipt documentation](https://x402.org/extensions/offer-receipt#signer-authorization-approaches) for a comparison of approaches.

A `jwk` in the header supplies key material and nothing else: it is carried by the artifact it verifies, so it demonstrates possession of the signing key and never that the key was authorized to sign for `resourceUrl`. Authorization is established only by a source outside the artifact, as above. When the verification key was taken from `jwk` and `kid` was not resolved, the lookup MUST be made for the key itself (for example by its [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638) thumbprint), never for the `kid` value alone.

Mutable authorization sources (DID documents, DNS records) reflect current state only. Applications that verify offers or receipts after key rotation SHOULD preserve or reference temporally immutable authorization evidence (e.g., on-chain attestations, transparency logs) to confirm the key was authorized at issuance time.

**4.6 Offer Expiration**

If `validUntil` is present and non-zero, the resource server MAY reject payment attempts where:

```
now > validUntil
```

This allows servers to limit how long they commit to specific pricing or terms. Clients SHOULD check expiration before paying to avoid rejected payments, but the enforcement decision rests with the resource server.


**5. Receipt**

A receipt is a signed statement returned by the resource server **only on success**, confirming that payment was received and service was delivered.

**5.1 Placement**

On success, the `SettlementResponse` MAY include a receipt in the `extensions` field, following the v2 extension structure:

```
extensions["offer-receipt"].info.receipt
```

This placement is the same for both x402 v1 and v2.

See §6.2 and §6.3 for complete examples.

**5.2 Receipt Payload Fields**

The canonical receipt payload contains the following fields:

| Field         | Type   | Required | Description                                                        |
| ------------- | ------ | -------- | ------------------------------------------------------------------ |
| `version`     | number | Yes      | Receipt payload schema version (currently `1`)                     |
| `network`     | string | Yes      | Blockchain network identifier (CAIP-2 format, e.g., "eip155:8453") |
| `resourceUrl` | string | Yes      | The paid resource URL                                              |
| `payer`       | string | Yes      | Payer identifier (commonly a wallet address)                       |
| `issuedAt`    | number | Yes      | Unix timestamp (seconds) when receipt was issued                   |
| `transaction` | string | Optional | Blockchain transaction hash                                        |

The receipt is **privacy-minimal** by default and intentionally omits transaction references to reduce correlation risk. Servers MAY include the optional `transaction` field when stronger verifiability is preferred over privacy. If `transaction` is included, verifiers can look up the payment amount on-chain.

**Note**: Servers MUST convert v1 network identifiers (e.g., "base-sepolia") to CAIP-2 format (e.g., "eip155:84532") in the receipt payload.

**5.3 EIP-712 Types for Receipt (Normative Schema)**

The following `types` and `primaryType` are the canonical EIP-712 schema for receipts. Per §3.2.1, these definitions are used for signing and verification but MUST NOT be transmitted on the wire.

```javascript
{
  "primaryType": "Receipt",
  "types": {
    "EIP712Domain": [
      { "name": "name", "type": "string" },
      { "name": "version", "type": "string" },
      { "name": "chainId", "type": "uint256" }
    ],
    "Receipt": [
      { "name": "version", "type": "uint256" },
      { "name": "network", "type": "string" },
      { "name": "resourceUrl", "type": "string" },
      { "name": "payer", "type": "string" },
      { "name": "issuedAt", "type": "uint256" },
      { "name": "transaction", "type": "string" }
    ]
  }
}
```

For the optional `transaction` field, implementations MUST set unused fields to empty string `""`. This rule applies only to EIP-712 signing, where fixed schemas require all fields to be present. Verifiers MUST treat empty-string optional fields as equivalent to absence.

**5.4 Receipt Examples**

**EIP-712 format (privacy-minimal):**

```json
{
  "format": "eip712",
  "payload": {
    "version": 1,
    "network": "eip155:8453",
    "resourceUrl": "https://api.example.com/premium-data",
    "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
    "issuedAt": 1703123456,
    "transaction": ""
  },
  "signature": "0x1234567890abcdef..."
}
```

**EIP-712 format (with transaction for verifiability):**

```json
{
  "format": "eip712",
  "payload": {
    "version": 1,
    "network": "eip155:8453",
    "resourceUrl": "https://api.example.com/premium-data",
    "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
    "issuedAt": 1703123456,
    "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
  },
  "signature": "0x1234567890abcdef..."
}
```

**JWS format:**

```json
{
  "format": "jws",
  "signature": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJ2ZXJzaW9uIjoxLCJuZXR3b3JrIjoiZWlwMTU1Ojg0NTMiLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInBheWVyIjoiMHg4NTdiMDY1MTlFOTFlM0E1NDUzOGI5MWJEYmIwRTIyMzczZTM2YjY2IiwiaXNzdWVkQXQiOjE3MDMxMjM0NTZ9.sig"
}
```

**5.5 Receipt Verification**

**For EIP-712:**
1. Extract `receipt.payload` and `receipt.signature`
2. Check `payload.version` to select the appropriate EIP-712 types (currently only version `1` is defined; see §5.3)
3. Construct the EIP-712 typed data hash using the domain (`name: "x402 receipt"`, `version: "1"`, `chainId: 1`) and the types for the payload version. The `receipt.payload` object MUST be used exactly as transmitted; verifiers MUST NOT reconstruct or infer payload fields from surrounding x402 context.
4. Verify the signature and recover the signer address
5. Confirm the signer is authorized to sign for the service identified by `payload.resourceUrl` (see §4.5.1)
6. Confirm `issuedAt` is within acceptable verifier policy
7. If `transaction` is present and non-empty, verifiers MAY check the blockchain to confirm the transaction exists and matches expected parameters

**For JWS:**
1. Parse the JWS compact string from `receipt.signature`
2. Extract `kid` from the JWS header; extract the payload by base64url-decoding the JWS payload component
3. Check the payload's `version` to determine how to interpret the remaining fields (currently only version `1` is defined)
4. Obtain the public key: if `jwk` is present in the header, the verifier MAY use it instead of resolving `kid`; otherwise resolve `kid`. If `jwk` is present and `kid` resolution succeeds, the two keys MUST match, and the verifier MUST reject the artifact if they differ. Two keys match when, after the resolved key is expressed as a JWK, both have the same JWK thumbprint per [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638)
5. Verify the JWS signature over the complete payload
6. Confirm the key is authorized to sign for the service identified by the payload's `resourceUrl` (see §4.5.1)
7. Confirm `issuedAt` (from the payload) is within acceptable verifier policy
8. If `transaction` is present, verifiers MAY check the blockchain to confirm the transaction exists

When verifying a receipt outside the immediate x402 payment session (e.g., for reputation, auditing, or dispute resolution), verifiers SHOULD evaluate signer authorization as of the receipt's `issuedAt` time, not merely at the time of verification. Revocation or removal of a signing key from a mutable authorization source SHOULD be treated as prospective — it prevents future reliance on that key but does not by itself prove the key was unauthorized at `issuedAt`.


**6. Protocol Integration Examples**

This section provides complete examples showing how signed offers and receipts integrate with x402 protocol messages. A server would typically use one signature format consistently (EIP-712 or JWS), so examples are shown separately.

Note: x402 v1 uses human-readable network identifiers (e.g., "base") in the protocol messages, but the offer and receipt payloads MUST use CAIP-2 format (e.g., "eip155:8453") for portability and EIP-712 domain construction.

**6.1 Payment Requirements with Signed Offers (EIP-712, x402 v2)**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 60
    }
  ],
  "extensions": {
    "offer-receipt": {
      "info": {
        "offers": [
          {
            "format": "eip712",
            "acceptIndex": 0,
            "payload": {
              "version": 1,
              "resourceUrl": "https://api.example.com/premium-data",
              "scheme": "exact",
              "network": "eip155:8453",
              "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
              "amount": "10000",
              "validUntil": 1703123516
            },
            "signature": "0x1234567890abcdef..."
          }
        ]
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "offers": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "format": { "type": "string", "const": "eip712" },
                "acceptIndex": { "type": "integer" },
                "payload": {
                  "type": "object",
                  "properties": {
                    "version": { "type": "integer" },
                    "resourceUrl": { "type": "string" },
                    "scheme": { "type": "string" },
                    "network": { "type": "string" },
                    "asset": { "type": "string" },
                    "payTo": { "type": "string" },
                    "amount": { "type": "string" },
                    "validUntil": { "type": "integer" }
                  },
                  "required": ["version", "resourceUrl", "scheme", "network", "asset", "payTo", "amount"]
                },
                "signature": { "type": "string" }
              },
              "required": ["format", "payload", "signature"]
            }
          }
        },
        "required": ["offers"]
      }
    }
  }
}
```

**6.2 Payment Requirements with Signed Offers (EIP-712, x402 v1)**

```json
{
  "x402Version": 1,
  "accepts": [
    {
      "scheme": "exact",
      "network": "base",
      "maxAmountRequired": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "resource": "https://api.example.com/premium-data",
      "description": "Access to premium market data",
      "mimeType": "application/json",
      "maxTimeoutSeconds": 60
    }
  ],
  "extensions": {
    "offer-receipt": {
      "info": {
        "offers": [
          {
            "format": "eip712",
            "acceptIndex": 0,
            "payload": {
              "version": 1,
              "resourceUrl": "https://api.example.com/premium-data",
              "scheme": "exact",
              "network": "eip155:8453",
              "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
              "amount": "10000",
              "validUntil": 1703123516
            },
            "signature": "0x1234567890abcdef..."
          }
        ]
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "offers": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "format": { "type": "string", "const": "eip712" },
                "acceptIndex": { "type": "integer" },
                "payload": {
                  "type": "object",
                  "properties": {
                    "version": { "type": "integer" },
                    "resourceUrl": { "type": "string" },
                    "scheme": { "type": "string" },
                    "network": { "type": "string" },
                    "asset": { "type": "string" },
                    "payTo": { "type": "string" },
                    "amount": { "type": "string" },
                    "validUntil": { "type": "integer" }
                  },
                  "required": ["version", "resourceUrl", "scheme", "network", "asset", "payTo", "amount"]
                },
                "signature": { "type": "string" }
              },
              "required": ["format", "payload", "signature"]
            }
          }
        },
        "required": ["offers"]
      }
    }
  }
}
```

**6.3 Payment Requirements with Signed Offers (JWS, x402 v2)**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 60
    }
  ],
  "extensions": {
    "offer-receipt": {
      "info": {
        "offers": [
          {
            "format": "jws",
            "acceptIndex": 0,
            "signature": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJ2ZXJzaW9uIjoxLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzIiwiYXNzZXQiOiIweDgzMzU4OWZDRDZlRGI2RTA4ZjRjN0MzMkQ0ZjcxYjU0YmRBMDI5MTMiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsImFtb3VudCI6IjEwMDAwIiwidmFsaWRVbnRpbCI6MTcwMzEyMzUxNn0.sig"
          }
        ]
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "offers": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "format": { "type": "string", "const": "jws" },
                "acceptIndex": { "type": "integer" },
                "signature": { "type": "string", "description": "JWS compact serialization containing the offer payload" }
              },
              "required": ["format", "signature"]
            }
          }
        },
        "required": ["offers"]
      }
    }
  }
}
```

**6.4 Payment Requirements with Signed Offers (JWS, x402 v1)**

```json
{
  "x402Version": 1,
  "accepts": [
    {
      "scheme": "exact",
      "network": "base",
      "maxAmountRequired": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "resource": "https://api.example.com/premium-data",
      "description": "Access to premium market data",
      "mimeType": "application/json",
      "maxTimeoutSeconds": 60
    }
  ],
  "extensions": {
    "offer-receipt": {
      "info": {
        "offers": [
          {
            "format": "jws",
            "acceptIndex": 0,
            "signature": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJ2ZXJzaW9uIjoxLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInNjaGVtZSI6ImV4YWN0IiwibmV0d29yayI6ImVpcDE1NTo4NDUzIiwiYXNzZXQiOiIweDgzMzU4OWZDRDZlRGI2RTA4ZjRjN0MzMkQ0ZjcxYjU0YmRBMDI5MTMiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsImFtb3VudCI6IjEwMDAwIiwidmFsaWRVbnRpbCI6MTcwMzEyMzUxNn0.sig"
          }
        ]
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "offers": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "format": { "type": "string", "const": "jws" },
                "acceptIndex": { "type": "integer" },
                "signature": { "type": "string", "description": "JWS compact serialization containing the offer payload" }
              },
              "required": ["format", "signature"]
            }
          }
        },
        "required": ["offers"]
      }
    }
  }
}
```

**6.5 Success Response with Receipt (EIP-712, x402 v2)**

```json
{
  "success": true,
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "eip155:8453",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "extensions": {
    "offer-receipt": {
      "info": {
        "receipt": {
          "format": "eip712",
          "payload": {
            "version": 1,
            "network": "eip155:8453",
            "resourceUrl": "https://api.example.com/premium-data",
            "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
            "issuedAt": 1703123456,
            "transaction": ""
          },
          "signature": "0x1234567890abcdef..."
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "receipt": {
            "type": "object",
            "properties": {
              "format": { "type": "string", "const": "eip712" },
              "payload": {
                "type": "object",
                "properties": {
                  "version": { "type": "integer" },
                  "network": { "type": "string" },
                  "resourceUrl": { "type": "string" },
                  "payer": { "type": "string" },
                  "issuedAt": { "type": "integer" },
                  "transaction": { "type": "string" }
                },
                "required": ["version", "network", "resourceUrl", "payer", "issuedAt"]
              },
              "signature": { "type": "string" }
            },
            "required": ["format", "payload", "signature"]
          }
        },
        "required": ["receipt"]
      }
    }
  }
}
```

**6.6 Success Response with Receipt (EIP-712, x402 v1)**

```json
{
  "success": true,
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "base",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "extensions": {
    "offer-receipt": {
      "info": {
        "receipt": {
          "format": "eip712",
          "payload": {
            "version": 1,
            "network": "eip155:8453",
            "resourceUrl": "https://api.example.com/premium-data",
            "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
            "issuedAt": 1703123456,
            "transaction": ""
          },
          "signature": "0x1234567890abcdef..."
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "receipt": {
            "type": "object",
            "properties": {
              "format": { "type": "string", "const": "eip712" },
              "payload": {
                "type": "object",
                "properties": {
                  "version": { "type": "integer" },
                  "network": { "type": "string" },
                  "resourceUrl": { "type": "string" },
                  "payer": { "type": "string" },
                  "issuedAt": { "type": "integer" },
                  "transaction": { "type": "string" }
                },
                "required": ["version", "network", "resourceUrl", "payer", "issuedAt"]
              },
              "signature": { "type": "string" }
            },
            "required": ["format", "payload", "signature"]
          }
        },
        "required": ["receipt"]
      }
    }
  }
}
```

**6.7 Success Response with Receipt (JWS, x402 v2)**

```json
{
  "success": true,
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "eip155:8453",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "extensions": {
    "offer-receipt": {
      "info": {
        "receipt": {
          "format": "jws",
          "signature": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJ2ZXJzaW9uIjoxLCJuZXR3b3JrIjoiZWlwMTU1Ojg0NTMiLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInBheWVyIjoiMHg4NTdiMDY1MTlFOTFlM0E1NDUzOGI5MWJEYmIwRTIyMzczZTM2YjY2IiwiaXNzdWVkQXQiOjE3MDMxMjM0NTYsInRyYW5zYWN0aW9uIjoiIn0.sig"
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "receipt": {
            "type": "object",
            "properties": {
              "format": { "type": "string", "const": "jws" },
              "signature": { "type": "string", "description": "JWS compact serialization containing the receipt payload" }
            },
            "required": ["format", "signature"]
          }
        },
        "required": ["receipt"]
      }
    }
  }
}
```

**6.8 Success Response with Receipt (JWS, x402 v1)**

```json
{
  "success": true,
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "base",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "extensions": {
    "offer-receipt": {
      "info": {
        "receipt": {
          "format": "jws",
          "signature": "eyJhbGciOiJFUzI1NksiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJ2ZXJzaW9uIjoxLCJuZXR3b3JrIjoiZWlwMTU1Ojg0NTMiLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInBheWVyIjoiMHg4NTdiMDY1MTlFOTFlM0E1NDUzOGI5MWJEYmIwRTIyMzczZTM2YjY2IiwiaXNzdWVkQXQiOjE3MDMxMjM0NTYsInRyYW5zYWN0aW9uIjoiIn0.sig"
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "receipt": {
            "type": "object",
            "properties": {
              "format": { "type": "string", "const": "jws" },
              "signature": { "type": "string", "description": "JWS compact serialization containing the receipt payload" }
            },
            "required": ["format", "signature"]
          }
        },
        "required": ["receipt"]
      }
    }
  }
}
```

**7. Key Discovery and Trust**

This extension does not mandate a specific trust system for mapping the server's signing key to an identity. See §4.5.1 for signer authorization options.

For EIP-712 signatures, the signer address is recovered from the signature. The simplest deployment uses the `payTo` address as the signing key.

For JWS signatures, the `kid` header field provides the key identifier for lookup.

**8. Use Cases (Non-Normative)**

This extension defines signed offers and signed receipts that can be carried alongside x402 flows. These artifacts are designed to be portable and independently verifiable, enabling optional trust and audit layers without changing payment execution or settlement semantics.

- **Attestation-backed discovery and trust for paid endpoints**: Signed offers and receipts can be embedded as evidence in attestations (e.g., user reviews). Those attestations can support discovery, filtering, and reputation scoring for paid API/service endpoints — an area that typically lacks the trust provided by user reviews in app stores and ecommerce sites.

- **Auditability and dispute/feedback evidence**: Signed artifacts provide verifiable evidence of what terms were presented and, when applicable, that service was delivered. This supports auditing, customer support, and dispute workflows, including scenarios involving automated purchasers (agents) and enterprise procurement.

- **Agent-to-agent commerce**: Autonomous agents making purchasing decisions need machine-verifiable proof of terms and delivery. Signed offers let an agent's principal (human or system) audit what deals the agent accepted; receipts prove the agent received the promised service.

- **Why offers matter even without receipts**: A signed offer can be used as evidence even when no receipt is available (e.g., the user did not complete payment, the service did not return a receipt, or the user wants to provide feedback about pricing/terms). Offers prove the server's stated terms at a point in time; receipts prove successful service delivery.

**9. Integration with Proof Systems**

The `offer` and `receipt` objects defined in this extension are designed to be usable as proof artifacts in attestation systems. These objects are intentionally self-contained so they can be lifted verbatim into external proof or attestation formats without reconstruction.

**10. Security Considerations**

- Implementations MUST ensure canonicalization rules are applied consistently (JCS for JWS payloads, EIP-712 rules for EIP-712).
- Servers MUST NOT include the `signature` field in the payload being signed to avoid circularity.
- Servers should consider replay implications of long-lived signed offers; including `validUntil` can reduce risk.
- Receipts and offers are transferable artifacts; possession of a valid server signature is sufficient for verification. Transport-layer security (HTTPS) is essential.
- An offer or receipt signed with a classical key (`ES256K`, `EdDSA`) gives no post-quantum assurance, even one whose `issuedAt` predates the service's move to `ML-DSA-65`. `issuedAt` is inside the signed payload, and §5.5 judges key authorization as of `issuedAt`, so whoever recovers a classical key that was once authorized can produce receipts dated to when it was. Removing the key from the service's DID document does not prevent this. Such an artifact keeps its value as evidence after a classical key is broken only if it was anchored when it was issued, for example by recording its hash in a transparency log or on chain at issuance.

**11. Privacy Considerations**

- Receipts are minimal by default — they omit transaction references to reduce correlation risk.
- Servers MAY include the optional `transaction` field when verifiability is more important than privacy for their use case.
- Offers reveal economic terms (amount, asset, payTo address).
- Attestations MAY include either offers, receipts, or both.
- Implementations SHOULD consider privacy implications when deciding which artifacts to include in public attestations.

**12. Version History**

| Version | Date       | Changes                                                        | Author     |
| ------- | ---------- | -------------------------------------------------------------- | ---------- |
| 0.7     | 2026-12-05 | Allow `ML-DSA-65` (RFC 9964) for JWS. Add Appendix A.          | John Edward Romo Sanchez |
| 0.6     | 2026-02-04 | Make EIP-712 chain-agnostic: chainId=1, payTo type=string.     | Alfred Tom |
| 0.5     | 2026-01-29 | First approved release.                                        | Alfred Tom |
| 0.4     | 2026-01-26 | Add acceptIndex as unsigned envelope field.                    | Alfred Tom |
| 0.3     | 2026-01-22 | Add validUntil for offer expiration. Move version to payload.  | Alfred Tom |
| 0.2     | 2026-01-20 | Move offers/receipt to extensions. Add network to receipt.     | Alfred Tom |
| 0.1     | 2025-12-22 | Initial extension draft.                                       | Alfred Tom |

**Appendix A. ML-DSA-65 JWS Test Vector**

A receipt signed with `alg` `ML-DSA-65` (§3.3.1). The key is generated from the 32-byte seed `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` (FIPS 204 `ML-DSA.KeyGen_internal`), and the signature uses the deterministic variant of FIPS 204 signing.

`kid` resolves to the public key (JWK):

```json
{
  "kty": "AKP",
  "alg": "ML-DSA-65",
  "pub": "SGg9kZeOMes93biwRzSC0riKX2JZSf2PWKVh5pa9TCfQWzjbsu3wHmZO_YG-HqiTaIzmiqLVHFlY-LvG606J7mfSwDIJVNVyEsrHIp_x1urwOSi9UVEfjYjYR3NsfeJzDVl45UEHExYJeIZ3Eb9VOaC_xMNQwr5XK68O4uL7Fsz-oIAo2ZrEmuu3WTfdzhEc2rYv_zzqi6IjPR5W-8XFoecm3mP63SrwFrEZF3-j2XGi2Sdxc_zlW2d0WvC3wh1Zfb65Pmoy80HEmlqL6eglCI0fKqRRVdbIrhU2fk6wA7j994UQcZSXOfn_8JAj6vRRBNKoSkWQbu1GcaRNwo0nmHu1XfaenoVh9hqApyaZUDhl_tm37nKo4XoZxAgUT0spr-9wMcOm2FcWELQsn0ISRaiPGX4WgSsDEVm2W5aH5bPpNMUiWumKebpz0rOZ1zUQ7_rRnlO4RQ8LqPzhAS_ZjSYKdKqqE_riSaAGscNPW6C4gvJjeCIvs28ig8JD8P_rXxu0FKCnDVXj1ApWtsvIiuHwO3sogtmN7qKOFFyd7f2OrxzvLtlKiwUPiWT0bR6g0MKkPg3aYYKtv09u0XW2dCJXhZvyLzpBfs8fnYkxe15TnVh68WueExPgRRT_pkuos_8rgyH4gRyz-wIsj2ROcKS4Ci-_7mBKu3N5CR6o5sXHTfwCg2ZrQMB5OHACggShNr9dqVaOt5jTSQOL2wwR4DRF54R8tQacdc8orGAcd5nZWCEN28siblGv758d5HsHOHPW0_l0Vr7eCFCC50opiyzUj0swkxVfNmyPpgHGr4WN-jLAhJGyopiH-QM1lJpdbtqmeYgqOpXWv22XCiIfS509jL84SvgarJXisylOBHiayDcnpdwEVZ-Wr0HYoFNRb-7uvFJ0brarKBngkQhxDYNfAR-mMGWHKtM01c3_srIxBQfpL8mTrjF9qX9PMJza8PZ-2Z2QIVV2CDhJ-VOyRtf-2z_bZ2eYUKWtQE5kFH-3z09q7d0Fr7S4NJaNH-iAFJYNzl2UIjZSbhKkeNaeX75pcDELMIwGhFAYz8eyq0MKE6axrHuwLMy7PZEawvEQaGE_vgKb_c4Cz1zTiVDtcsg5RO37x1YVr4f4ZMBR88VUVsVBKGOkDAbR2rVivf8FcbjTw5F7vTAIgLul6Zgjm5X6kbfWQW1POYs6280wmD7TWStNnvfUI2_QD1DZiqU6I1rEFycg932WFyZymAz-j_elpwJ4PtwroxsiWQFaES_H9GipwvlGQDkALTDvZ4tMt5i8EWIWv3qafBi6A7e1j9B1FdMRUEnTYUvnoH50QwB1DfHSxYdTOJBZ6vw9eFzN0xwHZIvtwDpcO4rUbQZNWcE9VzdHKfxOKVNi4qUZEgRTBCi8FSKvoo_1_hZV4wTKW8jCetDgxqOd1N8olWwUs4zJNoLO_kArvV6C0pxGTkTrXTe0j8Vo3-DMbo4WuuoF5RNVkPGSlOc-g2ewIW27gVAwud5VkT8IA5xCNRxZ5VFd1a-OCJoV5iXo9t7mOThsRkl9eiYyiHdN5YGn3pYptBtEJBQfl4-4MxII797DxuDeObxXBj89zWxHA3PAiJHqKcvHzG1kg7iIkIOs6GqntRscLP5uKtGNl842-8VupC-ul-anrBFIZEeMNm3x67HnsRqQmFBP1Zdb3x9J3HAAK2PBc5qdJj-61Ac_ap9sK4r0tMMyoQOgz_pd7rLQYso8IV_TYAJr58UWT0pEJO90lIgE1m9GSHcyyCAseVR4ZHtOpx1ifAhgJMyjVKQfCHezjxmzd0rSCVyNpTsGniHHauLSAH4WcZ7UAIDTNPfaUun1pZkEOcrwg6lbgz8CrRCgjBptDyYMAHKFvUovR3A6Wu9GUofSU7GKwiUUMWIQ_1ZoFLEPh6KT1vGZ08OVmZDQwSaLT1DV-fzvu_I3vQwouAGC1mWXQfFPEL-7IbuhKrYgqiOW9WwGhrTqkBeZAiQhay_orXbEqRSO75qGo2Naaqd7wdz7b7pZp339qbdTDcDKhkjI2XNzjgG6uPCLSQXoSqRkG9YCQQzZdSAmXy8jHys14V6y-gTSvZTVp3q68eDhYQEKmQCH9bRuqYiyvAUS_aD6kj2t1sRcUwHQlINnMmW1qy4Q9LpSD2u61WSlw9Xie9sID30g4TKWoxgZVMOcZJyUPr4X31wfeq4Kj-EmxHdYWl1NZIoNAItq9ejNMb5pqSltTz_SXthvIh5Lk_ZfWSmWdTNiS5I1dQwwcHVQtYU20QmnExxaW75KVxVWfBJTSux2YHYe67n64okcd0WJuA5WatVX3e9zZxlrcifqmHDvCd3-x51rkxmmh5tSBddr96ulrPM6-1nRf8VOaDg9a-Wgjptm2lPc3gCLspS4WCvRMs3MSZWf28IeUnIYgMitA1LHnwOkO72ExM39xsUpAF4efNmjSacWijVWm6XeqBiWjVqRRmvW5k4gv2JBcZivxOgcKN137UAoIyOYtS-96GvIT0dbkBZxDOKqvBGga026yQHsFs82XKPy1TgTlIppOg-T55xGyl1abco9KMpQrRi9E_ylUFndmxhfefnEcZak6BshBLxGCgUeAvLoRE8"
}
```

JWS header and JCS payload:

```json
{"alg":"ML-DSA-65","kid":"did:web:api.example.com#key-1"}
{"issuedAt":1703123456,"network":"eip155:8453","payer":"0x857b06519E91e3A54538791bDbb0E22373e36b66","resourceUrl":"https://api.example.com/premium-data","version":1}
```

Receipt:

```json
{
  "format": "jws",
  "signature": "eyJhbGciOiJNTC1EU0EtNjUiLCJraWQiOiJkaWQ6d2ViOmFwaS5leGFtcGxlLmNvbSNrZXktMSJ9.eyJpc3N1ZWRBdCI6MTcwMzEyMzQ1NiwibmV0d29yayI6ImVpcDE1NTo4NDUzIiwicGF5ZXIiOiIweDg1N2IwNjUxOUU5MWUzQTU0NTM4NzkxYkRiYjBFMjIzNzNlMzZiNjYiLCJyZXNvdXJjZVVybCI6Imh0dHBzOi8vYXBpLmV4YW1wbGUuY29tL3ByZW1pdW0tZGF0YSIsInZlcnNpb24iOjF9.TZxtG4fqGPDWXRGszWWfExobi93MRCyyyle2rZmaNgY_MQNjcbOKtSJN-gsc1j_jbmiQWkNlLDheVo4-J4l5Ld-B5e5451QWNyekJKwB5bdFO5bCSPIizGs3doiAah74FRI5uaIcVxeFwA2zhDbJ0C4E25C-67HjLAwZj38a1KLIyiuUNCnpwj_6_yUiegAk_sezpiXljLaTGTej4WHvt9n5GopIDCB-AuvZNVbdImw3p6cW51-iDZVLH3faqLavCFJ3Y0BexBWB5Wbmt2ZxLzhuVOMBefm07k7X0bmwb3dW2nHj-H6bijy-AhxNUkjBN4R4UIAKYL1Oon3gkRBf7ne_aZFETS3wFEc2EYsT4BA3O05fEc__i8kUXgGqX0V1kcpMOQV0k_ohMVZAbQ7AeNRIqTBtC9w9dI1eNMW28uiSyMeEGc3T7e7BZ3-o7o-3WYYokRNLdSh3xoNwx0uEvMUlcDguDJ7UFh0ApH_rIiDRtLSjTADHkbY7xGNApM9H5BQJIgsfvkrLGyTFSYyNaP8YNdnBhmgZBpRJ7b_K0u38DsEGbOnziUV1ksTj_2BSy-1ONVJqk4mmfWsRj62E33-xHoZ3icA8bBVBhmZa9PlIq8lftZNGtNqBj8lx_OWknmX29UHZn7aRCnzEzgWx8Fa2tn2-wMDlV05mjXmydLN-RMQgKgcfmEJSIHvpk9Fwu21ugcKhLkPIVqMwC8ClSe4bhKk2DbYgilVu43_AJ1G-fytK_V-1CbdRRkZKADcX1lkNLnL-gBtYB08fTjdRM8apJU_XH3NA39DJe63QrCe-RDFbEme7GZYugQVRwEWgG84SH2iHsJQwUeDG1kosLOKW0vr7XhTL3ySOT9zQlMTcg0KjdQqJd71f3LYtZLs9l3JeZnI2Ifcr0rK8OtwpoFzgyK2ashZBNB2YOVIX2vBkZThV3cpckGrOL3bWNO8bW0FmkgTJC5I4-gvOfSzrR3i8p1LPUXj2ym2nADCZLHec8vmqq0ycfWg3qj2AHf9W75hxpPMIDTffkX2I-Oaa-0ukaEswyjI-Yklgeotr4Qn_SOdoVVC4y7U4xMzIvWxaALwBl8WaHFKVK8z4o1oWVXqPo7CRbcrraNBa7ue3Pkqu80Y9C-Vce5Aw-kBQIzVrwzOn5CE_hSm9MLNwKt-X6itvNwjMjSL4CtZs7z_kQ--4PpqjfWpL0JkOPla-7B6kUPI2uxmXAHKWN7uvVQUn_RyYUJfqti052-Q2hSe5x9lG4i94PI-eAc_B_ZB8LvseUlynIjxRuz08y47kf82IOWKyH2f_WNhCYIpzb370q4bQ8bxYW-aStYqi-X4OfmJ6hH5F2inC7JGtiNOKSNpn-Z_EkIWbKXk1j1HInwtEL8BNb6j5PAGiR3butWM7rQ0dsAWiKx3dIxwnOFy2upabY35ri8S9BPOWg2we-joFqQKYw2JrscmQrCJosnLY8C6CEkSb0Jppl-6K98OX5Ur-wTPUMH-5uLp5U77zMmR2pDynSBaCjO22Ibtm26PQgo8x4WD8ND2Hhqf6-PEr8C6b6eV1zkWiTsD3gk_kWC9vNuuvRiFRNCaz2-LvsICIuBF-PnETJGX35T1Z0Ar4fB5cweB1LcPfLYgqdpJ2GIx_LhNSf0I1SbwZTxoAgz0uEWgnPjala3asH_H0KkG5W7OZTcenVrIeW4_X0EvHfZlswTcrOei6pgWNVyQDg-TT8TzxkRN0AZFIw8BtLK_saeMHh-qFBW-O2ScxYRyqVPy2pVrX1vitoK2gtZQfECczhhIBlGJUC6GcJ06b0llLG2ffevvfYQ_bXasxRRBWBv6GVWbUHLYZgGZyYQCCGBsB-LcM3Ax0e4YxE0uqGQR5L9z8jnrjIA5EeC_7-ukqMeFQFzgvxBM3qsyxlD_PASzeZxKz7GrSbeE3y9oDaqIPHNqpj4BinZ9i0VqNIwkkB3noTP1XA1lTWQW3FxGuKEgjiScxXyVA6fGIU-IEDAtFqTX64VQlomn_qrJWnKmgLfEtzYKiJGsM7uWG1lpGZxxZ61GYrScNsorCZ9eU3sD-kCx9ZqSurltEKIGcpU6xiwf1KQlKvnuZ7JoZZctGN5UoF7cfHRGDEp46SCqt9yTj3AhHwy1-qdRfxfyvKaEh1y7DFDVAmwGd8wsroz0_l7_IXW0UA23xraFhiMjQs7t2-FuVvWUXYnOb0rLJyE1CFYg4PrExzcCsOfBO4GQMxMq-sfDs5Aab3AiK6lhy17CbyHrDCfZys8PlkJwZZ-jweIFuo5_4698fGCA7ERFTYJpodeiNHTIBY_ZHAbYGq_jzT3QriRVGzgzfp6wPtzbAWry4Ymk7AndsBVpOw0yFrZpWccIa7y8xFaCb9tD-tP5PoOiaSanvWJEHxqbaQ_DtHYNErATGa8q3_vgj2m3CPr5ZD2F3g2t71zlF5qNeW57q0joEOBSBOl0pnJAAXXD3SzH2sbL5d4VpgZh1pdUYGyNkkccnDPhEfsEkPyosbGjusdbfg3JSIshDEHQDUe-awS0-MtFaf-ywPrf6_1-0F2MCYHpSjhvy6qeRNxk3UkVNnJSNzJLVbQMR-uQgZMp5NqLwdMuvjPHp04viqNPqbMFDH4_MNrFEY0b3xEitdbO0mFI5S-NRR8xjLtjywM98NBkJsT3qKeQ0FAEV6N0vI3snye0RlH1WQvnGmn47StILxyvB0mMqOTrfU7ZKOwFCeZpyoXK6jiEm0UvEE9eKXaB-8fMlRs0fr7Igx91pMdFkaNlq5cfk6mysM4Njfm1cP3l82ypKsvoLOzGfePrURHVG01MeWWMC1Ftcg9E-iZ55ztzUNiQ9fHdXphZnNv04hNo1oMs8OlmypIz9J69ghl8xv5NYkGVIJw8yynXhuqgPKuI6DyxLySw1M5t3ix0ivC7-DE2rUim0NNI-iHgW8lsauTdfPqVZiO-DNm9lefcvHOg3NOKrzMb0Uv1ueFVHSoj5Jb7xekSAa8IoHpGk9VW6i8oVTWDMLZ68mloKNctHGJfPIhw5fNPakldsnVXKW6tk3UDxxuL8GNSfjAbL-qgA7ky_82J4DHF6jzE96j9K3rvu8hAhy2MxCcxd6-Pv_3fc0oOmRhpghcms5Osgo7_IdrBGRroh5QPY7HUqJbn7YGtrVO1EZ8ws7Wn4SoTr7JkB5Qg5IT3WboW4f9x1LGfcpDQ7S0YSE3UbqcM3IjdMwWCk_57PfrbbKyreqVbVOAJmmICVznXq3w7mMDXcOhdgqfZ0mApnJmkr9TH-73LRwz31t8PRkV8PP6D7iTmdmpovMdGhFQhKtg_OFmx4MYtAxN313ifZRwQTbcoY-bVKQXvg7LEWCcH13nMpePG6Ck0MDEIUjYrF2ssXBOg02uZKLS2nNQzkcY6RmSK-rsTTXilcHHnPsw2BaYLP14w6LobBGOzYgckeibi5O86htJdGwUeNhhvE_rQ-K9ihScBMEMFppaXiX-5l29aWdDxuSbMNRz_ual2opley99crunOp_EsHKBfpU2HIVWUk3m9czkRnS1yoNWzG7mwFxWf3hs_o07cwMCQx2QowuXt-4Xq7gqt7mymQ8GmTrHygQy8-y7tmEQIxEGvypghmMnweQuqQVmo3Sg80lnH8EMq6SgGm3zZDCSiJLK7iBgzZlfwH04bpESNYv-ERsQLtkGaMUNrNMG3vWncItpDHZK_ZoItdI1k0UDKEyHuKiWAfxtYAm0T4ZEB_tv4f352b6yWIFn7GTIh8Zqb1J4Y57L3ltrETFqCq1xsXBTtPaCtqkhXTsaUV4ESaKzlgwqdbiuR_PUkMLWXnVKU-RiOmDONNJPjnIiED0jVEEGHYjNAMZRJ4G3vqDFtr8vf7T52RUvEzlqsZjL043D2mVkXHLs38cag8EkwrmXYTiuax3ktVXfDoTCkGN7sKvqKVt6xXgi2nsZf2TdgcFH3B-7WdPKriAR_GZaI3BfSJRMx824qH7PFwuDQiFnmQGOGP-D2r8YHerlNI8BFqwEA8YFvpzwY8itjCScqGMnBkxQsXrOR8wKKCVGNPndEjxM8k6K7XwdYgxllWJbuIvZhTRaOYzI-bKY1HwKiBG-qUYP3VCsB8NmiEzx3Ihq8ixiKwvVv3VsIQxN9YmSWm4Wta_8u0AEgc-25O8pqY8WJC-3FQowvjD8znDpSHSLFnDYzbdWGJONxbuESIKcjuFsQYFgDtHF5NsCUMukBIU3o-7-NJcV4wjFsLHQtOpfYjJVQL3qA29jlIks-hxZTDk6UYOTPuPh0nd646ZPpS-ptrZ2sp_aIcyr0MKRjA-bukZ2C4BmRKP9KAUSEVSCwbj5MJU2CcN6kiNK7N7iA8XsvQ0-gLFlR5fobc-gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwcJDhUd"
}
```
