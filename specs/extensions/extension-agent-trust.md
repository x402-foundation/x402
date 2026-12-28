# x402 Agent Trust Extension — Draft Proposal

**Status:** Draft v0.5
**Date:** December 26, 2026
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
            "provider": { "type": "string", "enum": ["world-id"] },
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
        "attesterSignature": "0x..."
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
            "attesterSignature": { "type": "string", "description": "Signature by the attester's key over the RFC 8785 form of {attestationResult, attester, contentHash, criteriaHash, interactionId}." }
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

- `attesterSignature` MUST verify under the key identified by `attester`, over the RFC 8785 canonical form of the object `{attestationResult, attester, contentHash, criteriaHash, interactionId}` with the values given in this response.
- A client MUST treat the attestation as unusable if `criteriaHash` is missing from `PaymentRequired`, or differs from the value there. Otherwise the criteria could have been chosen after delivery.
- A client MUST treat the attestation as unusable if `interactionId` is not the one for this payment. This prevents one attestation being replayed on another payment.
- An unusable attestation is not evidence that delivery failed. It is the absence of a check.

### 3.4 Facilitator extensionResponses

The facilitator reports verification outcomes for the extension.

`deliveryVerified` is true when `signatureValid` and `hashMatchesResponse` are both true. It says nothing about the acceptance criteria. A client that needs "criteria met" MUST read `criteriaMet`, where `null` means the criteria were not checked.

```json
{
  "agent-trust": {
    "reputationVerified": true,
    "deliveryVerified": true,
    "deliveryChecks": {
      "signatureValid": true,
      "hashMatchesResponse": true,
      "criteriaMet": null
    },
    "stakeVerified": false,
    "details": "Reputation score 85 verified via Agent Trust. Delivery proof: signature valid, content hash matches response body. No criteria hash in PaymentRequired (criteria check skipped). No stake detected."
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
   ├── Trust-provider query (onBeforeSettle hook): behavioral score
   └── Reputation ≥ minimum? → proceed

5. Server delivers resource

6. Server calls facilitator /settle
   └── SettlementResponse.extensions: { deliveryProof, dispute }

7. Client verifies delivery proof
   ├── Match? → close
   └── Mismatch? → file dispute within window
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
4. **Reputation portability** — Should reputation scores be portable across providers, or should each provider maintain its own namespace?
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