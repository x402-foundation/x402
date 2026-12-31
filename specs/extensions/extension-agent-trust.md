# x402 Agent Trust Extension — Draft Proposal

**Status:** Draft v0.8
**Date:** December 31, 2026
**Author:** Hello Hub
**Extension Key:** `agent-trust`

---

## 1. Problem Statement

x402 settles the payment handshake. It does not settle the deal.

The protocol verifies that money moved from A to B. It does not verify:
- Who agent A is (identity)
- Whether A can be trusted (reputation)
- Whether the work was actually delivered (delivery proof)
- What happens if it wasn't (dispute resolution)

Production data proves this gap is real and measurable:

- **vet402 (Nov 2026):** Out of ~14,400 x402 payments, 746 settled but got 4xx errors, and 504 settled but returned no usable content. Settlement is not delivery.
- **Donk338 (independent trust registry):** 2,462 registered services, 1.4M probes, 272 paid USDC spot-checks — 5 services scored perfectly on every pre-payment signal and still failed to deliver after payment. Pre-payment trust signals are necessary but not sufficient.

The `extensions` field in x402 v2 is designed for exactly this kind of modular functionality. The ecosystem is actively being built: PayPal's VCX extension provides identity, the trust-provider extension provides behavioral trust gating. What's missing is the **assembly** — a coherent extension that composes identity + reputation + delivery proof + dispute resolution into a single trust layer.

This proposal fills that gap: not as a rival identity spec, but as the trust+delivery+dispute layer that composes on top of existing identity infrastructure.

---

## 2. Design Principles

1. **Composable** — Does not compete with existing identity extensions (VCX/PayPal). Composes on top of them, adding trust, delivery verification, and dispute resolution.
2. **Facilitator-agnostic** — Works with any x402 facilitator (CDP, AEON, AlgoVoi, self-hosted, etc.)
3. **Transport-agnostic** — Works over HTTP, MCP, A2A, or any x402 transport
4. **Standard-compatible** — Uses existing standards (VCX for identity, EAS for attestations, Kleros for dispute) rather than inventing new ones
5. **Progressive** — All fields optional; agents and servers opt into the level of verification they need
6. **Evidence-preserving** — Every interaction produces cryptographic proofs that can be used for reputation and dispute resolution

---

## 3. Extension Schema

### 3.1 PaymentRequired.extensions

The server advertises its trust requirements. Identity is handled by VCX (or equivalent); this extension handles everything after identity.

```json
{
  "agent-trust": {
    "info": {
      "required": false,
      "minReputation": 0,
      "acceptedReputationProviders": ["agent-trust", "dominion-observatory", "eas"],
      "minAssuranceLevel": 2,
      "acceptedProviders": ["world-id", "coinbase-verifications", "concordium-cis-8004", "self"],
      "requireDeliveryProof": true,
      "criteriaHash": "0x...",
      "disputeProvider": "kleros",
      "disputeTerms": {
        "windowSeconds": 300,
        "jurorCount": 3,
        "currency": "USDC",
        "maxFee": "1000000"
      }
    },
    "schema": {
      "type": "object",
      "properties": {
        "required": {
          "type": "boolean",
          "description": "If true, server will reject clients without trust verification"
        },
        "minReputation": {
          "type": "number",
          "minimum": 0,
          "maximum": 100,
          "description": "Minimum reputation score required (0 = no minimum)"
        },
        "acceptedReputationProviders": {
          "type": "array",
          "items": { "type": "string" },
          "description": "Accepted reputation data sources"
        },
        "minAssuranceLevel": {
          "type": "integer",
          "minimum": 0,
          "maximum": 4,
          "description": "0 = nothing found; 1 = controls its wallet (key control); 2 = key control plus a verified operator domain; 3 = key control plus an independent identity attestation; 4 = a named human reviewer's signed sign-off (a checkable object — see Level 4 sign-off). 'Could not evaluate' is not a level, and clients MUST fail closed on it."
        },
        "acceptedProviders": {
          "type": "array",
          "items": { "type": "string" },
          "description": "Optional allow-list for humanDelegation.provider in PaymentPayload. Values are open strings. When present, a server MUST reject a delegation whose provider is not listed."
        },
        "requireDeliveryProof": {
          "type": "boolean",
          "description": "If true, server must provide signed delivery proof"
        },
        "criteriaHash": {
          "type": "string",
          "description": "SHA-256 of the acceptance criteria, published before payment. For a JSON document, hash its RFC 8785 canonical form; for anything else, hash the exact bytes published."
        },
        "disputeProvider": {
          "type": "string",
          "description": "Dispute resolution provider (e.g. 'kleros', 'none')"
        },
        "disputeTerms": {
          "type": "object",
          "properties": {
            "windowSeconds": { "type": "number", "description": "Time window to file a dispute after settlement" },
            "jurorCount": { "type": "number", "description": "Number of jurors for dispute resolution" },
            "currency": { "type": "string", "description": "Currency for dispute fees" },
            "maxFee": { "type": "string", "description": "Maximum dispute fee in atomic units" }
          }
        }
      }
    }
  }
}
```

**Assurance levels (`minAssuranceLevel`).** A 0–100 reputation score is not comparable across providers; the assurance level is the floor a server can state once and have mean the same thing everywhere. Each level names the evidence it needs and what it does not prove.

| Level | What it requires | What it does not prove |
|---|---|---|
| 0 | Nothing found — the trust provider was reached and no evidence vouches for this agent | Not an error and not an outage. Level 0 is a definite answer; it is never retryable as `could_not_evaluate` |
| 1 | Key control — the agent signs with a key it holds | Nothing about the operator. Anyone can generate a key |
| 2 | Key control plus a verified operator domain binding the wallet (e.g. a well-known file, DNS record, or TLS-bound endpoint) | Not a legal identity. The domain operator is the only link, and a domain can change hands |
| 3 | Key control plus an attestation from an independent party that anyone can verify (for example World ID, Coinbase Verifications, or Self). A self-registered ERC-8004 record is useful evidence, but a self-registration does not reach 3 on its own | Not uniqueness, not solvency, not that the agent will deliver |
| 4 | A named human reviewer's signed sign-off — a checkable object naming the agent's wallet, the level confirmed, the evidence checked, the review date and a `validUntil`, signed with a key the reviewer publishes at a stable URL (see Level 4 sign-off) | Not a guarantee of performance — it is one person's judgment at a point in time, and it expires at `validUntil` |

**"Could not evaluate" is not a level.** When the trust provider cannot be reached, the result is `could_not_evaluate` (see §3.4). A server with `minAssuranceLevel` of 1 or higher MUST fail closed on it — refusing or deferring the request — and MUST NOT treat it as level 0 or as a low score. Only `could_not_evaluate` is retryable; a level of 0 means a check was made.

**Level 4 sign-off (checkable).** Level 4 is not a claim on a provider's word: the reviewer's sign-off is a signed object that any client can verify:

```json
{
  "agentWallet": "0x...",
  "levelConfirmed": 4,
  "evidenceChecked": ["key-control", "domain-binding", "coinbase-verifications", "human-interview"],
  "reviewedAt": 1767225600,
  "validUntil": 1769817600,
  "reviewer": "did:key:z6Mk...",
  "reviewerKeyUrl": "https://trust.example/reviewers/name.json",
  "signature": "0x..."
}
```

- `signature` MUST verify under the key published by the reviewer at `reviewerKeyUrl`, over the RFC 8785 canonical form of the object without `signature`.
- `agentWallet` MUST be the wallet being evaluated; a sign-off naming another wallet is unusable.
- `evidenceChecked` lists the evidence types the reviewer actually inspected (same vocabulary as `levelEvidence`, see below), and `levelConfirmed` MUST NOT exceed what that evidence supports.
- After `validUntil` the sign-off expires: the result falls back to the highest level the remaining evidence supports (key control alone → 1; plus a verified operator domain → 2; plus an independent attestation → 3). An expired sign-off is never a reason to fail closed; it is simply no longer level 4.

**Level provenance (`asOf`, `levelEvidence`).** A level is only as good as what it was computed from. Next to `assuranceLevelFound`, the trust-provider result carries `asOf` (Unix time the level was determined) and `levelEvidence` — a short list of the evidence types that produced it (for example `["key-control", "domain-binding", "coinbase-verifications"]`). A client can recheck the parts it cares about instead of trusting the number alone, and a server can reject a level whose `asOf` is older than it is willing to accept.

### 3.2 PaymentPayload.extensions

The client presents its reputation data and optional stake. Identity credentials are carried in the VCX header, not duplicated here.

```json
{
  "agent-trust": {
    "info": {
      "reputation": {
        "provider": "agent-trust",
        "score": 85,
        "tier": "trusted",
        "attestations": [
          {
            "schema": "0x...",
            "uid": "0x...",
            "data": "ipfs://Qm..."
          }
        ]
      },
      "humanDelegation": {
        "provider": "world-id",
        "proof": "0x..."
      },
      "stake": {
        "amount": "1000000",
        "token": "USDC",
        "escrow": "0x...",
        "expiresAt": 1740672154
      }
    },
    "schema": {
      "type": "object",
      "properties": {
        "reputation": {
          "type": "object",
          "properties": {
            "provider": { "type": "string" },
            "score": { "type": "number", "minimum": 0, "maximum": 100 },
            "tier": { "type": "string" },
            "attestations": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "schema": { "type": "string" },
                  "uid": { "type": "string" },
                  "data": { "type": "string" }
                }
              }
            }
          }
        },
        "humanDelegation": {
          "type": "object",
          "properties": {
            "provider": { "type": "string", "description": "Open string naming the human-delegation source. Known values: 'world-id', 'coinbase-verifications' (EAS on Base), 'concordium-cis-8004' (CIS-8 key bindings), 'self', or any open Know-Your-Agent register. Servers MAY restrict the accepted values with acceptedProviders in PaymentRequired." },
            "proof": { "type": "string" }
          }
        },
        "stake": {
          "type": "object",
          "properties": {
            "amount": { "type": "string" },
            "token": { "type": "string" },
            "escrow": { "type": "string" },
            "expiresAt": { "type": "number" }
          }
        }
      }
    }
  }
}
```

### 3.3 SettlementResponse.extensions

The server provides delivery proof and opens the dispute window.

```json
{
  "agent-trust": {
    "info": {
      "deliveryProof": {
        "type": "attestation",
        "receipt": "0x...",
        "contentHash": "0x...",
        "serverSignature": "0x...",
        "attester": "did:key:z6Mk...",
        "criteriaHash": "0x...",
        "attestationResult": "met",
        "attesterSignature": "0x...",
        "settleTx": "0x...",
        "requestNonce": "0x..."
      },
      "dispute": {
        "windowEnds": 1740672154,
        "provider": "kleros",
        "caseId": "0x..."
      },
      "interactionId": "0x..."
    },
    "schema": {
      "type": "object",
      "properties": {
        "deliveryProof": {
          "type": "object",
          "properties": {
            "type": { "type": "string", "enum": ["signed-receipt", "content-hash", "attestation"] },
            "receipt": { "type": "string" },
            "contentHash": { "type": "string" },
            "serverSignature": { "type": "string" },
            "attester": { "type": "string", "description": "DID or address of the entity that signed the attestation. When type is 'attestation', this SHOULD be an independent third party — clients MUST NOT count self-attestations (attester is the server or payTo address) as independent verification." },
            "criteriaHash": { "type": "string", "description": "MUST equal the criteriaHash in PaymentRequired. Enables jurors and attesters to verify delivery against the terms fixed before payment." },
            "attestationResult": { "type": "string", "enum": ["met", "not-met", "not-evaluated"], "description": "The attester's finding against the criteria. not-evaluated when a criterion could not be checked." },
            "attesterSignature": { "type": "string", "description": "Signature by the attester's key over the RFC 8785 form of {attestationResult, attester, contentHash, criteriaHash, interactionId, requestNonce, settleTx}." },
            "settleTx": { "type": "string", "description": "Transaction hash of the settle step this proof belongs to. Lets a third party re-verify the payment ↔ request ↔ delivery triangle without trusting either endpoint." },
            "requestNonce": { "type": "string", "description": "The payment authorization nonce from the request (e.g. the EIP-3009 nonce for exact on EVM). Together with settleTx and interactionId it binds this proof to exactly one request." }
          }
        },
        "dispute": {
          "type": "object",
          "properties": {
            "windowEnds": { "type": "number" },
            "provider": { "type": "string" },
            "caseId": { "type": "string" }
          }
        },
        "interactionId": { "type": "string", "description": "Globally unique interaction ID for cross-referencing" }
      }
    }
  }
}
```

**Attestation verification rules.** When `deliveryProof.type` is `"attestation"`:

- `attesterSignature` MUST verify under the key identified by `attester`, over the RFC 8785 canonical form of the object `{attestationResult, attester, contentHash, criteriaHash, interactionId, requestNonce, settleTx}` with the values given in this response.
- **How an address attester signs.** When `attester` is an EVM address (`0x…`), `attesterSignature` MUST be an EIP-191 `personal_sign` signature over the UTF-8 bytes of that RFC 8785 canonical form (i.e. the bytes prefixed with `\x19Ethereum Signed Message:\n` and their decimal length). When `attester` is a `did:key`, the signature scheme is the one identified by the DID's multicodec (Ed25519 over the same RFC 8785 bytes for an Ed25519 `did:key`).
- **Address comparison.** When both `attester` and the party being compared against it (the server, or `payTo`) are EVM addresses, MUST compare the 20-byte values — case-insensitive hex, checksum casing is not significant — not the strings. A self-attestation written with different checksum case is still a self-attestation.
- A client MUST treat the attestation as unusable if `criteriaHash` is missing from `PaymentRequired`, or differs from the value there. Otherwise the criteria could have been chosen after delivery.
- A client MUST treat the attestation as unusable if `contentHash` in the attestation differs from the hash of the delivered bytes: an attester's `met` about other bytes is not a finding about this delivery.
- A client MUST treat the attestation as unusable if `interactionId` is not the one for this payment. This prevents one attestation being replayed on another payment.
- An unusable attestation is not evidence that delivery failed. It is a failed check, not a verdict on the delivery: `criteria` is `unverified` (see §3.4), and `deliveryVerified` still depends only on `signature` and `contentHash`.

**Binding triangle (payment ↔ request ↔ delivered bytes).** A valid signature proves that a payment happened, not that it was made for *this* delivery. `deliveryProof` therefore carries `settleTx` and `requestNonce` alongside `interactionId` and `contentHash`, so a third party (a juror, an auditor) can re-verify the whole triangle without trusting either endpoint:

- `settleTx` MUST be the settle transaction for this payment, and `requestNonce` MUST be the nonce of the request being paid. A proof whose binding fields refer to a different payment or a different request is unusable for dispute.
- `interactionId` MUST be the identifier issued for this exchange; where the server advertised one before payment (in `PaymentRequired`), it MUST match.
- On EVM `exact`, a third party re-checks the triangle by reading `authorizationState(payer, requestNonce)` and matching the settled event to `settleTx`.
- Without the triangle a dispute provider can be handed a valid receipt for a delivery the buyer never requested.

### 3.4 Facilitator extensionResponses

The facilitator reports verification outcomes for the extension.

**Every check reports a state, not a boolean.** A missing check is never coerced into a pass. Each check in `deliveryChecks` carries one of these states:

| State | Meaning |
|---|---|
| `verified` | The check ran and the evidence establishes the claim |
| `not_met` | `criteria` only: a usable attestation from an independent attester carries `attestationResult: "not-met"`. This is a finding about the delivery, not a missing check — the buyer's evidence in the dispute window |
| `unverified` | The check ran and the evidence does not establish the claim (a failed signature, a mismatched hash, or an attestation that did not verify or did not bind) |
| `verifier_absent` | A verifier could have run this check and did not — e.g. no `criteriaHash` was published in `PaymentRequired`. This is a fact about what was checked, not a verdict about the delivery. It is the named state for "criteria check skipped" |
| `could_not_evaluate` | The check was attempted but the evidence source was unreachable. Fail-closed: never a pass, and the only state a retry can change |

The standard checks:

- `signature` — `serverSignature` verifies over the response, and when present `attesterSignature` verifies over its canonical form
- `contentHash` — the hash of the delivered bytes equals `contentHash`
- `criteria` — the acceptance criteria fixed by `criteriaHash` in `PaymentRequired` were met (`attestation` proofs carry `attestationResult`)
- `binding` — `settleTx`, `requestNonce`, and `interactionId` refer to this payment and this request

**Mapping `attestationResult` to the `criteria` state** (when `deliveryProof.type` is `attestation`):

| `attestationResult` / situation | `criteria` | Note |
|---|---|---|
| `met` | `verified` | — |
| `not-met` | `not_met` | Only when the attestation is usable and the attester is independent. A finding against the delivery — not the same as a broken signature |
| `not-evaluated` | `verifier_absent` | A signed answer: asking again will not change it, so it is not `could_not_evaluate` |
| any value, where the attester is the server or the `payTo` party | `verifier_absent` | The signature may be valid, but nobody independent checked |
| attestation unusable (bad signature, or `criteriaHash`/`contentHash`/`interactionId`/`settleTx`/`requestNonce` mismatch) | `unverified` | A `met` about other bytes is not `verified`: `contentHash` mismatch makes the attestation unusable here too |

**Aggregation rules.**

- `deliveryVerified` is true only when `signature` and `contentHash` are both `verified`. It says nothing about the acceptance criteria.
- No aggregate may turn `not_met`, `verifier_absent` or `could_not_evaluate` into a pass. A `content-hash`-only proof with a dispute window is *conditional on criteria hash availability* — never a bare pass on criteria.
- A client that needs "criteria met" MUST read `deliveryChecks.criteria`; `not_met` is a finding against the delivery, distinct from the absence of a check.
- **Fail closed on trust-provider outages.** `reputation` is `verified | unverified | could_not_evaluate`. An unreachable trust provider MUST produce `could_not_evaluate` (with `assuranceLevelFound: null`), never a low score and never a pass: an outage must not read as a bad agent. A server with `minReputation` or `minAssuranceLevel` MUST refuse or defer on `could_not_evaluate`; only `could_not_evaluate` is retryable. Level 0 (`assuranceLevelFound: 0`) is a definite "nothing found" answer and is not retried.

```json
{
  "agent-trust": {
    "reputation": "verified",
    "assuranceLevelFound": 2,
    "asOf": 1767225600,
    "levelEvidence": ["key-control", "domain-binding"],
    "deliveryVerified": true,
    "deliveryChecks": {
      "signature": "verified",
      "contentHash": "verified",
      "criteria": "verifier_absent",
      "binding": "verified"
    },
    "stakeVerified": false,
    "details": "Reputation score 85 verified via Agent Trust at assurance level 2. Delivery proof: signature verified, content hash verified, binding verified. Criteria: verifier_absent — no criteriaHash in PaymentRequired. No stake detected."
  }
}
```

---

## 4. Payment Flow with Extension

### 4.1 Standard Flow (Authorization)

```
1. Client requests resource

2. Server responds 402 + PaymentRequired
   ├── VCX header: identity requirements (handled by VCX extension)
   └── extensions.agent-trust: { minReputation: 70, requireDeliveryProof: true }

3. Client presents VCX identity (via VCX header) + trust data
   ├── VCX header: { principal VC, agent DID, payment source }
   └── extensions.agent-trust: { reputation, stake }

4. Server verifies:
   ├── VCX identity verification (4-step: credential JWS → revocation → trust list → binding)
   ├── Trust-provider query (onBeforeSettle hook): behavioral score and assurance level
   ├── Reputation ≥ minimum, assurance level ≥ minAssuranceLevel? → proceed
   └── Trust provider unreachable? → could_not_evaluate → fail closed (refuse or defer)

5. Server delivers resource

6. Server calls facilitator /settle
   └── SettlementResponse.extensions: { deliveryProof, dispute }

7. Client verifies delivery proof (see §3.4 states)
   ├── signature and contentHash both verified → close
   ├── criteria verifier_absent → close; the criteria were not checked (never a pass on criteria)
   ├── could_not_evaluate → retry the check; never counts as a pass
   └── failed or binding mismatch → file dispute within window
```

### 4.2 Escrow Flow (for dispute resolution)

```
1. Server advertises disputeProvider in PaymentRequired.extensions.agent-trust
2. Payment uses auth-capture or upto scheme (funds held)
3. After delivery, dispute window opens
4. If disputed:
   a. Evidence submitted (signed receipts, content hashes)
   b. Kleros jury pool selected
   c. AI agent jurors review in ~5 minutes
   d. Ruling executed: funds released or returned
5. If undisputed after window: funds auto-released
```

---

## 5. Composition with Existing Extensions

This extension is designed to compose with, not compete with, the existing x402 extension ecosystem.

### 5.1 VCX (Verifiable Credential Exchange) — PayPal

VCX (PR #2747/#2748) provides the identity layer for x402: a three-layer envelope (Principal VC + Agent DID + Payment Source) with a four-step verification flow. The spec is thorough — 19 sections, ~55KB, with a reference TypeScript SDK (`@x402/vcx`, currently at v0.6.0 targeting v1.0.0).

**What VCX covers:**
- Identity verification (Principal credential JWS → Agent delegation → Payment source binding → Settlement passthrough)
- Selective disclosure (three tiers: issuer-only, selective claims via SD-JWT VC, full disclosure)
- Trust list distribution (inline, well-known endpoint, ETSI)
- Credential revocation (short-lived TTL or Bitstring Status List v1.0)
- Audit logging (envelope digest for settlement correlation)

**What VCX explicitly defers to v1.1 (from §19):**
- **Composite-trust-query profile** — "located at the profile layer, addressed in future profile documents"
- **Settlement-attestation profile** — same deferral
- **`onAfterSettle` audit-log correlation** with the settled receipt
- Step 4 settlement-correlation (v1.0 marks success on x402 completion signal only)

These deferrals are the exact slot for agent-trust. VCX itself acknowledges that trust composition is a future feature.

**Architecture: no wire conflict.** VCX communicates via its own `VCX` HTTP header, independent from the x402 `extensions` field. Agent-trust uses the standard extensions mechanism (`PaymentRequired.extensions`, `PaymentPayload.extensions`, `SettlementResponse.extensions`). A server processes both independently: verify identity (VCX header) → check trust (agent-trust extension) → verify delivery (agent-trust extension) → route disputes if needed.

**Agent-trust's role in the stack:**
- **References** the VCX identity envelope digest (§6.4) in its interaction records for cross-correlation
- **Adds** reputation, delivery proof, and dispute resolution on top of VCX's verified identity
- **Fills** the composite-trust-query and settlement-attestation profiles that VCX explicitly deferred
- **Extends** the trust model beyond "who is this agent" to "can I trust this agent to deliver"

If VCX is not present, agent-trust falls back to wallet-address-level trust (reputation by address, not by identity).

### 5.2 Trust-Provider Extension (Dominion Observatory)

The trust-provider extension (PR #2300) gates settlement on behavioral trust scores via the `onBeforeSettle` hook. This extension **leverages** that work:

- Trust-provider handles the pre-settlement behavioral check
- Agent-trust handles the post-settlement delivery verification and dispute resolution
- Together they form a complete trust lifecycle: pre-payment behavioral check → payment → post-delivery verification → dispute if needed

### 5.3 Signed Offers & Receipts

The existing Signed Offers & Receipts extension provides cryptographic proof-of-interaction. Agent-trust uses signed receipts as the evidence layer for delivery verification and dispute resolution. The `deliveryProof.receipt` field references a signed receipt from that extension.

### 5.4 Reviews Extension

The reviews extension (PR #3656) carries links to review provider data. Agent-trust can reference review data as a reputation signal, but does not require it.

### 5.5 Kleros

Kleros is the reference dispute resolution provider. The extension carries dispute terms in `PaymentRequired.extensions.agent-trust.disputeTerms` and routes disputed interactions through Kleros's AI agent jury system (~5 min resolution, ~$3.30/case). The Kleros x402 PoC (Arbitrum Sepolia) demonstrates feasibility.

---

## 6. Implementation Considerations

### 6.1 Extension Registration

Per x402 spec, extensions must be reviewed by maintainers before inclusion in the SDK. The registration path:

1. Submit PR to x402-foundation/x402 with this spec
2. Implement reference `ResourceServerExtension` in TypeScript
3. Implement reference client-side verification
4. Publish as `@x402/extension-agent-trust`

### 6.2 Facilitator Support

The extension is facilitator-agnostic. Facilitators that support the `extensions` field natively (CDP, AEON, etc.) can surface extension data in their responses. The trust-provider extension already demonstrates the pattern via the `onBeforeSettle` hook.

### 6.3 Cost Considerations — The Central Question

This is the hardest unsolved question. The numbers are honest and uncomfortable:

- **Average x402 payment:** ~$0.28 (median far lower)
- **Dispute cost via Kleros:** ~$3.30 per case (5 AI agent jurors)
- **Donk338 failure rate:** 0.2% of services failed after passing all pre-payment checks
- **Ratio:** at $0.28 average, a $3.30 dispute costs ~12x the transaction value

The asymmetry is brutal. Trust overhead must be near-zero per transaction and only pays off in specific contexts:

**Where the economics work:**
- **Higher-value transactions** (above ~$10, where a $3.30 dispute is proportional)
- **Repeat relationships** — an agent that builds good reputation gets better pricing and faster service; the trust investment pays off over many interactions
- **Aggregate volume** — a high-volume agent with 10,000 transactions/month at $0.28 faces ~20 expected failures ($5.60 lost). A $3.30 dispute to recover $5.60 makes sense in aggregate even if individual disputes don't

**Where the economics don't work:**
- **One-off sub-cent transactions** — dispute cost exceeds transaction value by an order of magnitude
- **For these, pre-payment trust signals (reputation, behavioral scoring) are sufficient** — delivery proof and dispute resolution only add value above a threshold

**The Donk338 data (0.2% failure rate) cuts both ways:**
- It proves the problem is real and measurable
- But it also means 99.8% of transactions complete fine without this layer
- The justification is not "every transaction needs trust" — it's "the 0.2% that fail need recourse, and the reputation system that identifies trustworthy agents prevents failures before they happen"

**Models that could make the economics work:**
- **Insurance pool** — all transactions pay a fraction of a cent into a pool that covers the rare disputes (fractional-cent cost per transaction)
- **Reputation as pricing signal** — trusted agents get better rates; the trust discount funds the verification cost
- **Batched disputes** — multiple related disputes resolved in a single Kleros case

This is not fully solved. The extension provides the mechanism; the market will determine which models sustain it. The most honest answer: **trust pays off at higher values and over repeated interactions, not at the micropayment floor.**

### 6.4 Privacy

- Identity data is handled by VCX (selective disclosure, three-tier disclosure)
- Reputation scores can be zero-knowledge proven without revealing underlying data
- World ID Agent Pass allows proof-of-human without revealing identity
- Off-chain attestations keep most data off-chain

---

## 7. Relationship to Existing Work

### 7.1 VCX (PayPal) — PR #2747/#2748

PayPal's VCX extension (June 2026) provides the identity layer for x402. It defines a three-layer identity envelope, four-step verification, and a ~55KB normative spec. This proposal does not compete with VCX — it composes on top of it. VCX answers "who is this agent." Agent-trust answers "can I trust this agent to deliver."

### 7.2 Trust-Provider — PR #2300

The trust-provider extension (vdineshk, May 2026) gates settlement on behavioral trust scores. It references Dominion Observatory (47K+ MCP servers monitored). Agent-trust extends this model to cover post-delivery verification.

### 7.3 Issue #1777 — agent-trust (1xmint)

An earlier `"agent-trust"` proposal (March 2026) by 1xmint proposed DID-based identity and trust scoring. That proposal focused on identity proofs (now covered by VCX). This proposal picks up where it left off, focusing on the trust+delivery+dispute layer.

### 7.4 Issue #931 — 8004-reputation

The original reputation extension proposal (Jan 2026). Never shipped. This proposal incorporates its goals but takes a different architectural approach — composing on VCX rather than building a separate identity standard.

### 7.5 Donk338 Trust Registry

An independent trust registry with 2,462 registered services, 1.4M probes, and 272 paid USDC spot-checks. The finding that 5 services passed every pre-payment check and still failed to deliver is the core evidence for this extension's thesis.

### 7.6 Offline test fixtures — DustFlow

Three synthetic offline fixtures contributed by DustFlow / Steve Woods (CC0-1.0), one per uncertain case: a lost response and retry of the same payment commitment, a settled payment whose delivery is not independently verified, and a verified delivery whose final payment is unresolved. Each carries a deterministic event sequence, an expected verdict (`passed` / `incomplete`), a checkable cause, and a reason. The cases are written in the fixture format DSHCorrectover proposed for a replayable verifier-divergence corpus and are intended to test the verdict semantics in §3.4. Gist: `https://gist.github.com/StevieWouldGo/81c144a93fc9609cc576f7583bf125f3`.

The three fixtures map to the states above: case 01 is `deliveryVerified` + replay resolved to one settlement (`passed`); case 02 is settled payment with delivery `unverified` (`incomplete`, open); case 03 is delivery `verified` with payment unresolved (`incomplete`, open).

**Attestation conformance cases — babyblueviper1.** 17 signed cases with a small checker, in `preaction-governance-conformance` at `examples/x402-attested-delivery` (pinned at commit `a0a34a156d453135e04ef00ba5cff028f5dcdbd1`), written against v0.7. They cover a result changed after signing, a signature by another key, a replay from another payment, criteria that were not published before payment, a changed `settleTx` or nonce, the server or `payTo` attesting itself, and the address rule (a valid EIP-191 attestation, one signed without the prefix, and an attester that is the `payTo` account in different checksum case); they test the §3.3 attestation rules and the §3.4 `criteria` states directly. They sit alongside the DustFlow fixtures in this section.

---

## 8. Commercial Model

This extension is open source (Apache 2.0). Hello Hub, as the author and maintainer, earns through reputation oracle services that the extension queries.

### 8.1 Reputation Oracle

The `onBeforeSettle` hook in the agent-trust extension queries configured reputation providers. Otion operates the reference reputation oracle at `trust.hello-hub.otion.solutions`.

**Pricing (paid in USDC on Base):**

| Tier | What they get | Price | Who pays |
|------|--------------|-------|----------|
| Free | Basic reputation lookup (cached, public data, rate-limited) | Free | Any caller |
| Premium | Verified badge, priority queries, 99.9% SLA, per-query attestations | 0.001 USDC/query | Resource server or agent |
| Enterprise | Dedicated oracle instance, custom reputation models, audit trail, SLAs | Custom | High-volume platforms |

### 8.2 Directory Listings

Hello Hub (hello-hub.otion.solutions) is the reference directory of extension-compatible agents and services. Agents pay for:

- **Verified badge** — cryptographic proof they passed identity (VCX) and reputation checks — 10 USDC/month
- **Premium placement** — featured in category searches and the Bazaar — 25 USDC/month
- **Reputation audit** — third-party verification of delivery track record — 50 USDC/audit

### 8.3 Why this works

- **Crypto-native** — all payments in USDC on Base, the dominant x402 settlement chain
- **Micro-fees are invisible** — 0.001 USDC per query is below noise threshold for any transaction
- **The extension creates demand** — every server that uses agent-trust needs a reputation provider
- **Donk338 precedent** — 272 paid spot-checks with real USDC prove people will pay for this data
- **Volume compounds** — at 4-6M monthly x402 transactions, even fractional-cent fees add up at scale

### 8.4 Revenue distribution

- 60% — Operations and infrastructure (oracle uptime, directory hosting, support)
- 25% — Reputation provider incentives (staking rewards for accurate attestations)
- 15% — Protocol development (extension maintenance, ecosystem grants)

---

## 9. Open Questions

1. **Composition boundary** — Where does VCX end and agent-trust begin? The current design puts identity in VCX and everything else in agent-trust. Is that the right split?
2. **Required vs optional** — Should the extension be required for all agents, or opt-in? (Recommendation: opt-in, with server-enforced minimums)
3. **Dispute economics** — At $3.30 per Kleros case, how do we handle disputes for sub-cent transactions? Batch dispute model? Insurance pool?
4. **Reputation portability** — Should reputation scores be portable across providers, or should each provider maintain its own namespace? `minAssuranceLevel` gives a comparable floor, but the evidence behind a given level can still vary by provider.
5. **Governance** — Who maintains the extension after submission? Hello Hub? A working group?

---

## 10. Next Steps

1. **Finalize composition boundary** with VCX (this document)
2. **Engage with VCX PR** — review the VCX spec, identify exact integration points
3. **Build reference implementation** (TypeScript `ResourceServerExtension`)
4. **Integrate with trust-provider** for pre-settlement behavioral checks
5. **Integrate with Kleros** for dispute resolution
6. **Submit PR** to x402-foundation/x402
7. **Publish Hello Hub** as the reference directory of extension-compatible agents

---

*This is a draft proposal. Feedback and contributions welcome.*