# Extension: `escrowed-settlement`

## Summary

The `escrowed-settlement` extension lets a `402 Payment Required` response
offer payment that is **locked in a neutral escrow agreement** instead of
transferred immediately. The client locks the full amount named in one
`accepts` entry into an agreement bound to that entry; the resource server
serves as soon as the lock is verified; the amount is released to `payTo`
after a dispute window unless a named third-party **arbiter** objects inside
the window, in which case the payer is refunded after the agreement expires.

The extension is provider-neutral. It does not define a new authorization
format and does not move funds itself: it constrains *when* and *to whom* the
accepted payment settles, and names the agreement that holds it. Any escrow
provider whose agreements can be verified against the binding rules below can
implement it; a live reference binding is documented in the
[appendix](#appendix-reference-binding-timotheia).

Use it for higher-value or lower-trust requests — expensive computation, slow
or asynchronous work, a counterparty with no reputation — where the buyer
needs recourse and the seller needs proof the money exists before starting.
Do not use it for micro-payments: the lock, the window, and the arbiter are
overhead that `exact` does not have.

## Relationship to existing schemes

| Aspect            | `exact`      | `auth-capture` (`escrow` flow)       | `escrowed-settlement` (this extension)       |
| ----------------- | ------------ | ------------------------------------ | -------------------------------------------- |
| Custody           | None         | Hold under the payment authorization | Neutral agreement contract / escrow provider |
| Who can stop payout | Nobody     | Resource server (`void` / no capture)| Named arbiter only, inside the window        |
| Buyer recourse    | None         | Server-issued `refund`               | Arbiter objection, then automatic refund     |
| Amount            | Fixed        | Up to a client-authorized maximum    | Fixed, locked in full up front               |
| Payout trigger    | Immediate    | Server `capture`                     | Window expiry (anyone may trigger release)   |

`auth-capture` answers "the final amount is not known yet, or the server may
need to undo this". This extension answers a different question: "neither
side trusts the other, so a neutral third party holds a fixed amount and
only a named arbiter can block payout". The two compose: an `accepts` entry
may carry this extension alongside any scheme whose facilitator can verify a
lock instead of settling a transfer.

## `PaymentRequired`

The server advertises the extension next to the `accepts` entry it applies
to. `info.nonce` is a fresh one-time value per `402` response; it is what
binds one agreement to one request.

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/research-report",
    "description": "Long-running research report",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "25000000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 3600,
      "extra": { "name": "USDC", "version": "2" }
    }
  ],
  "extensions": {
    "escrowed-settlement": {
      "info": {
        "version": 1,
        "required": true,
        "provider": "timotheia",
        "facilitator": "https://api.timotheia.com/api/x402",
        "arbiter": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
        "windowSeconds": 86400,
        "nonce": "req_9f2c41ab7e3d4a0f"
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "version": { "type": "integer", "const": 1 },
          "required": { "type": "boolean" },
          "provider": { "type": "string", "minLength": 1, "maxLength": 64 },
          "facilitator": { "type": "string", "format": "uri" },
          "arbiter": { "type": "string", "minLength": 1 },
          "windowSeconds": { "type": "integer", "minimum": 120, "maximum": 604800 },
          "nonce": { "type": "string", "pattern": "^[A-Za-z0-9_-]{8,64}$" },
          "criteriaDigest": { "type": "string", "pattern": "^0x[0-9a-fA-F]{64}$" },
          "agreement": {
            "type": "object",
            "properties": {
              "id": { "type": "string", "minLength": 1 },
              "payer": { "type": "string", "minLength": 1 },
              "transaction": { "type": "string" }
            },
            "required": ["id", "payer"]
          }
        },
        "required": ["version", "required", "provider", "arbiter", "windowSeconds", "nonce"]
      }
    }
  }
}
```

### Server `info` fields

| Field           | Type    | Required | Description                                                                 |
| --------------- | ------- | -------- | --------------------------------------------------------------------------- |
| `version`       | integer | Yes      | Extension version. This document defines `1`.                               |
| `required`      | boolean | Yes      | `true`: the accepted payment MUST settle through escrow. `false`: the client MAY pay immediately instead. |
| `provider`      | string  | Yes      | Escrow provider identifier (e.g. `"timotheia"`). Names the agreement system the client must lock into. |
| `facilitator`   | string  | No       | Base URL of a facilitator that verifies locks and triggers release for this provider. |
| `arbiter`       | string  | Yes      | Address of the only party that may object during the window, encoded as an address on the accepted `network` (see below). MUST NOT equal the payer or `payTo`. |
| `windowSeconds` | integer | Yes      | Dispute window length, 120 to 604800 (7 days). Release is possible only after it ends without objection. |
| `nonce`         | string  | Yes      | One-time request binding value, 8–64 chars of `A-Z a-z 0-9 _ -`. A nonce MUST NOT be reused for a second agreement. |
| `criteriaDigest` | string | No       | `0x`-prefixed SHA-256 of the acceptance criteria: what counts as delivery, fixed before the lock. When present, the agreement MUST commit to it (binding rule 3) and the client MUST echo it unchanged. The criteria text itself travels out of band; both sides and the arbiter SHOULD retain the preimage. |

`arbiter`, `agreement.payer`, and `payTo` use the address encoding of the
accepted `network`: for `eip155:*` networks a `0x`-prefixed 20-byte hex
address (EIP-55 checksummed or lowercase; comparisons are
case-insensitive), for Solana networks a base58 public key (comparisons
are case-sensitive), and analogously for other networks. A facilitator
MUST reject an `arbiter` that is not a well-formed address on that
network, and MUST compare arbiter/payer/`payTo` in the network's canonical
encoding so that re-encoding the same address cannot evade the
independence check.

Digest canonicalization: when the acceptance criteria (for
`criteriaDigest`) or the arbiter's decision statement (for
`decisionDigest`, below) is a JSON value, its SHA-256 MUST be computed
over the RFC 8785 JSON Canonicalization Scheme (JCS) serialization of
that value; for any other representation, the digest MUST be computed
over its exact bytes. The digest is opaque to the facilitator, which
only compares digest values; the provider and arbiter MUST agree on the
preimage (and its representation) before the lock, or the same criteria
will hash differently for each of them.

The escrow terms are the accepted `PaymentRequirements` themselves:
`network`, `asset`, `amount`, and `payTo` name exactly what must be locked,
where, and for whom. The extension deliberately does not repeat them, so the
two can never disagree.

## `PaymentPayload`

The client locks the agreement with the provider, then retries the request
echoing the extension. Per the core specification the client MUST include at
least the `info` it received and MUST NOT delete or overwrite server fields;
it appends one field, `agreement`:

```json
{
  "x402Version": 2,
  "resource": { "url": "https://api.example.com/research-report" },
  "accepted": {
    "scheme": "exact",
    "network": "eip155:8453",
    "amount": "25000000",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "maxTimeoutSeconds": 3600,
    "extra": { "name": "USDC", "version": "2" }
  },
  "payload": {},
  "extensions": {
    "escrowed-settlement": {
      "info": {
        "version": 1,
        "required": true,
        "provider": "timotheia",
        "facilitator": "https://api.timotheia.com/api/x402",
        "arbiter": "0x857b06519E91e3A54538791bDbb0E22373e36b66",
        "windowSeconds": 86400,
        "nonce": "req_9f2c41ab7e3d4a0f",
        "agreement": {
          "id": "1042",
          "payer": "0x1234567890AbcdEF1234567890aBcdef12345678",
          "transaction": "0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef"
        }
      },
      "schema": { "...": "echoed unchanged from PaymentRequired" }
    }
  }
}
```

| Field                   | Type   | Required | Description                                              |
| ----------------------- | ------ | -------- | -------------------------------------------------------- |
| `agreement.id`          | string | Yes      | Provider-scoped agreement identifier.                    |
| `agreement.payer`       | string | Yes      | Address that funded the lock.                            |
| `agreement.transaction` | string | No       | Lock transaction hash, when the provider is onchain.     |

When `required` is `true`, the scheme `payload` carries no transfer
authorization: value moves only through the agreement. A facilitator MUST
NOT settle the accepted requirement as an immediate transfer in that case.

## Agreement binding

Verification reads the agreement from the provider (or the chain), never
from client-supplied fields. A lock is valid only if **all** of these hold:

1. The agreement exists, is open, and holds at least `amount` of `asset` on
   `network` for beneficiary `payTo`. Locking more than `amount`
   (over-locking) is valid, but release pays `payTo` exactly `amount`;
   the excess MUST be refunded to the payer in the same settlement (or at
   expiry) and MUST NOT be paid to `payTo` or kept by the facilitator.
   Clients SHOULD lock exactly `amount`.
2. The payer is `agreement.payer`, and the payer is neither `payTo` nor the
   arbiter.
3. The agreement is bound to this request: it commits to `info.nonce` and to
   the resource URL (for example via a terms hash, see the appendix), so an
   agreement created for one request cannot be presented for another. When
   `info.criteriaDigest` is present, the commitment MUST also include that
   digest, so the criteria the arbiter judges against are the ones fixed
   before the lock, not a post-dispute retelling; an agreement committing
   to a different digest, omitting it, or inventing one when none was
   advertised fails with `escrowed_settlement_binding_mismatch`, as does a
   payload echoing a different or omitted `criteriaDigest`.
4. The arbiter named in the agreement is exactly `info.arbiter`, and the
   arbiter is the only party that can block release.
5. The dispute window in the agreement ends no later than
   `lock time + windowSeconds`, and the agreement expiry leaves enough time
   after the window for release to be triggered (providers SHOULD require at
   least 24 hours). *Lock time* is the provider/chain timestamp at which
   the lock became final (onchain: the lock transaction's block
   timestamp), and `releaseAfter = lock time + windowSeconds`. Window and
   expiry checks use provider/chain time, never a facilitator's local
   clock; a facilitator MAY allow a small clock-skew tolerance
   (RECOMMENDED at most 60 seconds) when *reading* provider state, but
   MUST NOT release before the provider's `releaseAfter` or accept an
   objection timestamped at or after it.
6. The nonce has not already been consumed by a different agreement
   (replay protection), and the arbiter has not objected.
7. The agreement has not already been served. The first successful verify
   MUST atomically pair the (nonce, agreement) with exactly one delivery
   (recording the serve); presenting the same payload again MUST NOT verify
   as valid a second time. One lock buys one delivery, not N.

## Lifecycle

```
            lock verified          window ends, no objection
  (402) ──────────────────► locked ─────────────────────────► released (payTo paid)
                              │
                              │ arbiter objects in window
                              ▼
                           objected ── agreement expiry ──► refunded (payer repaid)
```

- **Verify** (`POST /verify` on the facilitator): checks the binding rules
  above. `isValid: true` means "funds are locked and bound to this request",
  not "the seller has been paid". The resource server MAY serve immediately
  on a valid verify; that is the point of the lock.
- **Settle**: settling a locked payment records the lock and broadcasts no
  transfer; the serve recorded by the first successful verify (rule 7) is
  what makes the lock non-replayable. After the window ends without
  objection, release pays `payTo` only if a delivery was recorded; a lock
  that was never verified refunds the payer instead. That covers
  never-verified only: verify records the delivery before the response is
  sent, so a delivery that fails after a successful verify (server crash,
  `500`, truncated body) still releases at window end unless the arbiter
  objects or `payTo` records the failure inside the window (below). For a
  failed delivery the arbiter is the payer's protection, and an arbiter
  that is offline has the same effect as one that checked and approved;
  servers SHOULD choose the arbiter and window accordingly. Release
  otherwise pays `payTo`
  exactly `amount` and refunds any over-locked excess to the payer;
  release MAY be triggered by anyone (seller, facilitator keeper, or the
  payer), so a disappearing facilitator cannot strand funds. Whoever
  triggers release or refund pays that transaction's network fee, unless
  the facilitator sponsors it; the fee MUST NOT be deducted from the
  locked `amount` (a facilitator that charges for triggering MUST say so
  out of band, before the client locks). If the arbiter objected, the
  payer is refunded the full locked amount after the agreement expiry.
- **Objection**: only `info.arbiter`, only inside the window. The payer
  cannot unilaterally reclaim during the window, and the seller cannot
  accelerate release. This asymmetry is what makes the lock credible to the
  seller while keeping buyer recourse. An objection MAY carry a
  `decisionDigest`: the `0x`-prefixed SHA-256 of a statement signed by the
  arbiter naming the agreement, the `criteriaDigest` it judged against
  (when one was advertised), and the result per criterion, so `objected`
  records why, not just that. Facilitators SHOULD surface it in the
  settlement outcome. The first objection or conceded-failure record
  stands: once `objected`, a further objection inside the window MUST be
  rejected (`escrowed_settlement_objected`) and MUST NOT overwrite the
  recorded `objectionSource` or `decisionDigest`, including with an
  omitted digest. After the window ends, the window check comes first, so
  a further objection or concession is rejected with
  `escrowed_settlement_window_not_over` instead; the first record still
  stands either way.
- **Delivery failure conceded by the seller**: `payTo` MAY record a failed
  delivery inside the window (for example verify succeeded, then the
  server crashed before responding). This is equivalent to an arbiter
  objection for refund purposes and MAY carry a `decisionDigest` the same
  way. A provider MUST authenticate the caller as `payTo` (for example by
  signature); an unauthenticated failure record would let anyone grief a
  seller by conceding on their behalf.

### Settlement outcome

Facilitators report the extension outcome in `SettlementResponse.extensions`
(and MAY mirror it in the `EXTENSION-RESPONSES` sidechannel, core spec
§7.2.1):

```json
{
  "success": true,
  "transaction": "",
  "network": "eip155:8453",
  "payer": "0x1234567890AbcdEF1234567890aBcdef12345678",
  "extensions": {
    "escrowed-settlement": {
      "info": {
        "state": "locked",
        "agreementId": "1042",
        "releaseAfter": 1798761600
      }
    }
  }
}
```

`state` is one of `locked`, `released`, `objected`, `refunded`.
`releaseAfter` is the unix timestamp after which release is possible.
When the agreement committed to acceptance criteria, the outcome SHOULD
echo `criteriaDigest`; when an objection or conceded failure was recorded,
it SHOULD echo `objectionSource` (`"arbiter"` or `"payTo"`, who recorded
it) and, when one was carried, `decisionDigest`.
`transaction` is empty while `state` is `locked` and no transfer has been
broadcast; it carries the release or refund transaction afterwards.

### Discovery

A facilitator that verifies locks for this extension lists
`"escrowed-settlement"` in the `extensions` array of `GET /supported`, next
to the scheme/network kinds it can verify locks for.

## Error reasons

Verify/settle failures SHOULD use these machine-readable `invalidReason` /
`errorReason` values:

| Reason                                        | Meaning                                              |
| --------------------------------------------- | ---------------------------------------------------- |
| `escrowed_settlement_missing_agreement`       | `required: true` but no `agreement` in the payload   |
| `escrowed_settlement_agreement_not_found`     | Provider/chain has no such agreement                 |
| `escrowed_settlement_terms_mismatch`          | Amount, asset, network, or `payTo` differs           |
| `escrowed_settlement_binding_mismatch`        | Nonce/resource binding does not match this request   |
| `escrowed_settlement_arbiter_mismatch`        | Agreement arbiter differs, or arbiter is a party     |
| `escrowed_settlement_window_too_long`         | Agreement window exceeds `windowSeconds`             |
| `escrowed_settlement_nonce_reused`            | Nonce already consumed by another agreement          |
| `escrowed_settlement_agreement_already_served` | Agreement already paired with one delivery (rule 7)  |
| `escrowed_settlement_objected`                | Arbiter has objected; do not serve or release        |
| `escrowed_settlement_window_not_over`         | Release before, or objection/concession after, window |
| `escrowed_settlement_expired`                 | Agreement expired before release could happen        |

## Security considerations

- **Replay**: the one-time `nonce`, bound into the agreement, stops a lock
  being reused for a *different* request; rule 7 stops the *same* payload
  being presented repeatedly for N deliveries against one lock. Servers
  MUST generate a fresh nonce per `402`, facilitators MUST reject a nonce
  consumed by a different agreement, and the first successful verify MUST
  atomically record the single delivery it authorizes.
- **Arbiter independence**: an arbiter equal to the payer lets the buyer
  claw back after delivery; equal to `payTo` removes buyer recourse.
  Verification MUST reject both.
- **Window griefing**: a window longer than advertised delays seller payout;
  rule 5 caps it. A window that is too short gives the arbiter no time to
  review; the 120-second floor is a minimum, not a recommendation.
- **Expiry safety**: if the agreement can expire before release is
  triggerable, locked funds may refund despite honest delivery. Rule 5's
  post-window buffer prevents this.
- **Trust assumption, stated plainly**: both sides trust the arbiter to
  object only on non-delivery, and trust the provider contract to hold and
  release funds as specified. The extension removes counterparty trust, not
  all trust. Clients SHOULD surface the arbiter and window to the payer
  before locking.
- **Criteria and decision digests**: without `criteriaDigest`, nothing
  fixed before the lock says what counts as delivery, and after a dispute
  each side can describe the deal differently. Committing the digest into
  the agreement (rule 3) prevents criteria being swapped after the fact,
  but a digest is only as useful as the retained preimage: if neither
  side kept the criteria text, the arbiter has a hash and nothing to
  judge. `decisionDigest` likewise binds the arbiter's stated reason; it
  does not make the decision correct, it makes it attributable.
- **No key custody**: locking is a transaction the payer signs with their
  own wallet. No party in this flow needs the payer's private key, and a
  provider that asks for one is non-conformant.

## Responsibilities

- **Resource server**: advertises the extension with a fresh nonce and an
  independent arbiter; serves on valid verify; does not treat `locked` as
  paid revenue until `released`.
- **Client**: checks arbiter, window, amount, and `payTo` before locking;
  locks at least the accepted `amount` (exactly `amount` RECOMMENDED, so
  no excess refund is needed); echoes server `info` unchanged and appends
  `agreement`.
- **Facilitator / provider**: verifies against provider/chain state, never
  client claims; enforces nonce single-use; triggers or enables release
  after the window and refund after objection plus expiry.
- **Arbiter**: judges delivery against the criteria committed before the
  lock (when `criteriaDigest` was advertised), objects inside the window
  on non-delivery, and SHOULD sign a decision statement whose digest is
  recorded as `decisionDigest`. Silence until window end releases.

## Conformance checklist

An implementation conforms if it: emits the `PaymentRequired` shape above
with a fresh nonce; rejects locks violating any binding rule with the error
reasons above; serves only after a valid verify when `required` is `true`;
never settles a required escrow as an immediate transfer; releases exactly
`amount` (refunding any excess to the payer) only after the window without
objection; refunds the payer after objection and expiry; and reports
`state` transitions in the settlement outcome. Machine-readable vectors
covering every error reason and the over-lock case ship with the reference
example (`examples/typescript/servers/escrowed-settlement/conformance-vectors.json`).

## Appendix: reference binding (Timotheia)

[Timotheia](https://timotheia.com) is a live provider implementing this
model as the x402 scheme `timotheia-agreement`, which is the same agreement
this extension points at. Verified against its public facilitator on
2026-12-21:

- Facilitator: `https://api.timotheia.com/api/x402` — `GET /supported`,
  `POST /prepare`, `POST /verify`, `POST /settle`. `GET /supported` lists
  `timotheia-agreement` kinds for Base (`eip155:8453`, USDC), Robinhood Chain
  (`eip155:4663`, USDG), Arc (`eip155:5042`, USDC), and Elysium
  (`eip155:99901`, USDC), each with `maxWindowSeconds: 604800` and
  `requires: ["nonce", "arbiter"]`.
- The agreement binds the request with
  `termsHash = keccak256("x402|<payTo lowercase>|<nonce>|<resource, first 200 chars>")`
  and exactly one condition: the named arbiter may object until the window
  ends. Expiry is at least 24 hours after the window.
- `POST /verify` re-reads the chain and checks recipient, asset, amount,
  terms-hash binding, arbiter independence, window length, expiry buffer,
  objection state, and nonce single-use — i.e. binding rules 1–6 above.
- `POST /settle` with `extra.step: "lock"` records the lock and broadcasts
  nothing; with `"release"` it pays the seller once the window is over.
  Objection leads to payer refund after expiry.
- Open specification: https://api.timotheia.com/spec (§6).

Reviewers can reproduce the live-binding check read-only (no wallet, no
transaction) with
`node examples/typescript/clients/escrowed-settlement/check-supported.mjs`,
which GETs the facilitator's `/supported` and prints the
`timotheia-agreement` kinds it finds.

Under this extension, a server would advertise the same terms in
`extensions["escrowed-settlement"].info` with `provider: "timotheia"` and
the facilitator URL above, and the client would lock via `POST /prepare`
plus its own wallet signature, then present `agreement.id` in the payload.
Other providers can bind the same extension fields to their own agreement
systems without changing the wire shape.

## Version history

| Version | Date       | Changes       | Authors    |
| ------- | ---------- | ------------- | ---------- |
| 1       | 2026-12-21 | Initial draft | @romafitos |
| 1       | 2026-12-22 | Clarify over-lock excess refund, release-fee payer, arbiter address encoding per network, lock-time/window start and clock skew; add conformance vectors | @romafitos |
| 1       | 2026-12-28 | Optional `criteriaDigest` committed in the agreement (rule 3) and `decisionDigest` on objection; narrow never-served refund to never-verified, document verified-then-failed case and seller-conceded delivery failure | @romafitos |
