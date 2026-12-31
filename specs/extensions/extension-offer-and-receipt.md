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
2. **Receipt** — returned on service delivery (either settled payment or zero-burn delivery with `settledAmountAtomic: "0"`; see §5.1 and §5.6)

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
| `alg` | string | Yes      | Signing algorithm (e.g., `ES256K`, `EdDSA`)                                                   |
| `kid` | string | Yes      | Key identifier for key lookup (bare JWK `kid`, DID URL, or URI with `#<fragment>`; see §4.5.1) |
| `jwk` | object | No       | Public key matching `kid`, per [RFC 7515 §4.1.3](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.3). Key material only; see §4.5.1 |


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
- **Origin JWK Set (`/.well-known/jwks.json`)**: For JWS artifacts (such as `alg: "EdDSA"` using `Ed25519`), the service publishes a [JSON Web Key Set (RFC 7517)](https://www.rfc-editor.org/rfc/rfc7517) over HTTPS at `https://<origin>/.well-known/jwks.json`, where `<origin>` (scheme, host, and port) MUST be derived from `resourceUrl` rather than an unverified token header. Verifiers select the JWK whose `kid` equals the JWS header `kid` (or, if the JWS header `kid` is a URI containing a `#<fragment>`, whose `kid` equals `<fragment>`), and verify that any `iss` claim present in the JWS payload matches the `resourceUrl` origin.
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

A receipt is a signed statement returned by the resource server confirming service delivery and the corresponding settlement outcome — either completed payment settlement (`SettlementResponse.success: true`) or an intentional zero-burn skipped settlement (`SettlementResponse.success: false` with `settledAmountAtomic: "0"`, per §5.6).

**5.1 Placement**

When service is delivered, the `SettlementResponse` MAY include a receipt in the `extensions` field, following the v2 extension structure:

```
extensions["offer-receipt"].info.receipt
```

This placement is the same for both x402 v1 and v2:

- **HTTP transport (`specs/transports-v2/http.md`)**: Carried inside the `SettlementResponse` encoded in `PAYMENT-RESPONSE` (or v1 `X-PAYMENT-RESPONSE`) on `2xx` responses where `SettlementResponse.success` is `true`, or on a zero-burn `2xx` delivery where settlement was intentionally skipped (`SettlementResponse.success: false`, `errorReason: "settlement_skipped"`, `transaction: ""`, and receipt `settledAmountAtomic: "0"`; see §5.6). Receipts MUST NOT be emitted on `402 Payment Required` challenges or on failed payment responses other than a zero-burn `2xx` delivery carrying `settledAmountAtomic == "0"`.
- **MCP transport (`specs/transports-v2/mcp.md`)**: Carried at `result._meta["x402/payment-response"].extensions["offer-receipt"].info.receipt` on tool execution results with `result.isError` omitted or `false` (where `_meta["x402/payment-response"].success` is `true`, or `false` with `errorReason: "settlement_skipped"` and `settledAmountAtomic == "0"` on a zero-burn delivery; see §5.6). Because MCP signals unpaid challenges and payment/settlement failures via HTTP `200` tool results with `result.isError: true`, servers MUST NOT emit a receipt when `result.isError` is `true`, when `_meta["x402/payment-response"]` is absent, or when `success` is `false` without `settledAmountAtomic == "0"`. Carrying the single receipt inside `_meta["x402/payment-response"]` avoids header/body duplication and works identically across `stdio`, buffered `application/json`, and `text/event-stream` (SSE) Streamable HTTP transports.

See §6.5 through §6.8 for complete examples.

**5.2 Receipt Payload Fields**

The canonical receipt payload contains the following fields:

| Field                 | Type   | Required | Description                                                                                                          |
| --------------------- | ------ | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `version`             | number | Yes      | Receipt payload schema version (currently `1`)                                                                       |
| `network`             | string | Yes      | Blockchain network identifier (CAIP-2 format, e.g., `"eip155:8453"`)                                                 |
| `resourceUrl`         | string | Yes      | The paid resource URL                                                                                                |
| `payer`               | string | Yes      | Payer identifier (commonly a wallet address)                                                                         |
| `issuedAt`            | number | Yes      | Unix timestamp (seconds) when receipt was issued                                                                     |
| `transaction`         | string | Optional | Blockchain transaction hash (empty string `""` or omitted when privacy-minimal or when settlement was skipped)       |
| `payloadSha256`       | string | Optional | Lowercase 64-character hex `SHA-256` digest of the delivered response body bytes (see §5.2.1)                        |
| `contentEncoding`     | string | Optional | Representation encoding bound to `payloadSha256` when non-identity bytes are hashed (defaults to `"identity"`)       |
| `fetchedAt`           | string | Optional | ISO-8601 / RFC 3339 UTC timestamp (`date-time`) when the underlying upstream data was retrieved or generated         |
| `freshnessStatus`     | string | Optional | Data currency classification at issuance: `"fresh"`, `"cached"`, `"stale"`, or `"degraded"`                          |
| `settledAmountAtomic` | string | Optional | Actual settled amount in atomic token units as a canonical base-10 integer string without leading zeros (`"0"` denotes skipped settlement; see §5.6) |

The receipt is **privacy-minimal** by default and intentionally omits transaction references to reduce correlation risk. Servers MAY include the optional `transaction` field when stronger verifiability is preferred over privacy. If `transaction` is included, verifiers can look up the payment amount on-chain.

Servers MAY additionally include the optional **Proof of Data** and settlement fields (`payloadSha256`, `contentEncoding`, `fetchedAt`, `freshnessStatus`, `settledAmountAtomic`) to cryptographically bind the delivered response payload, its data freshness, and the actual settled amount to the payment receipt within a single signed artifact.

**Note**: Servers MUST convert v1 network identifiers (e.g., "base-sepolia") to CAIP-2 format (e.g., "eip155:84532") in the receipt payload.

**5.2.1 Proof of Data and Payload Hashing Rules**

When `payloadSha256` is present:

1. **HTTP representation byte domain**: Unless `contentEncoding` is explicitly set to a non-identity coding, `payloadSha256` MUST be computed as `SHA-256` over the **decoded HTTP representation bytes** (after any `Content-Encoding` such as `gzip` or `br` is removed, and before chunked or transfer framing), formatted as 64 lowercase hexadecimal characters. If a server or edge signer hashes encoded representation bytes prior to decompression, it MUST set `contentEncoding` to the exact applied `Content-Encoding` header value — either a single coding token (e.g., `"gzip"` or `"br"`) or, when stacked codings were applied, the full comma-separated ordered list matching the HTTP `Content-Encoding` header (e.g., `"gzip, br"`). When `contentEncoding` is omitted or `"identity"`, verifiers hash the decoded representation bytes handed back by the HTTP client.
2. **No cross-language JSON canonicalization of response bodies**: Signers MUST hash the exact byte sequence emitted as the response body, and verifiers MUST hash the exact byte sequence received. Implementations MUST NOT parse and re-serialize or apply JSON canonicalization (key sorting, whitespace normalization, or floating-point reformatting) to the response body when computing or verifying `payloadSha256`.
3. **MCP tool result byte domain**: Over MCP (`specs/transports-v2/mcp.md`), when `result.content` consists of one `"text"` item (and no non-text items), `payloadSha256` MUST be computed over the exact UTF-8 bytes of `result.content[0].text`; when `result.content` consists of multiple `"text"` items (and no non-text items), `payloadSha256` MUST be computed over the direct concatenation of each item's `text` UTF-8 bytes in array order with no added delimiter. (Note: `specs/transports-v2/mcp.md` requires dual `structuredContent` + `content[0].text` encoding only under Payment Required Signaling on `isError: true` challenge results, not on normal tool results.) Servers MUST NOT inject a synthetic `content[0].text` item solely for hashing when a tool returns `result.structuredContent` without text items or includes non-text blocks (such as images or embedded resources), as doing so alters consumer-visible tool output; instead, servers SHOULD omit `payloadSha256` on non-text or `structuredContent`-only tool results. Defining the digest over existing `content[].text` UTF-8 bytes rather than outer HTTP/SSE framing allows clients receiving `text/event-stream` responses to verify `payloadSha256` deterministically after message assembly.

**5.2.2 Receipt Payload JSON Schema**

The decoded receipt payload conforms to the following Draft 2020-12 JSON Schema (all Proof of Data and zero-burn properties are optional, preserving existing `required` fields):

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "version": {
      "type": "integer",
      "description": "Receipt payload schema version (currently 1)"
    },
    "network": {
      "type": "string",
      "description": "Blockchain network identifier in CAIP-2 format (e.g., eip155:8453)"
    },
    "resourceUrl": {
      "type": "string",
      "format": "uri",
      "description": "The paid resource URL"
    },
    "payer": {
      "type": "string",
      "description": "Payer identifier (commonly a wallet address)"
    },
    "issuedAt": {
      "type": "integer",
      "minimum": 0,
      "description": "Unix timestamp in seconds when the receipt was issued"
    },
    "transaction": {
      "type": "string",
      "description": "Blockchain transaction hash, or empty string when omitted or unsettled"
    },
    "payloadSha256": {
      "type": "string",
      "pattern": "^[0-9a-f]{64}$",
      "description": "Lowercase hex-encoded SHA-256 digest of the exact decoded response body bytes"
    },
    "contentEncoding": {
      "type": "string",
      "minLength": 1,
      "description": "HTTP Content-Encoding bound to payloadSha256 when non-identity bytes were hashed (defaults to identity)"
    },
    "fetchedAt": {
      "type": "string",
      "format": "date-time",
      "description": "ISO-8601 / RFC 3339 UTC timestamp of upstream data retrieval or generation"
    },
    "freshnessStatus": {
      "type": "string",
      "enum": ["fresh", "cached", "stale", "degraded"],
      "description": "Data currency classification at receipt issuance"
    },
    "settledAmountAtomic": {
      "type": "string",
      "pattern": "^(0|[1-9][0-9]*)$",
      "description": "Actual settled amount in atomic token units without leading zeros; \"0\" denotes zero-burn skipped settlement"
    }
  },
  "required": ["version", "network", "resourceUrl", "payer", "issuedAt"]
}
```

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

Because EIP-712 hashes the struct definition into the signing digest (§3.2.1), `format = "eip712"` receipts with `version = 1` MUST retain the exact six-field `Receipt` type definition above for backward compatibility. Servers emitting the optional `version = 1` Proof of Data fields (`payloadSha256`, `contentEncoding`, `fetchedAt`, `freshnessStatus`, `settledAmountAtomic`) SHOULD use `format = "jws"` (for example, `alg: "EdDSA"` with `Ed25519`); binding those additional fields into EIP-712 typed data requires a future EIP-712 schema version.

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

**JWS format (`EdDSA` / `Ed25519` with optional Proof of Data claims):**

Decoded JWS header and payload before compact serialization:

```json
{
  "header": {
    "alg": "EdDSA",
    "kid": "receipt-key-1"
  },
  "payload": {
    "version": 1,
    "network": "eip155:8453",
    "resourceUrl": "https://api.example.com/premium-data",
    "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
    "issuedAt": 1703123456,
    "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    "payloadSha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "fetchedAt": "2023-12-21T01:50:54Z",
    "freshnessStatus": "fresh",
    "settledAmountAtomic": "10000"
  }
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
5. Verify the JWS signature over the complete payload using the public key obtained in step 4 (resolved per §4.5.1 when header `jwk` is absent; for `alg: "EdDSA"`, verify the `Ed25519` signature using that key)
6. Confirm the key is authorized to sign for the service identified by the payload's `resourceUrl` (see §4.5.1); if an `iss` claim is present in the JWS payload, confirm `iss` matches the `resourceUrl` origin whose key material was resolved
7. Confirm `issuedAt` (from the payload) is within acceptable verifier policy. If `fetchedAt` is also present, parse `fetchedAt` as an RFC 3339 instant and compare it against `issuedAt` (Unix seconds): if `fetchedAt` postdates `issuedAt` (for example, `floor(fetchedAt) > issuedAt` after accounting for `issuedAt`'s whole-second resolution), verifiers SHOULD flag or reject the receipt as issuer-inconsistent rather than merely unverified
8. If `transaction` is present and non-empty, verifiers MAY check the blockchain to confirm the transaction exists
9. If `settledAmountAtomic` is present:
   - **In-session verification (when `SettlementResponse` is available)**: For `exact` schemes, confirm `settledAmountAtomic` equals the accepted offer/requirement `amount` when `SettlementResponse.success` is `true`, or equals `"0"` when `SettlementResponse.success` is `false` with `errorReason: "settlement_skipped"` under zero-burn skipped settlement (§5.6), rejecting any other value; for variable-amount schemes (such as `upto`), confirm `settledAmountAtomic` does not exceed the authorized maximum.
   - **Standalone receipt-only audit (when `SettlementResponse` is not presented)**: Confirm `transaction` is omitted or `""` whenever `settledAmountAtomic` is `"0"`; if the corresponding signed offer is also presented, confirm a non-zero `settledAmountAtomic` equals the offer `amount` (for `exact`) or does not exceed it (for `upto`). Note that `settledAmountAtomic: "0"` is a signed server statement at `issuedAt` that settlement was skipped, not standalone proof that an unexpired authorization never settles. For EIP-3009 (`exact` EVM), offline verifiers requiring definitive non-settlement MUST confirm on-chain at a finalized block past the authorization's `validBefore` that the `(from, nonce)` authorization remained unused (or was cancelled on-chain). For `exact` SVM (`specs/schemes/exact/scheme_exact_svm.md`), where clients sign a transaction against a `recentBlockhash` rather than an EIP-3009 `validBefore`/nonce pair (`extra.lastValidBlockHeight` is an unserialized construction hint) and a zero-burn receipt carries `transaction: ""`, a standalone receipt-only verifier has no transaction signature to query and MUST report `settledAmountAtomic: "0"` strictly as an issuer-attested statement ("server says settlement was skipped"); only when the client's signed `PaymentPayload` transaction is also presented can a verifier check on-chain after blockhash expiry whether that transaction's client signature landed before expiry.
10. If `payloadSha256` is present and the delivered response body is presented alongside the receipt, compute the lowercase hexadecimal `SHA-256` digest over the exact HTTP response body bytes (decoded representation bytes unless `contentEncoding` specifies otherwise, or MCP `content[].text` UTF-8 bytes per §5.2.1) and confirm equality with `payloadSha256`, rejecting the receipt if the digests do not match; when auditing a receipt standalone without the response body, treat `payloadSha256` as a signed cryptographic commitment binding any subsequent presentation of that body

When reporting verification results to callers or audit logs, verifiers SHOULD distinguish between: (a) **client-verified claims** (`payloadSha256` recomputed over the received representation bytes and matched against a valid authorized signature, establishing two-sided agreement on the delivered bytes — or a signed server commitment when audited without the body; and `settledAmountAtomic` matched against `SettlementResponse` or the signed offer `amount`), (b) **consistency-checked claims** (`fetchedAt` not postdating `issuedAt`, reporting `fetchedAt > issuedAt` as issuer-inconsistent), and (c) **issuer-attested provenance statements** (`fetchedAt`, `freshnessStatus`, and `settledAmountAtomic: "0"` as the server's signed statement at `issuedAt` that settlement was skipped). On EIP-3009, confirming on-chain at a finalized block past `validBefore` that an authorization nonce remained unused (or was cancelled) — or on `exact` SVM, confirming after blockhash expiry using the signed transaction from `PaymentPayload` that its signature never landed on-chain — independently verifies **definitive non-settlement**, whereas without that on-chain evidence (including any receipt-only SVM audit where `transaction` is `""`) verifiers MUST report only the issuer-attested statement that settlement was skipped, and in all cases the reason non-settlement occurred (that the server observed the authorization and skipped settlement, rather than it being cancelled or never submitted) remains issuer-attested.

When verifying a receipt outside the immediate x402 payment session (e.g., for reputation, auditing, or dispute resolution), verifiers SHOULD evaluate signer authorization as of the receipt's `issuedAt` time, not merely at the time of verification. Revocation or removal of a signing key from a mutable authorization source SHOULD be treated as prospective — it prevents future reliance on that key but does not by itself prove the key was unauthorized at `issuedAt`.

**5.6 Zero-Burn (Skipped-Settlement) Semantics and Replay Prevention**

In verify-then-execute-then-settle flows (`specs/transports-v2/mcp.md` §Payment Flow Overview), a resource server MAY verify a payment authorization, execute the resource handler, determine that the upstream result is degraded, empty, or stale, and deliberately skip settlement so the client is charged zero atomic units ("zero-burn"):

1. **Atomic skip vs. off-chain reversal**: For on-chain `exact` schemes, zero-burn MUST be implemented by omitting facilitator `POST /settle` (issuing a post-settlement on-chain refund transfer is non-atomic and incurs gas). Off-chain session or clearing schemes MAY omit or atomically roll back the off-chain debit before emitting the response.
2. **Response signaling**:
   - When the server returns an HTTP `200` representation (or an MCP tool result with `isError` omitted or `false`) without settling payment, `SettlementResponse` in `PAYMENT-RESPONSE` (or `result._meta["x402/payment-response"]`) MUST set `success: false`, `errorReason: "settlement_skipped"`, and `transaction: ""`, and MAY include `extensions["offer-receipt"].info.receipt` with `settledAmountAtomic: "0"` (plus `freshnessStatus: "degraded"` or `"stale"` where applicable). Pinning `errorReason: "settlement_skipped"` allows clients that do not parse the receipt extension to distinguish an intentional zero-burn delivery from a payment failure, while `success: false` prevents clients inspecting only `SettlementResponse.success` from treating an unsettled call as paid.
   - When the server aborts without delivering a usable representation (e.g., HTTP `502`/`504` gateway failure or MCP `result.isError: true`), `PAYMENT-RESPONSE` MUST be omitted or set `success: false` without a receipt.
3. **Authorization replay prevention (`payment-identifier` and authorization binding)**: Because an unsettled authorization remains valid on-chain until its scheme-specific expiry (until `validBefore` for an EIP-3009 `transferWithAuthorization` nonce, or until `recentBlockhash` expiry for a partially signed `exact` SVM transaction), resource servers that skip settlement after verifying a `PaymentPayload` SHOULD bind both the client-supplied [`payment-identifier`](payment_identifier.md) `id` (when used) and the underlying payment authorization key (for example, `(network, asset, from, nonce)` until `validBefore` expires on EIP-3009, or the canonical transaction message / client signature from `PaymentPayload.payload.transaction` across the blockhash lifetime window — such as the 120-second eviction window in `specs/schemes/exact/scheme_exact_svm.md` — on SVM) as consumed-with-zero-settlement until that expiry:
   - **Same `id` and same request fingerprint**: Replay the cached zero-burn response (`SettlementResponse.success: false`, receipt `settledAmountAtomic: "0"`) and MUST NOT call facilitator `POST /settle`.
   - **Same `id` and different request fingerprint**: Reject with HTTP `409 Conflict` (or MCP `result.isError: true`) without calling `POST /settle`, matching [`payment-identifier`](payment_identifier.md) (§Idempotency Behavior).
   - **Reused zero-settled authorization under a different `id`, without an `id`, or across another route sharing `payTo`**: Reject with HTTP `409 Conflict` (or MCP `result.isError: true`) without calling `POST /settle`, and MUST NOT respond with `402 Payment Required` (which would invite another retry with the same consumed authorization), preventing a client-chosen `id` change or cross-route retry from settling an authorization previously attested as `settledAmountAtomic: "0"`.
   - **Retry intended to re-execute and pay**: Clients seeking a fresh execution and normal settlement MUST submit a new `payment-identifier` `id` and a fresh payment authorization.

**5.7 Optional Split-Latency HTTP Headers and CORS Exposure**

On synchronous facilitator flows, network and L2 settlement roundtrips frequently dominate total wall-clock latency relative to local resource-server execution. Over the HTTP transport (`specs/transports-v2/http.md`), resource servers MAY emit the following optional numeric response headers (milliseconds expressed as non-negative numbers without a unit suffix, e.g., `18` or `18.4`):

| Header                    | Type   | Description                                                                                                          |
| ------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------- |
| `X-Handler-Latency-Ms`    | number | Local resource-server handler execution and receipt signing duration in milliseconds (excluding facilitator calls)   |
| `X-Settlement-Latency-Ms` | number | External facilitator payment verification and settlement roundtrip duration in milliseconds                          |

- **Omission vs. zero**: Servers MUST omit `X-Settlement-Latency-Ms` when settlement latency was not measured (for example, on unpaid `402` challenges or uninstrumented endpoints). A value of `0` indicates that payment cleared or was skipped locally with zero external facilitator roundtrip (for example, a local prepaid session check or a zero-burn skipped settlement).
- **Browser CORS exposure**: Neither `X-Handler-Latency-Ms` nor `X-Settlement-Latency-Ms` is a CORS-safelisted response header. Following `specs/transports-v2/http.md` (§Browser clients), resource servers reachable from browser origins that emit these headers SHOULD append `X-Handler-Latency-Ms` and `X-Settlement-Latency-Ms` to `Access-Control-Expose-Headers` alongside `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` (merged with existing values; `*` does not cover credentialed requests).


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
                  "transaction": { "type": "string" },
                  "payloadSha256": {
                    "type": "string",
                    "pattern": "^[0-9a-f]{64}$",
                    "description": "Lowercase hex-encoded SHA-256 digest of the exact decoded response body bytes"
                  },
                  "contentEncoding": {
                    "type": "string",
                    "minLength": 1,
                    "description": "HTTP Content-Encoding bound to payloadSha256 when non-identity bytes were hashed"
                  },
                  "fetchedAt": {
                    "type": "string",
                    "format": "date-time",
                    "description": "ISO-8601 / RFC 3339 UTC timestamp of upstream data retrieval or generation"
                  },
                  "freshnessStatus": {
                    "type": "string",
                    "enum": ["fresh", "cached", "stale", "degraded"],
                    "description": "Data currency classification at receipt issuance"
                  },
                  "settledAmountAtomic": {
                    "type": "string",
                    "pattern": "^(0|[1-9][0-9]*)$",
                    "description": "Actual settled amount in atomic token units without leading zeros; \"0\" denotes zero-burn skipped settlement"
                  }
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
                  "transaction": { "type": "string" },
                  "payloadSha256": {
                    "type": "string",
                    "pattern": "^[0-9a-f]{64}$",
                    "description": "Lowercase hex-encoded SHA-256 digest of the exact decoded response body bytes"
                  },
                  "contentEncoding": {
                    "type": "string",
                    "minLength": 1,
                    "description": "HTTP Content-Encoding bound to payloadSha256 when non-identity bytes were hashed"
                  },
                  "fetchedAt": {
                    "type": "string",
                    "format": "date-time",
                    "description": "ISO-8601 / RFC 3339 UTC timestamp of upstream data retrieval or generation"
                  },
                  "freshnessStatus": {
                    "type": "string",
                    "enum": ["fresh", "cached", "stale", "degraded"],
                    "description": "Data currency classification at receipt issuance"
                  },
                  "settledAmountAtomic": {
                    "type": "string",
                    "pattern": "^(0|[1-9][0-9]*)$",
                    "description": "Actual settled amount in atomic token units without leading zeros; \"0\" denotes zero-burn skipped settlement"
                  }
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

- Implementations MUST ensure canonicalization rules are applied consistently for signed metadata payloads (JCS when reconstructing JWS payloads, EIP-712 rules for EIP-712), while `payloadSha256` MUST always be computed over the raw emitted response body bytes without JSON re-serialization or canonicalization (§5.2.1).
- Servers supporting zero-burn skipped settlement (`settledAmountAtomic: "0"`) SHOULD record both the `payment-identifier` `id` and the underlying payment authorization key (such as `(network, asset, from, nonce)` until `validBefore` on EIP-3009, or the signed transaction across `recentBlockhash` expiry on SVM) as consumed-with-zero-settlement so unsettled authorizations cannot be settled on retry under a fresh `id` or across routes sharing `payTo` (§5.6). Verifiers auditing a `settledAmountAtomic: "0"` receipt offline SHOULD note that it attests to the server's skipped settlement at `issuedAt`; definitive non-settlement requires checking a finalized block after `validBefore` (or an on-chain cancellation) on EIP-3009, or checking after blockhash expiry when the signed `PaymentPayload` transaction is also presented on SVM (§5.5).
- Servers MUST NOT include the `signature` field in the payload being signed to avoid circularity.
- Servers should consider replay implications of long-lived signed offers; including `validUntil` can reduce risk.
- Receipts and offers are transferable artifacts; possession of a valid server signature is sufficient for verification. Transport-layer security (HTTPS) is essential.

**11. Privacy Considerations**

- Receipts are minimal by default — they omit transaction references to reduce correlation risk.
- Servers MAY include the optional `transaction` field when verifiability is more important than privacy for their use case.
- Offers reveal economic terms (amount, asset, payTo address).
- Attestations MAY include either offers, receipts, or both.
- Implementations SHOULD consider privacy implications when deciding which artifacts to include in public attestations.

**12. Version History**

| Version | Date       | Changes                                                        | Author     |
| ------- | ---------- | -------------------------------------------------------------- | ---------- |
| 0.6     | 2026-02-04 | Make EIP-712 chain-agnostic: chainId=1, payTo type=string.     | Alfred Tom |
| 0.5     | 2026-01-29 | First approved release.                                        | Alfred Tom |
| 0.4     | 2026-01-26 | Add acceptIndex as unsigned envelope field.                    | Alfred Tom |
| 0.3     | 2026-01-22 | Add validUntil for offer expiration. Move version to payload.  | Alfred Tom |
| 0.2     | 2026-01-20 | Move offers/receipt to extensions. Add network to receipt.     | Alfred Tom |
| 0.1     | 2025-12-22 | Initial extension draft.                                       | Alfred Tom |
