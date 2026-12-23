# Agent Trust Extension for x402 v2

**Extension Key:** `agent-trust`
**Status:** Draft
**Protocol Version:** x402 v2

---

## 1. Summary

Agent-trust is an optional trust, delivery verification, and dispute resolution extension for the x402 v2 payment protocol, implemented per the x402 v2 Extensions architecture.

It composes on top of existing identity infrastructure (VCX) to provide:
- **Reputation gating** — servers set minimum reputation thresholds; clients present verifiable reputation scores
- **Delivery verification** — servers provide signed cryptographic proofs that content was delivered
- **Dispute resolution routing** — payment terms specify a dispute provider and terms for recourse

## 2. Motivation

x402 v2 settles the question of *whether* payment occurred. Production data proves this is insufficient: out of ~14,400 x402 payments, 746 settled with 4xx errors and 504 settled with no usable content (vet402, Nov 2026). An independent trust registry (Donk338) found that 5 of 2,462 services scored perfectly on pre-payment signals and still failed to deliver after payment, based on 272 paid USDC spot-checks and 1.4M probes.

VCX (Verifiable Credential Exchange) answers "who is this agent" through its three-layer identity envelope. VCX v1.0 explicitly defers composite-trust-query and settlement-attestation profiles to v1.1 (§19). Agent-trust fills those profiles.

The extension is fully backwards-compatible: x402 clients and servers that do not implement agent-trust continue to interoperate normally.

## 3. Extension Registration and Lifecycle

Agent-trust is registered per route using the standard x402 v2 extension mechanism:

```typescript
extensions: {
  "agent-trust": agentTrustExtension({
    minReputation: 70,
    acceptedReputationProviders: ["agent-trust", "dominion-observatory"],
    requireDeliveryProof: true,
    disputeProvider: "kleros",
    disputeTerms: {
      windowSeconds: 300,
      jurorCount: 3,
      currency: "USDC",
    },
  }),
}
```

The extension wires three lifecycle hooks:

| Hook | Behavior |
|------|----------|
| `onPaymentRequired` | Emit trust requirements in `PaymentRequired.extensions["agent-trust"]` |
| `onBeforeSettle` | Query reputation providers; gate settlement on minimum threshold |
| `enrichSettlementResponse` | Attach delivery proof metadata to settlement response |

## 4. Extension Schema

### 4.1 PaymentRequired.extensions

The server advertises its trust requirements.

```json
{
  "agent-trust": {
    "info": {
      "required": false,
      "minReputation": 0,
      "acceptedReputationProviders": ["agent-trust", "dominion-observatory", "eas"],
      "requireDeliveryProof": true,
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
        "required": { "type": "boolean" },
        "minReputation": { "type": "number", "minimum": 0, "maximum": 100 },
        "acceptedReputationProviders": { "type": "array", "items": { "type": "string" } },
        "requireDeliveryProof": { "type": "boolean" },
        "disputeProvider": { "type": "string" },
        "disputeTerms": {
          "type": "object",
          "properties": {
            "windowSeconds": { "type": "number" },
            "jurorCount": { "type": "number" },
            "currency": { "type": "string" },
            "maxFee": { "type": "string" }
          }
        }
      }
    }
  }
}
```

### 4.2 PaymentPayload.extensions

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
            "attestations": { "type": "array" }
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

### 4.3 SettlementResponse.extensions

The server provides delivery proof and opens the dispute window.

```json
{
  "agent-trust": {
    "info": {
      "deliveryProof": {
        "type": "signed-receipt",
        "receipt": "0x...",
        "contentHash": "0x...",
        "serverSignature": "0x..."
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
            "serverSignature": { "type": "string" }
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
        "interactionId": { "type": "string" }
      }
    }
  }
}
```

## 5. Composition with VCX

VCX (PR #2747/#2748, PayPal) provides the identity layer: a three-layer envelope (Principal VC + Agent DID + Payment Source) with four-step verification.

Agent-trust composes on top of VCX:

| Layer | VCX | Agent-trust |
|-------|-----|-------------|
| Identity | Principal VC, Agent DID, Payment Source | — (references VCX envelope digest) |
| Trust | — | Reputation scores, behavioral gating |
| Delivery | — | Signed delivery proof, content hashes |
| Dispute | — | Dispute terms, resolution routing |

**No wire conflict.** VCX communicates via its own `VCX` HTTP header. Agent-trust uses the standard x402 `extensions` field. A server processes both independently: verify identity (VCX header) → check trust (agent-trust) → verify delivery (agent-trust) → route disputes if needed.

If VCX is not present, agent-trust falls back to wallet-address-level trust (reputation by address, not by identity).

## 6. Relationship to Existing Work

- **Issue #1777** (1xmint, March 2026) — Earlier "agent-trust" proposal focused on DID-based identity. Since VCX now covers identity, this picks up where #1777 left off.
- **Trust-provider #2300** (vdineshk) — Pre-settlement behavioral trust gating. Agent-trust extends this with post-settlement delivery verification.
- **Signed Offers & Receipts** — Cryptographic proof-of-interaction. Agent-trust uses signed receipts as evidence for delivery verification.
- **Reviews #3656** (damiafuentes) — Post-settlement review links. Agent-trust can reference review data as a reputation signal.

## 7. Open Questions

1. Composition boundary with VCX — is the identity/trust split correct?
2. Dispute economics for sub-cent transactions — batch disputes, insurance pool?
3. Governance — who maintains the extension after submission?

---

*This is a draft proposal. Feedback and contributions welcome.*