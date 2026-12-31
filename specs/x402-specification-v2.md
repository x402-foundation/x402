# X402 Protocol Specification

**Protocol Version**: 2

**Document Scope**

This specification defines the core x402 protocol for internet-native payments. It covers:

- **Protocol fundamentals**: Payment requirements format, payment payload structure, and core message schemas
- **Facilitator interface**: Standard APIs for payment verification and settlement
- **Payment schemes**: Extensible payment methods (including `exact`, `upto`, and `batch-settlement`; see `specs/schemes/`)
- **Security considerations**: Replay attack prevention and trust minimization

**Out of Scope**: This specification does not include:

- Transport-specific implementations (covered in transport specifications)
- Specific implementation patterns (covered in application notes)
- Framework-specific integrations
- Client-side budget management
- Session handling mechanisms

**Architecture**

x402 is made up of three core components:

1. **Types**: Core data structures (e.g., `PaymentRequirements`, `PaymentPayload`, `SettlementResponse`) that are independent of both transport mechanism and payment scheme
2. **Logic**: Payment formation and verification logic that depends on the payment scheme (e.g., exact, upto, batch-settlement) and network (e.g., evm, solana, etc.)
3. **Representation**: How payment data is transmitted and signaled, which depends on the transport mechanism (e.g., HTTP, MCP, A2A)

## 1. Overview

x402 is an open payment standard that enables clients to pay for external resources. The protocol defines standardized message formats and payment flows that can be implemented over various transport layers, providing a standardized mechanism for payments across different payment schemes, networks and transport layers.

This specification is based on the x402 protocol implementation and documentation available in the [x402 repository](https://github.com/x402-foundation/x402). It aims to provide a comprehensive and implementation-agnostic specification for the x402 protocol.

## 2. Core Payment Flow

The x402 protocol follows a standard request-response cycle with payment integration:

1. **Client Request**: Client makes a request to a resource server
2. **Payment Required Response**: If no valid payment is attached, the server responds with a payment required signal and payment requirements
3. **Payment Authorization Request**: Client submits a signed payment authorization in the subsequent request
4. **Settlement Response**: Server verifies the payment authorization and initiates blockchain settlement

This cycle describes the default `authorization` payment flow, in which the payment is verified before the resource executes and settled afterward. Schemes may declare other flows that settle before execution; see section 6.1 Payment Flow Models.

## 3. Protocol Components

The x402 protocol involves three primary components:

- **Resource Server**: A service that requires payment for access to protected resources (APIs, content, data, etc.)
- **Client**: Any application or agent that requests access to protected resources
- **Facilitator**: A service that handles payment verification and blockchain settlement

## 4. Response Types

The x402 protocol defines standard response types with specific semantics:

- **Success**: Request successful, payment verified and settled
- **Payment Required**: Payment required to access the resource
- **Invalid Request**: Invalid payment payload or payment requirements
- **Server Error**: Server error during payment processing

Transport-specific implementations map these response types to appropriate transport mechanisms (e.g., HTTP status codes, JSON-RPC error codes, etc.).

## 5. Types

This section defines the core data structures used in the x402 protocol. These are completely independent of both transport mechanism and payment scheme. All transports and schemes use these exact data structures, differing only in how they represent them (transport layer) and what validation/settlement logic they apply (scheme layer).

### 5.1 PaymentRequired Schema

### 5.1.1 JSON Payload

When a resource server requires payment, it responds with a payment required signal containing the `PaymentRequired` object. The transport defines where this object is carried. For HTTP, the canonical wire location is the base64-encoded `PAYMENT-REQUIRED` response header, see [HTTP Payment Required Signaling](./transports-v2/http.md#payment-required-signaling).

Example `PaymentRequired` object:

```json
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json",
    "serviceName": "Example Market Data",
    "tags": ["market-data", "finance"],
    "iconUrl": "https://api.example.com/icon.png"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:84532",
      "amount": "10000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 60,
      "extra": {
        "name": "USDC",
        "version": "2"
      }
    }
  ],
  "extensions": {}
}
```

### 5.1.2 Field Descriptions

The `PaymentRequired` schema contains the following fields:

| Field Name    | Type     | Required | Description                                                            |
| ------------- | -------- | -------- | ---------------------------------------------------------------------- |
| `x402Version` | `number` | Required | Protocol version identifier (must be 2)                                |
| `error`       | `string` | Optional | Human-readable error message explaining why payment is required        |
| `resource`    | `object` | Required | ResourceInfo object describing the protected resource                  |
| `accepts`     | `array`  | Required | Array of payment requirement objects defining acceptable payment methods |
| `extensions`  | `object` | Optional | Protocol extensions data                                               |

Each `PaymentRequirements` object in the `accepts` array contains:

| Field Name          | Type     | Required | Description                                                                                                               |
| ------------------- | -------- | -------- |---------------------------------------------------------------------------------------------------------------------------|
| `scheme`            | `string` | Required | Payment scheme identifier (e.g., "exact")                                                                                 |
| `network`           | `string` | Required | Blockchain network identifier in CAIP-2 format (e.g., "eip155:84532")                                                     |
| `amount`            | `string` | Required | Required payment amount in atomic token units                                                                             |
| `asset`             | `string` | Required | Token contract address or ISO 4217 currency code for fiat     |
| `payTo`             | `string` | Required | Recipient wallet address or role constant (e.g., "merchant")                                                              |
| `maxTimeoutSeconds` | `number` | Required | Maximum time allowed for payment completion                                                                               |
| `extra`             | `object` | Optional | Additional information. Reserved protocol keys: `assetTransferMethod`, `paymentFlow` (section 6.1); other keys are scheme-specific |

The `ResourceInfo` object contains:

| Field Name      | Type            | Required | Description                                                                                                          |
| --------------- | --------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `url`           | `string`        | Required | URL of the protected resource                                                                                        |
| `description`   | `string`        | Optional | Human-readable description of the resource                                                                           |
| `mimeType`      | `string`        | Optional | MIME type of the expected response                                                                                   |
| `serviceName`   | `string`        | Optional | Human-readable name of the service hosting the resource. Printable ASCII, max 32 characters.                         |
| `tags`          | `array[string]` | Optional | Topical tags for the service, used for discovery filtering. Max 5 entries; each printable ASCII, max 32 characters.  |
| `iconUrl`       | `string`        | Optional | Absolute `https`/`http` URL to an icon representing the service. Max 2048 characters.                               |

The `Extensions` object is a key-value map where each key is an extension identifier and each value follows a standardized structure:

| Field Name | Type     | Required | Description                                              |
| ---------- | -------- | -------- | -------------------------------------------------------- |
| `info`     | `object` | Required | Extension-specific data provided by the server           |
| `schema`   | `object` | Required | JSON Schema defining the expected structure of `info`    |

Extensions enable modular optional functionality beyond core payment mechanics. Servers advertise supported extensions in `PaymentRequired`, and clients echo them in `PaymentPayload`. The client must include at least the info received; it may append additional info but cannot delete or overwrite existing info.

### 5.2 PaymentPayload Schema

### 5.2.1 JSON Structure

The client includes payment authorization as JSON in the payment payload field:

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "eip155:84532",
    "amount": "10000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 60,
    "extra": {
      "name": "USDC",
      "version": "2"
    }
  },
  "payload": {
    "signature": "0x2d6a7588d6acca505cbf0d9a4a227e0c52c6c34008c8e8986a1283259764173608a2ce6496642e377d6da8dbbf5836e9bd15092f9ecab05ded3d6293af148b571c",
    "authorization": {
      "from": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
      "to": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "value": "10000",
      "validAfter": "1740672089",
      "validBefore": "1740672154",
      "nonce": "0xf3746613c2d920b5fdabc0856f2aeb2d4f88ee6037b8cc5d04a71a4462f13480"
    }
  },
  "extensions": {}
}
```

### 5.2.2 Field Descriptions

The `PaymentPayload` schema contains the following fields:

| Field Name    | Type     | Required | Description                                                         |
| ------------- | -------- | -------- | ------------------------------------------------------------------- |
| `x402Version` | `number` | Required | Protocol version identifier                                         |
| `resource`    | `object` | Optional | ResourceInfo object describing the resource being accessed          |
| `accepted`    | `object` | Required | PaymentRequirements object indicating the payment method chosen     |
| `payload`     | `object` | Required | Scheme-specific payment data                                        |
| `extensions`  | `object` | Optional | Protocol extensions data                                            |

The `accepted` field contains a `PaymentRequirements` object (see section 5.1.2).

The `payload` field contains scheme-specific data. For example, with exact EVM scheme, this includes:

| Field Name      | Type     | Required | Description                         |
| --------------- | -------- | -------- | ----------------------------------- |
| `signature`     | `string` | Required | EIP-712 signature for authorization |
| `authorization` | `object` | Required | EIP-3009 authorization parameters   |

The `Authorization` object contains the following fields:

| Field Name    | Type     | Required | Description                                     |
| ------------- | -------- | -------- | ----------------------------------------------- |
| `from`        | `string` | Required | Payer's wallet address                          |
| `to`          | `string` | Required | Recipient's wallet address                      |
| `value`       | `string` | Required | Payment amount in atomic units                  |
| `validAfter`  | `string` | Required | Unix timestamp when authorization becomes valid |
| `validBefore` | `string` | Required | Unix timestamp when authorization expires       |
| `nonce`       | `string` | Required | 32-byte random nonce to prevent replay attacks  |

### 5.3 SettlementResponse Schema

### 5.3.1 JSON Structure

After payment settlement, the server includes transaction details in the payment response field as JSON:

```json
{
  "success": true,
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "eip155:84532",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66"
}
```

### 5.3.2 Field Descriptions

The `SettleResponse` schema contains the following fields:

| Field Name    | Type      | Required | Description                                                           |
| ------------- | --------- | -------- | --------------------------------------------------------------------- |
| `success`     | `boolean` | Required | Indicates whether the payment settlement was successful               |
| `errorReason` | `string`  | Optional | Error reason if settlement failed (omitted if successful)             |
| `errorMessage` | `string`  | Optional | Human-readable explanation of `errorReason`                          |
| `payer`       | `string`  | Optional | Address of the payer's wallet                                         |
| `transaction` | `string`  | Required | Blockchain transaction hash (empty string if no transaction was broadcast; MUST be non-empty when `errorReason` is `settlement_pending` — see §9 Error Handling) |
| `network`     | `string`  | Required | Blockchain network identifier in CAIP-2 format                        |
| `amount`      | `string`  | Optional | The actual amount settled in atomic units (omitted if not applicable) |
| `extensions`  | `object`  | Optional | Protocol extensions data                                              |

### 5.4 VerifyResponse Schema


### 5.4.2 Field Descriptions

The `VerifyResponse` schema contains the following fields:

| Field Name      | Type      | Required | Description                                             |
| --------------- | --------- | -------- | ------------------------------------------------------- |
| `isValid`       | `boolean` | Required | Indicates whether the payment authorization is valid    |
| `invalidReason` | `string`  | Optional | Reason for invalidity (omitted if valid)                |
| `invalidMessage` | `string`  | Optional | Human-readable explanation of `invalidReason`           |
| `payer`         | `string`  | Optional | Address of the payer's wallet                           |
| `extensions`    | `object`  | Optional | Protocol extensions data                                |
| `extra`         | `object`  | Optional | Scheme-specific additional data                         |

Facilitators MAY expose extension outcomes separately from `extensions` as `extensionResponses` (populated from the transport sidechannel; never serialized to buyers). See section 7.2.1.
### 5.5 Settlement and Refusal Identity Invariant

Any artifact used to correlate a request across its settlement, refusal, replay-lookup, and challenge-quote paths — regardless of its name (`attempt_id`, `Idempotency-Key`, idempotency scope, or any scheme-specific field) — MUST be derived **once, at ingress**, from a single immutable snapshot of the request as received by the resource server or the payer, and MUST NOT be re-derived or partially re-derived downstream.

- The **ingress snapshot** is defined here rather than by the implementation. It MUST contain at least the decoded `method`, `path`, the canonical `query`, the decoded `body` (or a digest of it computed after decoding), and the resolved `payTo`, `asset`, `network`, `amount`, and `scheme`. A snapshot that omits any of these is not the snapshot this section requires, whatever the implementation calls it: the word "complete" cannot be satisfied by defining it as what was captured.

- Identity MUST be derived over these **named decoded fields**, and MUST NOT be derived over the transmitted bytes of the request or any encoding that varies between representations of the same request. The canonical form (the query/body canonicalization below) is what makes settle and refusal agree: two requests that differ only in representation-varying whitespace or encoding are the same attempt, whereas the *order* of repeated query keys is part of the canonical form and distinguishes attempts.

- Normalization MUST be applied to each of these members as specified — `network` in CAIP-2 canonical form, EVM addresses lowercased, timestamps in RFC 3339 `Z` form, `version` as decoded, and URLs not normalized. The set of members requiring normalization is fixed by this section, not by whether an implementation defined a normalizer for them. A missing normalization does not fail alone: a rule whose trigger depends on reading another member correctly inherits that member's correctness, so an unnormalized `network` can silently disable the address rule downstream of it.

- **Canonicalization of `query` and `body` (this is what "canonical" and "decoded" mean).** To make "the same attempt" deterministic across representations, the members entering the hash are canonicalized before hashing — never hashed as transmitted:
  - *Query.* The `query` is the raw request query string. Split it on `&` only into its ordered segments, discarding empty segments; `;` is not a separator. Split each segment at its first `=`; a segment without `=` is a name with no value. Percent-decode each name and value to octets per RFC 3986, without translating `+` to a space, then re-encode each octet outside the unreserved set as `%` followed by two uppercase hex digits. The canonical `query` is the pairs in their order of arrival, each written as `name=value`, or as `name` alone when it had no `=`, joined with `&`. Pairs MUST NOT be reordered, because a handler that reads the first value, the last value or the ordered list performs different work for differently ordered requests, and equal identity MUST NOT authorize reuse of a different operation's result. Within a value, a literal `+` is kept as `+` (RFC 3986), **not** translated to a space as HTML form decoding (`URLSearchParams`, Go `ParseQuery`, Python `parse_qs`) would; form-style space encoding is out of scope for the identity hash. An empty query string and an absent query are treated identically: both omit the `query` member from the hashed set (per the absent-member rule above), so one case covers both.
  - *Body decoding.* "Decoded" means the body of the paid request, as observed at ingress by the resource server or the payer rather than as carried in the facilitator API envelope, after its transport decodings are reversed: content-encoding (`gzip`, `deflate`, `br`, …) is decompressed, and the resulting bytes are decoded from the charset declared by `Content-Type` (UTF-8 if undeclared) to Unicode code points. The hash is taken over this decoded form, never over the transmitted bytes.
  - *Body digest.* The digest function is **SHA-256**. For JSON bodies, the decoded body is first canonicalized with **RFC 8785** (JSON Canonicalization Scheme — keys sorted, no insignificant whitespace) and the SHA-256 is taken over the resulting UTF-8 bytes. Non-JSON bodies are hashed over their decoded UTF-8 bytes. A JSON body with duplicate object keys is not I-JSON; rather than let a canonicalizer silently pick a winner and collapse two distinct bodies into one identity, such a body is hashed as its decoded UTF-8 bytes **without** RFC 8785 canonicalization (or rejected as malformed).

- An **absent** member MUST be omitted from the hashed set entirely and MUST NOT be emitted as `null`, empty string, or zero. Absence has two sources and both are covered: a member the request never carried, and a member whose name was destroyed before it was read, so that a value which exists is not reachable by the name the set expects.

- `/settle`, refusal handling ([§9 Error Handling](#9-error-handling)), replay-lookup, and challenge-quote responses all resolve the **same** artifact value. None of them re-reads the request or recomputes the digest **from request content that was not part of the ingress snapshot**. Re-invoking a pure scope function over the already-frozen ingress inputs is permitted and expected — that is a re-evaluation of a deterministic function, not a re-derivation. What the invariant forbids is identity derived from request content the ingress observer (the resource server or the payer) did not capture at ingress.

- A request whose `amount`, query, or body differs MUST produce a **different** artifact, established **at ingress** by comparing snapshots — not discovered later by comparing two downstream resolutions. A downstream divergence is not an acceptable observable: a second derivation producing a different value for one logical request is a violation, and any event that surfaces it is evidence of that violation rather than a permitted mode of operation. This is written as a prohibition because an obligation to *emit* on divergence is satisfied by never having anything to emit, once no path re-reads the request.

**Countersignature verification (MUST).** Where the artifact is countersigned by a counterparty, that counterparty **MUST** independently recompute the fingerprint from the bytes it observed, and **MUST** refuse to sign if the recomputed value differs from the ingress-derived value. This recomputation is a verification obligation, not a second derivation: it does not create a new identity for the interaction, and on mismatch the interaction **MUST NOT** settle.

Where the counterparty cannot perform the recomputation — because the bytes it needs were never observed, or because a member the comparison reads is absent — it **MUST NOT** sign either, and **MUST** report **which** of the two it is: refused because the values differ, or refused because the comparison could not be made. **Absence is not difference.** A clause that refuses only on mismatch is satisfied by a verifier that never compares, because the condition for refusal is never met; that is the failure this sentence exists to prevent. The two refusals are different facts about the world and MUST NOT be collapsed into one.

**Counterparty role.** The counterparty that countersigns is the party that observed the paid request directly — the resource server or the payer — never the facilitator. The facilitator's `/verify` and `/settle` requests carry no `body`, `method`, or `query`, so it can never hold the observed-bytes position this section assigns to the counterparty; a settlement response from the facilitator is not, and cannot be, the countersignature this rule describes.

**Signed-artifact references: three identifiers, not one.** This invariant constrains the derivation of an attempt's **own** identity, which MUST be derived from named decoded fields and MUST NOT be derived from wire bytes. The canonical form (query/body canonicalization) makes settle and refusal agree over representation-varying encodings, while the *order* of repeated query keys is part of the canonical form and distinguishes attempts.

Where an attempt refers to a separately signed artifact, the reference is **not** automatically a digest of the transmitted bytes. What a signature covers is decided by the artifact's own scheme, and it is not the same object for every scheme: a scheme that signs bytes covers the transmitted bytes, while a scheme that signs a structured message — EIP-712 typed fields together with their domain, for example — covers that message, which is unchanged by member order or whitespace. Three identifiers are therefore in play, and an implementation MUST NOT collapse them:

- **operation identity** — the attempt's own identifier, derived as above from named decoded fields;
- **captured-artifact digest** — a digest of the bytes as transmitted, which identifies one exact capture: two serializations of the same signed content give two different values;
- **signed-content identifier** — the identifier the scheme actually verifies, computed by that format's declared recipe.

A format MUST declare which of these its reference covers, and MUST declare the input and version of that identifier. A reference MUST NOT be required to be taken over the whole transmitted envelope, and MUST NOT be required to be taken over a canonicalized form. The two errors point in opposite directions: hashing the wire envelope verifies a different object than the one a typed-field scheme signed, and canonicalizing first verifies a different object than the one a byte-signing scheme signed. That is why one digest cannot serve all three.

A useful control: two differently serialized artifacts with identical signed content. Both MUST verify, their capture digests MUST differ, and the signed-content identifier MUST follow the declared recipe.

None of these is a second derivation of the attempt identity.

**Request layer vs. outcome layer.** The ingress snapshot covers **request content** — what the ingress observer (the resource server or the payer) observed when the paid request arrived. Outcome payloads produced later in the attempt (delivered measurements, readings, result digests) are carried as record content and are **not** folded into the identity artifact; an implementation MUST NOT extend identity derivation with values that did not exist at ingress. Metering data that resolves differently between full and partial delivery belongs to the outcome layer, so that the gap stays visible rather than being absorbed into a re-derived identity.

This invariant is independent of the artifact's name or mechanism. An implementation that already uses `Idempotency-Key` satisfies it by binding that key to the ingress snapshot; an implementation that uses `attempt_id` satisfies it the same way. The requirement is the *discipline* (derive once, resolve identically), not the introduction of a specific field.

**This section's place in the grounding stack.** The invariant and boundary set out here govern the identity-and-binding half of grounding — the part every grounding method must satisfy before a rating can point, verifiably, at the payment that grounds it. It is the coordination point on which the offer-and-receipt extension (#3827/#3830) and any later grounding method compose; the commitment format itself remains owned by those extensions. As the grounding work grows, this section is intended to be the stable base the rest of the stack is built on, so that new methods can be added without re-litigating the identity rule. We invite the spec owners to align their extensions here.

See [§10.1 Replay Attack Prevention](#101-replay-attack-prevention) for the required negative cases. The normative conformance vectors for this section are currently published at `holistis/agent-receipt-verify` — [`vectors/attempt-identity`](https://github.com/holistis/agent-receipt-verify/tree/main/vectors/attempt-identity), with a README stating what they cover and where they stop. They are referenced here as the **interim** home until a permanent location in this repository is agreed; a PR to vendor them into this repo is welcome. These vectors are hashed with SHA-256 over the RFC 8785 canonical form named in this section above; their maintenance and any new cases are tracked in #3958.


## 6. Payment Schemes (The Logic)

This section describes the payment schemes supported by the x402 protocol. Payment schemes define how payments are formed, validated, and settled on specific payment networks. Schemes are independent of the underlying transport mechanism.

Each scheme defines:

- How to construct the `payload` field within `PaymentPayload`
- Settlement and validation procedures
- Requirements in the `extra` field of `PaymentRequirements` (reserved protocol keys in section 6.1; remaining keys are scheme-specific)

Individual schemes and their per-network bindings — including `exact`, `upto`, `batch-settlement`, and `auth-capture` — are specified under [`specs/schemes/`](./schemes/).

### 6.1 Asset Transfer Methods and Payment Flow Models

An `assetTransferMethod` identifies **how** value is authorized or moved for a mechanism (a scheme on a specific network) — for example `eip3009` vs `permit2` on EVM `exact`, or `sequence` vs `ticketSequence` on XRPL `exact`. Allowed `assetTransferMethod` string values are mechanism-defined; this protocol reserves the key name, not a global ATM vocabulary. Mechanisms MAY reuse the same ATM string across networks when semantics align. `extra.assetTransferMethod` and `extra.paymentFlow` are protocol-reserved keys in `PaymentRequirements.extra`: clients and servers MUST interpret them as defined here rather than as opaque scheme-private fields.

Schemes differ not only in how a payment is formed and validated, but in **when** settlement occurs relative to resource execution. A mechanism declares supported payment flows **per `assetTransferMethod`**, each with a default flow, plus a scheme-level default `assetTransferMethod` used when `extra.assetTransferMethod` is omitted. The resolved flow determines which of the facilitator's read-only `/verify` (section 7.1) and state-committing `/settle` (section 7.2) run, and in what order, around the resource server's execution of the protected request. A flow's ordering MAY omit `/verify` (see `upfront` and `escrow` below).

Omitting `extra.assetTransferMethod` or `extra.paymentFlow` means the mechanism default when resolving. When the resolved payment flow is not `authorization`, `PaymentRequired` `accepts[].extra.paymentFlow` MUST be present so clients can reason about pre-handler fund commitment without scheme-specific knowledge (for example, distinguishing an SVM upto `escrow` default from an EVM upto `authorization` default). `authorization` MAY be omitted or explicit. Resource servers MUST reject unsupported `assetTransferMethod` / payment flow combinations. Clients MUST NOT construct a payment for an `assetTransferMethod` they do not implement or a `paymentFlow` they do not recognize, and SHOULD skip such `accepts[]` entries when selecting. When a resource offers both `authorization` (post-handler settlement) and a pre-handler-settlement flow (`upfront` or `escrow`) for the same request, clients SHOULD prefer `authorization`.

The following flows are defined:

| Flow                  | Ordering                                        | Description                                                                                                                              |
| --------------------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `authorization` (default) | verify → resource → settle → respond        | Read-only verify before the resource executes; funds move only after it completes successfully. |
| `upfront`             | settle → resource → respond                     | Payment is durably committed before the resource executes, giving the server finality first. Facilitator `/verify` is not part of this ordering; validity is established by settle. Required by networks with no pull-settlement primitive. |
| `escrow`              | settle → resource → settle → respond            | A first settle commits a deposit or ceiling, the resource executes, and a second settle records the final charge. Facilitator `/verify` is not part of this ordering; the first settle is the pre-resource check. |

Invariant: at least one check — a verify or settle before the resource — MUST run before the resource executes. The resource never executes with nothing checked.

## 7. Facilitator Interface

The facilitator provides HTTP REST APIs for payment verification and settlement. This allows resource servers to delegate blockchain operations to trusted third parties or host the endpoints themselves. Note that while the core x402 protocol is transport-agnostic, facilitator APIs are currently standardized as HTTP endpoints.

### 7.1 POST /verify

Verifies a payment authorization without executing the transaction on the blockchain. `/verify` is **read-only**: it validates payment state but MUST NOT commit payment state or write onchain state. Resource servers invoke `/verify` only when the resolved payment flow's ordering includes it (section 6.1); `upfront` and `escrow` omit it.

**Request (Exact Scheme):**

```json
{
  "x402Version": 2,
  "paymentPayload": {
    /* PaymentPayload schema */
  },
  "paymentRequirements": {
    /* PaymentRequirements schema */
  }
}
```

Example with actual data:

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "resource": {
      "url": "https://api.example.com/premium-data",
      "description": "Access to premium market data",
      "mimeType": "application/json"
    },
    "accepted": {
      "scheme": "exact",
      "network": "eip155:84532",
      "amount": "10000",
      "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 60,
      "extra": {
        "name": "USDC",
        "version": "2"
      }
    },
    "payload": {
      "signature": "0x...",
      "authorization": {
        "from": "0x...",
        "to": "0x...",
        "value": "10000",
        "validAfter": "1740672089",
        "validBefore": "1740672154",
        "nonce": "0x..."
      }
    }
  },
  "paymentRequirements": {
    "scheme": "exact",
    "network": "eip155:84532",
    "amount": "10000",
    "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 60,
    "extra": {
      "name": "USDC",
      "version": "2"
    }
  }
}
```

**Successful Response:**

```json
{
  "isValid": true,
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66"
}
```

**Error Response:**

```json
{
  "isValid": false,
  "invalidReason": "insufficient_funds",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66"
}
```

### 7.2 POST /settle

Durably commits payment state for the request — establishing finality from the resource server's perspective — typically by updating a network ledger (for example, broadcasting a transaction). Commitment need not be an onchain write: for client-prepaid methods, settle MAY bind a payment proof to the request (for example, consuming a challenge or marking a transaction as used) after read-only observation of ledger or backend state. A settle need not be the final charge: it MAY establish an escrow, record a charge, or transfer funds, depending on the scheme and payment flow (see section 6.1 Payment Flow Models).

**Request:** Same structure as `/verify` endpoint (contains `paymentPayload` and `paymentRequirements`).

> **Note**: While the request structure is identical, some payment schemes may assign different semantics to fields at settlement time versus verification time. For example, in the `upto` scheme, the `amount` field in `paymentRequirements` represents the maximum authorized amount at verification time, but the actual amount to settle at settlement time. See individual scheme specifications for details.

> **Note**: `/settle` MAY be invoked more than once for a single payment (for example, the `escrow` flow settles a deposit before the resource executes and the final charge after). A scheme defining multiple settles MUST specify how the facilitator distinguishes them from payload content. Because the client typically signs a single payload, that distinction is usually server-led (for example, a scheme-specific `step` field), though a facilitator MAY instead infer the step from network-ledger state.
> **Note**: Every settle, refusal, and replay-lookup for a request MUST resolve the same identity artifact derived once at ingress (see [§5.5 Settlement and Refusal Identity Invariant](#55-settlement-and-refusal-identity-invariant)). Distinct settles of one payment (for example, the `escrow` deposit versus the final charge) are distinguished by payload content or ledger state per the rule above — not by re-deriving identity from a different request snapshot mid-attempt.


**Successful Response:**

```json
{
  "success": true,
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
  "network": "eip155:84532"
}
```

**Error Response:**

```json
{
  "success": false,
  "errorReason": "insufficient_funds",
  "payer": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
  "transaction": "",
  "network": "eip155:84532"
}
```

### 7.2.1 Extension Responses Sidechannel

Facilitators MAY communicate extension-specific processing outcomes on verify and settle responses through a transport-specific sidechannel that is **not** part of the JSON response body and **not** forwarded to buyers.

On HTTP, the sidechannel is the `EXTENSION-RESPONSES` header:

| Property | Value |
| -------- | ----- |
| Header name | `EXTENSION-RESPONSES` |
| Header value | Base64-encoded JSON object keyed by extension name |

Each key holds the extension's outcome object. Extension specs define the payload shape under their key (for example, `bazaar` in `specs/extensions/bazaar.md`).

### 7.3 GET /supported

Returns the list of payment schemes, networks, and extensions supported by the facilitator.

**Response:**

```json
{
  "kinds": [
    {
      "x402Version": 2,
      "scheme": "exact",
      "network": "eip155:84532"
    },
    {
      "x402Version": 2,
      "scheme": "exact",
      "network": "eip155:8453"
    },
    {
      "x402Version": 2,
      "scheme": "exact",
      "network": "eip155:43113"
    },
    {
      "x402Version": 2,
      "scheme": "exact",
      "network": "eip155:43114"
    }
  ],
  "extensions": [],
  "signers": {
    "eip155:*": ["0x1234567890abcdef1234567890abcdef12345678"],
    "solana:*": ["CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5"]
  }
}
```

### 7.3.1 SupportedResponse Fields

| Field Name   | Type     | Required | Description                                                              |
| ------------ | -------- | -------- | ------------------------------------------------------------------------ |
| `kinds`      | `array`  | Required | Array of supported payment kind objects                                       |
| `extensions` | `array`  | Required | Array of extension identifiers the facilitator has implemented                |
| `signers`    | `object` | Required | Map of CAIP-2 patterns (e.g., `eip155:*`) to public signer addresses          |

Each `SupportedKind` object in the `kinds` array contains:

| Field Name    | Type     | Required | Description                                                |
| ------------- | -------- | -------- | ---------------------------------------------------------- |
| `x402Version` | `number` | Required | Protocol version supported (2 for v2)                      |
| `scheme`      | `string` | Required | Payment scheme identifier (e.g., "exact")                  |
| `network`     | `string` | Required | Blockchain network identifier in CAIP-2 format             |
| `extra`       | `object` | Optional | Additional scheme-specific configuration                   |

## 8. Discovery API

The x402 protocol includes a discovery mechanism that allows clients to find and explore available x402-enabled resources. This enables the creation of marketplaces (known as "Bazaars") where users can discover and access monetized APIs and digital services.

Discovery is currently implemented as HTTP REST APIs, though the discovered resources may use any x402-supported transport.

### 8.1 GET /discovery/resources

List discoverable x402 resources from the Bazaar.

**Request Parameters:**

| Parameter | Type     | Required | Description                                 | Default |
| --------- | -------- | -------- | ------------------------------------------- | ------- |
| `type`    | `string` | Optional | Filter by resource type (e.g., "http")      | -       |
| `payTo`   | `string` | Optional | Filter by payment recipient address          | -       |
| `scheme`  | `string` | Optional | Filter by payment scheme (e.g., "exact")    | -       |
| `network` | `string` | Optional | Filter by payment network (e.g., "eip155:8453") | -   |
| `extensions` | `string` | Optional | Filter by extension key present on each resource | -       |
| `limit`   | `number` | Optional | Maximum number of results to return (1-100) | 20      |
| `offset`  | `number` | Optional | Number of results to skip for pagination    | 0       |

**Response:**

```json
{
  "x402Version": 2,
  "items": [
    {
      "resource": "https://api.example.com/premium-data",
      "type": "http",
      "x402Version": 2,
      "accepts": [
        {
          "scheme": "exact",
          "network": "eip155:84532",
          "amount": "10000",
          "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
          "maxTimeoutSeconds": 60,
          "extra": {
            "name": "USDC",
            "version": "2"
          }
        }
      ],
      "lastUpdated": "2025-08-09T01:07:04.005Z"
    }
  ],
  "pagination": {
    "limit": 10,
    "offset": 0,
    "total": 1
  }
}
```

### 8.2 GET /discovery/search

Search semantics and response shape are defined in the Bazaar extension specification at
`specs/extensions/bazaar.md`, since this endpoint is extension-specific behavior.

### 8.3 Discovered Resource Fields

| Field Name    | Type     | Required | Description                                                     |
| ------------- | -------- | -------- | --------------------------------------------------------------- |
| `resource`    | `string` | Required | The resource URL or identifier being monetized                  |
| `type`        | `string` | Required | Resource type (currently "http" for HTTP endpoints)             |
| `x402Version` | `number` | Required | Protocol version supported by the resource                      |
| `accepts`     | `array`  | Required | Array of PaymentRequirements objects specifying payment methods |
| `lastUpdated` | `string` | Required | ISO 8601 timestamp of when the resource was last updated        |
| `extensions`  | `object` | Optional | Additional extension payloads associated with this discovered resource |

### 8.4 Bazaar Concept

The Bazaar is a marketplace ecosystem where x402-enabled resources can be discovered and accessed. Key features:

- **Resource Discovery**: Find APIs and services by category, provider, or payment requirements
- **Payment Transparency**: View pricing and payment methods upfront
- **Provider Information**: Learn about service providers and their offerings
- **Dynamic Updates**: Resources can be added, updated, or removed dynamically

### 8.5 Example Usage

```bash
# List financial data APIs
GET /discovery/resources?type=http&limit=10

# Search for weather APIs
GET /discovery/search?query=weather+APIs&type=http&limit=5

# Continue a paginated search (when server supports it)
GET /discovery/search?query=financial+data&limit=10&cursor=eyJwYWdlIjoyfQ==
```

## 9. Error Handling

The x402 protocol defines standard error codes that may be returned by facilitators or resource servers. These error codes help clients understand why a payment failed and take appropriate action.

The optional `invalidMessage` and `errorMessage` fields provide human-readable diagnostics for logs and operators. Their text is free-form and may change across facilitators or releases. When matching specific error conditions, clients MUST use the corresponding `invalidReason` or `errorReason` code and MUST NOT rely on message text.

- **`insufficient_funds`**: Client does not have enough tokens to complete the payment
- **`invalid_exact_evm_payload_authorization_valid_after`**: Payment authorization is not yet valid (before validAfter timestamp)
- **`invalid_exact_evm_payload_authorization_valid_before`**: Payment authorization has expired (after validBefore timestamp)
- **`invalid_exact_evm_payload_authorization_value_mismatch`**: Payment amount does not exactly match the required amount
- **`invalid_exact_evm_payload_signature`**: Payment authorization signature is invalid or improperly signed
- **`invalid_exact_evm_payload_recipient_mismatch`**: Recipient address does not match payment requirements
- **`invalid_exact_evm_facilitator_insufficient_balance`**: The facilitator's own native balance cannot cover the gas for the settlement transaction. The payment itself is valid. Clients SHOULD NOT re-sign the payment; retrying later or using another facilitator may succeed.
- **`invalid_network`**: Specified blockchain network is not supported
- **`invalid_payload`**: Payment payload is malformed or contains invalid data
- **`invalid_payment_requirements`**: Payment requirements object is invalid or malformed
- **`invalid_scheme`**: Specified payment scheme is not supported
- **`unsupported_scheme`**: Payment scheme is not supported by the facilitator
- **`invalid_x402_version`**: Protocol version is not supported
- **`invalid_transaction_state`**: Blockchain transaction failed or was rejected
- **`unexpected_verify_error`**: Unexpected error occurred during payment verification
- **`unexpected_settle_error`**: Unexpected error occurred during payment settlement
- **`settlement_pending`**: The settlement transaction was broadcast but its confirmation could not be established (e.g. a node/RPC error or timeout while waiting for the receipt). Facilitators MAY return this **non-terminal** code — the transaction may still confirm on chain. A `SettleResponse` with this `errorReason` MUST carry a non-empty `transaction` (the broadcast hash) and `network` so the caller can reconcile on chain before deciding whether to retry.

## 10. Security Considerations

### 10.1 Replay Attack Prevention

The x402 protocol implements multiple layers of protection against replay attacks:

- **EIP-3009 Nonce**: Each authorization includes a unique 32-byte nonce to prevent replay attacks
- **Blockchain Protection**: EIP-3009 contracts inherently prevent nonce reuse at the smart contract level
- **Time Constraints**: Authorizations have explicit valid time windows to limit their lifetime
- **Signature Verification**: All authorizations are cryptographically signed by the payer
- **Ingress Identity Binding**: The artifact used to correlate replays, settles, and refusals ([§5.5 Settlement and Refusal Identity Invariant](#55-settlement-and-refusal-identity-invariant)) is derived once at ingress from the full request snapshot. Replays, settles, and refusals of the same logical request resolve the same artifact; a request whose query or body differs between paths is treated as a distinct request rather than a replay of the original.

### 10.2 Authentication Integration

The protocol supports integration with authentication systems (e.g., Sign-In with Ethereum - SIWE) to enable authenticated pricing models where verified users receive discounted rates or special access terms.

## 11. Implementation Notes

### 11.1 Network Identifiers

Networks in x402 v2 use CAIP-2 (Chain Agnostic Improvement Proposal) format: `namespace:reference`.

**Format:** `{namespace}:{reference}` (e.g., `eip155:8453` for Base mainnet)

Non-blockchain networks are encouraged to follow the CAIP-2 format (e.g., `ach:us`, `sepa:eu`).

Both EVM and Solana networks are supported by the reference implementations, e.g.:

- **`eip155:84532`**: Base Sepolia testnet
- **`eip155:8453`**: Base mainnet
- **`eip155:43113`**: Avalanche Fuji testnet
- **`eip155:43114`**: Avalanche mainnet
- **`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`**: Solana mainnet
- **`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`**: Solana devnet

### 11.2 Supported Assets

Token support varies by network:

**EVM Networks:**
- ERC-20 tokens implementing EIP-3009 (Transfer with Authorization)
- Example: USDC

**Solana:**
- Any SPL token
- Token2022 program tokens

Token availability depends on facilitator service capabilities and network-specific deployments.

## 12. Use Cases and Applications

The x402 protocol enables diverse monetization scenarios across the internet. While the core protocol is HTTP-native and chain-agnostic, specific implementations can vary based on use case requirements.

### 12.1 AI Agent Integration

AI agents can use x402 to autonomously pay for resources and services. The protocol supports:

- **Automatic payment handling** for resource access
- **Resource discovery** through facilitator services
- **Budget management** and spending controls (implementation-specific)
- **Correlation tracking** for operation grouping (implementation-specific)
- **Multi-transport support** allowing agents to work across HTTP APIs, MCP tools, and other protocol layers

### 12.2 Human User Applications

Applications can implement x402 for:

- **Session-based access** (time-limited subscriptions)
- **Pay-per-use content** (articles, videos, downloads, tools)
- **Resource monetization** with per-call pricing
- **Authentication-based pricing** (discounted rates for verified users)
- **Cross-protocol payments** supporting web, desktop, and AI applications

### 12.3 Transport Support

x402 integrates across multiple transport layers:

- **HTTP**: Web APIs, REST services, server frameworks (Express.js, FastAPI, Next.js, etc.)
- **MCP (Model Context Protocol)**: AI agent tools and resources
- **A2A (Agent-to-Agent Protocol)**: Direct agent-to-agent payments
- **Custom Protocols**: Any request-response based system can implement x402 payment flows

### 12.4 Server Frameworks

x402 integrates with popular frameworks:

- **Express.js**: `paymentMiddleware()` middleware (`@x402/express`)
- **FastAPI/Flask**: Framework-specific middleware
- **Hono**: Edge runtime support
- **Next.js**: Fullstack integration
- **ai/agents**: AI agent and MCP frameworks

### 12.5 Client Libraries

Clients across different transports can be enhanced with x402 payment capabilities:

- **HTTP clients**: axios/fetch (browser), httpx/requests (Python), curl (CLI)
- **MCP clients**: ai/agents MCP Clients
- **A2A**: x402_a2a (python)
- **Custom integrations**: Application-specific payment handling

### 12.6 Advanced Patterns

The protocol enables sophisticated monetization strategies:

- **Dynamic pricing** based on user authentication or usage patterns
- **Session management** for time-based access control
- **Batch payments** for multiple resource access
- **Subscription models** built on micropayments

_Note: Implementation details for specific patterns (such as budget management, correlation tracking, or session handling) are available in application notes and implementation guides. Transport-specific implementation details are covered in the transport specification documents._

---

## Version History

| Version | Date        | Changes                                                           | Author                    |
| ------- | ----------- | ----------------------------------------------------------------- | ------------------------- |
| v2.0    | 2025-12-9   | Protocol v2: CAIP-2 networks, restructured PaymentPayload/Required, ResourceInfo separation, extensions support | x402 team |
| v0.2    | 2025-10-3   | Transport-agnostic redesign                                       | Ethan Niser               |
| v0.1    | 2025-8-29   | Initial draft                                                     | [derived from repository] |
