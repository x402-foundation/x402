# Extension: `negotiation`

## Summary

The `negotiation` extension lets a client propose a price for a resource before it pays,
and lets the server answer with a decision: `ACCEPT`, `COUNTER_OFFER`, or `REJECT`.

In x402 v2 the price is fixed at challenge time: `accepts[].amount` is the price and a
client either pays it or leaves. That makes three things impossible to express
in-protocol:

- **volume pricing** — a client that will make 10,000 calls pays the same unit price as
  one that makes a single call;
- **buyer-initiated terms** — `upto` and `batch-settlement` let a server charge less
  than a committed maximum after the fact, but the rate itself is still unilateral;
- **demand discovery** — a server cannot answer "9,000 atomic per call for 5,000 calls,
  good for five minutes" without publishing a separate resource per client.

The extension is optional and additive. A server that does not advertise it behaves
exactly as before, and a client that ignores it is unaffected.

Negotiation only decides a price. **Funds never move in this layer.** Settlement stays in
the existing schemes (`exact`, `upto`, `batch-settlement`), and the negotiated price is
carried into an ordinary `accepts[].amount` so existing facilitators, spend caps and
receipt tooling keep working unmodified.

This extension does **not** define a new scheme, a refund path, escrow, dispute
arbitration, or a reputation system. See "Out of scope".

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be interpreted as
described in RFC 2119.

---

## Extension identifier and advertisement

A server that supports negotiation advertises it in the `extensions` map of
`PaymentRequired`, using the standard `{info, schema}` shape:

```json
{
  "extensions": {
    "negotiation": {
      "info": {
        "version": 1,
        "offerEndpoint": "https://api.example.com/v1/negotiate",
        "acceptIndex": 0,
        "min": "6000",
        "volumeTiers": [
          { "minCalls": 1000,  "unitAmount": "9000" },
          { "minCalls": 10000, "unitAmount": "7000" }
        ],
        "tierScope": "commitment",
        "expiresIn": 300,
        "formats": ["eip712"],
        "maxCalls": 100000
      },
      "schema": { "$ref": "negotiation-extension.schema.json" }
    }
  }
}
```

The extension is scoped to the response, not to a single `accepts[]` entry. A client
matches it to an entry using `acceptIndex` (a convenience only, MUST NOT be treated as
authoritative) or by matching `resourceUrl`, `scheme`, `network`, `asset` and `payTo`
against the entry it intends to pay.

### `info` fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `version` | integer | Yes | Negotiation schema version. `1`. |
| `offerEndpoint` | string (URI) | Yes | Absolute `https` URL accepting `POST` offers. |
| `acceptIndex` | integer | No | Which `accepts[]` entry this applies to. Convenience only. |
| `min` | string | No | Hard floor for the unit amount, in atomic units. The server MUST NOT accept below it, including by counter-offer. |
| `volumeTiers` | array | No | Unconditional price ladder, sorted ascending by `minCalls`. |
| `tierScope` | string | Yes when `volumeTiers` is present | How tier eligibility is computed: `commitment` or `cumulative`. |
| `tierWindow` | integer | Yes when `tierScope` is `cumulative` | Accounting window in seconds. |
| `expiresIn` | integer | Yes | Seconds a decision or agreement remains valid, counted from issuance. |
| `formats` | array of string | No | Accepted offer envelope formats: `eip712`, `jws`. Default `["eip712"]`. |
| `maxCalls` | integer | No | Upper bound on `calls` in a single offer. |
| `reason` | string | No | Present on a fresh challenge that replaced a stale quote id (see "Stale and unknown quote ids"). |
| `staleQuoteId` | string | No | The quote id that could not be honoured. Present with `reason`. |

`volumeTiers[]` entries carry `minCalls` (integer, inclusive) and `unitAmount` (string,
atomic units).

**Tiers are promises.** If an offer satisfies an advertised tier (`calls >= minCalls`
and `unitAmount >= tier.unitAmount`), the server MUST reply `ACCEPT`.

**The floor is absolute.** If `min` is present, no offer with `unitAmount < min` may
ever produce `ACCEPT`, and a counter-offer below `min` MUST NOT be emitted.

### Tier accounting: scope, window and counter ownership

A `volumeTiers` entry is only meaningful if the server states **which volume** it counts.

| `tierScope` | Tier lookup uses | Server MUST also advertise | Meaning |
| --- | --- | --- | --- |
| `commitment` | The `calls` committed by the offer being decided. | — | Bulk commitment discount, scoped to the agreement. No counter to keep. |
| `cumulative` | The buyer's calls **settled** in the accounting window, plus `calls` committed by the offer. | `tierWindow` (seconds) | Relationship discount based on settled history. |

**The scope MUST be visible.** A server that advertises `volumeTiers` MUST also advertise
`tierScope`.

**The window MUST be bounded.** Under `cumulative`, the server MUST advertise `tierWindow`
and MUST count only calls settled within `tierWindow` seconds of evaluation.

**The counter belongs to the server** and MUST be computed per buyer identity. Only
settled calls count; committed-but-unsettled calls MUST NOT count, or a buyer could
unlock a tier by opening agreements and never paying for them.

Volume splitting across identities is a known limitation of `cumulative`; `commitment`
exists partly to avoid it.

---

## The offer

A client POSTs a single signed offer envelope to `offerEndpoint`:

```json
{
  "format": "eip712",
  "payload": {
    "version": 1,
    "resourceUrl": "https://api.example.com/v1/text/extract",
    "scheme": "exact",
    "network": "eip155:8453",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "buyer": "0x1f2e3d4c5b6a798807162534435261708f9e0d1c",
    "calls": 5000,
    "unitAmount": "8000",
    "expiresAt": 1765680000,
    "nonce": "0x9f2c1a7b4e3d2c1b8a7968574635241302f1e0d9c8b7a6958473625140392f1e"
  },
  "signature": "0x8c1f...9a"
}
```

The `{format, payload, signature}` envelope is the same shape the `offer-receipt`
extension defines, so implementations reuse one parser and one verifier.

### Payload fields

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `version` | integer | Yes | `1`. Selects the signing schema. |
| `resourceUrl` | string | Yes | Absolute URL of the resource being negotiated. |
| `scheme` | string | Yes | Scheme the offer is valid under. |
| `network` | string | Yes | CAIP-2 network identifier. |
| `asset` | string | Yes | Token contract address. |
| `payTo` | string | Yes | Recipient. Binding it prevents replay against another merchant. |
| `buyer` | string | Yes (eip712) | Signer address; the party the agreement is bound to. |
| `calls` | integer | Yes | Quantity the client commits to at `unitAmount`. |
| `unitAmount` | string | Yes | Proposed price per call, atomic units. |
| `expiresAt` | integer | Yes | Unix seconds. The server MUST reject offers with `expiresAt <= now`. |
| `nonce` | string | Yes | 32-byte hex, unique per buyer. Prevents resubmission. |

`calls` is a statement of intent, not a transfer obligation. Nothing here forces the
buyer to consume the committed quantity, and nothing compensates the server if it does
not; that asymmetry is acknowledged below.

### Signing (`format: "eip712"`)

Domain (fixed, not tied to the payment network, mirroring `offer-receipt`):

```json
{ "name": "x402 negotiation", "version": "1", "chainId": 1 }
```

Types (normative; MUST NOT be transmitted on the wire):

```javascript
{
  "primaryType": "NegotiationOffer",
  "types": {
    "EIP712Domain": [
      { "name": "name",    "type": "string"  },
      { "name": "version", "type": "string"  },
      { "name": "chainId", "type": "uint256" }
    ],
    "NegotiationOffer": [
      { "name": "version",     "type": "uint256" },
      { "name": "resourceUrl", "type": "string"  },
      { "name": "scheme",      "type": "string"  },
      { "name": "network",     "type": "string"  },
      { "name": "asset",       "type": "string"  },
      { "name": "payTo",       "type": "string"  },
      { "name": "buyer",       "type": "address" },
      { "name": "calls",       "type": "uint256" },
      { "name": "unitAmount",  "type": "string"  },
      { "name": "expiresAt",   "type": "uint256" },
      { "name": "nonce",       "type": "bytes32" }
    ]
  }
}
```

`format: "jws"` is reserved and undefined in version 1.

### Verification order

A server MUST verify, cheapest first:

1. Body parses and validates against the offer schema.
2. `format` is in `info.formats`.
3. `resourceUrl`, `scheme`, `network`, `asset`, `payTo` match a resource this server serves.
4. `expiresAt > now` and `expiresAt - now` is within the entry's `maxTimeoutSeconds`.
5. `nonce` has not been seen for this `buyer`.
6. The signature recovers to `payload.buyer`. `buyer` is never trusted from the body alone.
7. The per-buyer and per-IP rate limits are not exceeded.

Only then does the server evaluate price.

---

## The decision

### Business outcomes are HTTP 200

Every well-formed, correctly signed, non-abusive offer receives `HTTP 200` and one of
three `decision` values. Business outcomes MUST NOT be encoded as `4xx`: a `REJECT` is a
completed negotiation round, and `4xx` would make it indistinguishable from a transport
error to proxies, retry logic and agent error handling.

```json
{
  "version": 1,
  "decision": "COUNTER_OFFER",
  "reason": { "code": "below_floor_for_volume", "message": "8000 is below the 10000 tier price for 5000 calls" },
  "counter": { "unitAmount": "9000", "calls": 5000, "validUntil": 1765680300 },
  "buyer": "0x1f2e3d4c5b6a798807162534435261708f9e0d1c"
}
```

| Field | Present | Description |
| --- | --- | --- |
| `version` | always | `1`. |
| `decision` | always | `ACCEPT` \| `COUNTER_OFFER` \| `REJECT`. |
| `reason` | always | `{code, message}`. Mandatory on every outcome, including `ACCEPT`. `code` is a stable token; `message` is human-facing. |
| `agreement` | `ACCEPT` | The resulting agreement (below). |
| `counter` | `COUNTER_OFFER` | `{unitAmount, calls, validUntil}`. |
| `quotedOffer` | `ACCEPT`, `COUNTER_OFFER` | The server-signed quote (below). |
| `buyer` | always | Echo of the signer, so the client can detect a response mismatch. |

### Agreement

```json
{
  "agreementId": "agr_01J9Z3K4M5N6P7Q8R9S0T1U2V3",
  "resourceUrl": "https://api.example.com/v1/text/extract",
  "scheme": "exact",
  "network": "eip155:8453",
  "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
  "buyer": "0x1f2e3d4c5b6a798807162534435261708f9e0d1c",
  "unitAmount": "8000",
  "calls": 5000,
  "callsRemaining": 5000,
  "validUntil": 1765680300,
  "binding": "requote",
  "boundTo": {
    "resourceUrl": "https://api.example.com/v1/text/extract",
    "scheme": "exact",
    "network": "eip155:8453",
    "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    "acceptIndex": 0,
    "buyer": "0x1f2e3d4c5b6a798807162534435261708f9e0d1c"
  }
}
```

`agreementId` MUST be unguessable and unique (at least 128 bits). It is an opaque handle,
not a secret, but a guessable id lets an unrelated party burn another buyer's quota.
`binding` selects the redemption profile.

`boundTo` MUST carry **all seven** fields shown above. A binding that omits a field
cannot be verified, and a server that accepts a partial binding is claiming a protection
it does not have. `buyer` is part of the binding for the same reason as the merchant
entry: the quote id names both *what is being bought* and *by whom*.

### `quotedOffer`

The server MUST return `quotedOffer` on `ACCEPT` and on `COUNTER_OFFER`, using the
`offer-receipt` signed-offer envelope (`format`, `payload`, `signature`).

- `payload.amount` is the agreed or countered `unitAmount`;
- `payload.calls` is the committed call count;
- `payload.validUntil` is an absolute Unix timestamp;
- all other payload fields are copied from the client's offer.

**The quoted terms MUST be signed.** A server MUST NOT communicate a negotiated price in
unsigned form.

**Expiry MUST be absolute.** A relative TTL cannot be verified offline, because the
verifier would have to trust the issuer's clock and the transport's latency.

**The signature MUST bind the terms:** `resourceUrl`, `scheme`, `network`, `asset`,
`payTo`, `amount` and `calls`.

A client MUST verify the signature before treating the terms as binding and MAY do so
offline.

---

## Redemption

Two profiles are defined. A server declares the profile it uses in `agreement.binding`.

### Profile A — `requote` (default, normative)

A server that implements this extension MUST make Profile A available and MUST NOT
require a client to use anything else to obtain a negotiated price.

The negotiated price is carried by the ordinary `accepts[].amount`, so existing
facilitators, spend caps, allowlists and receipt tooling work unmodified, and no new
`scheme` value enters the protocol.

The client presents the agreement id on the resource request:

```http
POST /v1/text/extract HTTP/1.1
X402-Negotiation-Id: agr_01J9Z3K4M5N6P7Q8R9S0T1U2V3
```

The server answers `402` as usual, with `accepts[0].amount` set to the agreed
`unitAmount` and `extensions["negotiation"].info` echoing the agreement:

```json
{ "version": 1, "agreementId": "agr_01J9Z...", "callsRemaining": 4999, "unitAmount": "8000" }
```

The client pays that amount through the ordinary scheme. The server decrements
`callsRemaining` on successful settlement and invalidates the agreement at zero or at
`validUntil`, whichever comes first.

A dedicated settlement scheme (for example `scheme: "negotiated"`) is out of scope: it
would require every facilitator to learn a second settlement mechanism for no gain.

### Profile B — `ceiling` (optional, secondary)

`accepts[0].amount` stays the list price and acts as the cap. The client echoes the
agreement in `PaymentPayload.extensions["negotiation"].info`:

```json
{ "version": 1, "agreementId": "agr_01J9Z...", "unitAmount": "8000", "calls": 5000 }
```

and the server settles at `unitAmount` (≤ cap). No new header and no re-quote round trip,
but the client must authorize the list price before it knows the negotiated one, which
collides with client-side spend caps. Profile B exists so a server already using `upto`
or `batch-settlement` can support negotiation without changing its settlement path.

### Binding of a quote id

A quote id MUST be bound to the merchant entry it was issued for, and the binding MUST
travel with it in `agreement.boundTo`: `(resourceUrl, scheme, network, asset, payTo,
acceptIndex)`.

A server MUST verify the entry it is about to serve matches `boundTo` and MUST refuse
with `409 quote_binding_mismatch` otherwise. Without this rule a quote issued for one
resource could be replayed against another at a price the buyer never agreed to.

**Every field of the tuple MUST be compared.** A server MUST NOT verify a subset —
checking `payTo`, `asset` and `network` but not `resourceUrl`, `scheme` or
`acceptIndex` is not a weaker form of this rule, it is a different and insufficient
one:

- `resourceUrl` is what stops a quote for `/v1/text/extract` being redeemed against
  `/v1/ocr` on the same host;
- `scheme` and `network` are what stop a quote agreed for `exact`/`eip155:8453` being
  redeemed as `upto` on another chain, where the facilitator would settle different
  terms than the buyer priced;
- `acceptIndex` is what stops a quote agreed against one entry of a multi-entry
  `accepts[]` being redeemed against a sibling entry with a different payTo.

A binding field that the server cannot compare MUST NOT be advertised as bound.

**The comparison MUST be against the entry actually being served**, not against the
entry the server wishes it were serving. In a server that serves several merchant
entries, the comparison is per-entry, and the quote id selects exactly one of them.

A quote id MUST also be bound to the buyer identity in the agreement. A server MUST
reject a redemption whose paying address differs from `agreement.buyer`, unless it has
established that the different identity is controlled by the same party.

**The payer MUST be the recovered signer, not a claimed field.** The server MUST recover
the signing address from the payment authorization and compare that address to
`agreement.buyer`. It MUST NOT trust a `buyer` field echoed in the request body, in a
header, or in the payment payload: those are attacker-controlled. Where a server
supports delegated or sponsored payment — a different address paying on the buyer's
behalf — the agreement MUST record the delegating buyer explicitly and the server MUST
verify the delegation, not infer it from the presence of a quote id.

**The buyer check MUST NOT consume the quote.** A redemption refused for a buyer
mismatch MUST leave `callsRemaining` unchanged and MUST NOT record the payment
authorization's nonce as used, so that the legitimate buyer can still redeem the quote
and the refused party's authorization is not silently burned. A server that records the
nonce before discovering the mismatch denies the legitimate buyer their own quote.

**A refused redemption MUST NOT leak the difference between "wrong buyer" and "no such
quote".** Servers SHOULD answer both with `409 quote_binding_mismatch` and SHOULD NOT
distinguish them in the response body.

### Advisory echo in `PaymentPayload`

In Profile A the quote id MAY be echoed in
`PaymentPayload.extensions.negotiation.info.agreementId`. The echo is an audit aid for
facilitators, receipt writers and auditors. It is **not** a price selector:

- the `X402-Negotiation-Id` header is authoritative and decides `accepts[].amount`;
- an echo that disagrees with the header MUST be refused with
  `409 quote_binding_mismatch`;
- an echo with no header MUST NOT be honoured as a price selector; the request is priced
  at the list price, and a payment built for the negotiated amount is refused as
  underpaying (`402 invalid_payment`).

A server that ignores the echo is still conformant: it loses auditability, not
correctness.

### Stale, unknown and exhausted quote ids

**No silent fallback.** When a presented quote id is unknown, expired or exhausted, the
server MUST NOT silently fall back to the list price: a client that asked for a
negotiated price would read that as a successful negotiation.

**Fresh challenge.** Instead the server MUST return a fresh `402` `PaymentRequired`
that:

- carries `accepts[].amount` at the current list price;
- still carries `extensions["negotiation"].info`;
- carries `info.reason` with one of `unknown_agreement`, `agreement_exhausted`,
  `offer_expired`, and `info.staleQuoteId` naming the offending id.

The status is `402`, not `4xx`: the request was well-formed and the *state* of the quote
failed.

### Settlement idempotency

A client that retries a settlement it has already sent MUST NOT be charged twice and
MUST NOT be told it is underpaying. Where the `payment-identifier` extension is in use,
a server MUST use it as the idempotency key:

- the first settlement with a given identifier proceeds normally;
- a repeat with the same identifier, the same amount **and the same payer** returns the
  original result, including the original `callsRemaining`, and consumes no additional
  call;
- a repeat with the same identifier and a different amount MUST be refused with
  `409 payment_identifier_conflict`;
- a repeat with the same identifier and the same amount but a different payer MUST be
  refused with `409 payment_identifier_payer_mismatch`.

The idempotency check MUST be evaluated **before** the payment nonce replay check,
because a legitimate retry reuses the same authorization nonce.

**The idempotency record is bound to its payer.** A server MUST NOT return a previously
produced settlement result to a request whose payer it has not established. The payer of
a request is the address recovered from the **verified** payment authorization — never a
claim in a header, never the identifier itself. A server MUST therefore:

1. verify the payment authorization before returning a cached result, and MUST NOT
   short-circuit on an identifier match alone;
2. bind the idempotency record to the payer that produced it, and compare the recovered
   payer against that binding;
3. refuse a mismatch with `409 payment_identifier_payer_mismatch`, without consuming a
   call, burning a nonce, or returning any part of the cached result;
4. refuse a request whose authorization does not verify with `402 invalid_payment`,
   whatever the identifier says.

Otherwise the identifier behaves as a bearer capability: any party that learns the
identifier value and the amount receives the original settlement result without paying
for it. An identifier is a key, not a credential.

### Atomic settlement

A server that decrements a committed call count MUST treat the decrement, the recording
of the payment authorization's nonce as used, and the recording of the idempotency result
as **one atomic operation**. These three facts MUST become visible together or not at
all.

The failure this prevents is specific. If the server checks `callsRemaining > 0` under a
lock, releases it, verifies the signature, and only then re-acquires the lock to
decrement, then two concurrent redemptions of the *last* remaining call can both pass
the check, both be answered `200`, and one decrement is lost. The buyer receives two
settled results for one committed call, and the server has silently over-promised
capacity.

The same window exists between the idempotency lookup and the idempotency write: two
concurrent retries of the same `payment-identifier` can both miss the record and both
consume a call.

Therefore:

- the remaining-call check, the decrement, the nonce reservation and the idempotency
  record MUST be committed in a single critical section;
- the payment signature MUST be verified **before** that critical section is entered, so
  that no lock is held across expensive work — but the nonce MUST NOT be recorded as
  used until that section commits it;
- a server MAY hold a reservation across an external facilitator call rather than
  committing immediately, in which case the reservation MUST be released if the
  settlement fails, and the release MUST be atomic with the failure;
- the response returned to a retried request MUST be the original response, including
  the original `callsRemaining`, and MUST NOT consume an additional call.

A server that cannot make this atomic MUST NOT expose a committed call count. The
guarantee is the point of the extension: a committed call count that a concurrent
redemption can overrun is worse than no commitment at all, because the buyer has
priced against it.

**Nonces MUST be reserved, not burned.** Verification alone has no side effect. A server
that records the nonce as used during signature verification denies a legitimate retry
that reuses the same authorization, and — because the idempotency check must run before
the nonce replay check — breaks the retry contract above.

---

## State machine

```
   402 + extensions["negotiation"]
IDLE ─────────────────────────────────────► ADVERTISED
                                                │ client POSTs offer
                                                ▼
                                             OFFERED
                              ┌─────────────────┼─────────────────┐
                      ACCEPT  │      COUNTER_OFFER                │ REJECT
                              ▼                 │                 ▼
                           AGREED ◄─────────────┘ (client re-signs  REJECTED
                              │                    counter, new nonce)
               redeem n ≤ calls│
                              ▼
                          REDEEMED ──callsRemaining == 0──► EXHAUSTED
                              │
                  validUntil < now
                              ▼
                           EXPIRED
```

State is server-local. Nothing is written onchain and a facilitator plays no part in it.

---

## Error handling

Protocol errors (request itself is invalid or abusive) use `4xx`:

| HTTP | `error.code` | When |
| --- | --- | --- |
| `400` | `malformed_offer` | Body is not a valid offer (schema violation) or too large. |
| `400` | `offer_expired` | `expiresAt <= now`, or beyond the allowed window. |
| `401` | `bad_signature` | Signature does not recover to `payload.buyer`. |
| `409` | `duplicate_nonce` | `(buyer, nonce)` already seen. |
| `409` | `quote_binding_mismatch` | Quote id issued for different terms, bound to a different buyer, or header and payload echo disagree. |
| `409` | `payment_identifier_conflict` | A `payment-identifier` was reused with a different amount. |
| `409` | `payment_identifier_payer_mismatch` | A `payment-identifier` was replayed by a payer other than the one the record is bound to. |
| `415` | `unsupported_format` | `format` not in `info.formats`. |
| `422` | `resource_not_negotiable` | The offer's `(resourceUrl, scheme, network, asset, payTo)` does not match a negotiable resource the server serves. |
| `429` | `rate_limited` | Per-buyer or per-IP budget exceeded. MUST include `Retry-After`. |
| `503` | `negotiation_unavailable` | Server temporarily not accepting offers. |

A payment that fails verification on the resource request is answered with `402` and
`error.code = "invalid_payment"`, as in ordinary x402.

Business codes inside a `200` `reason.code`:

`accepted_at_tier`, `accepted_above_floor`, `below_floor`, `below_floor_for_volume`,
`above_list_price`, `volume_below_minimum`, `volume_above_maximum`,
`resource_not_negotiable`.

An offer **above** the list price is a client bug, not a windfall: the server MUST
counter-offer down to the list price rather than accept it.

**Client fallback rule.** If negotiation fails for any reason — `503`, `429`, `REJECT`,
an unreachable `offerEndpoint` — the client MUST still be able to proceed at the list
price from the original `402`. Negotiation MUST NOT become a hard dependency of the
payment path.

---

## Security considerations

| Threat | Mitigation |
| --- | --- |
| Forged offer | Signature over the full payload; `buyer` recovered from the signature; rate limits keyed on the recovered address. |
| Replay | `nonce` unique per buyer, TTL-scoped. |
| Cross-resource replay | `resourceUrl`, `asset`, `payTo`, `network`, `scheme` are inside the signed payload and matched against the served resource. |
| Option-holding | `expiresAt` bounded to `maxTimeoutSeconds`; `expiresIn` SHOULD be minutes. |
| DoS via signature work | Cheap checks first; rate limit before recovery; cap body size (e.g. 8 KiB). |
| DoS via negotiation spam | Per-buyer and per-IP token buckets. A signed offer costs the sender a key, not money; see "Known limitations". |
| Quota burn | Agreements are per-buyer and require that buyer's signature; `callsRemaining` decrements only on settlement. |
| Price probing | The floor and tiers are public by construction; anything the server does not want public MUST NOT appear in `volumeTiers`. |
| Clock skew | `expiresAt` and `validUntil` are absolute; servers SHOULD allow ≤ 60 s skew. |
| Integer surprises | `unitAmount` is a decimal string; `calls × unitAmount` MUST be computed in arbitrary precision and bounded by `maxCalls`. |
| Quote id replayed on another resource or merchant | `agreement.boundTo` check, `409 quote_binding_mismatch`. |
| Stale quote silently charged at list price | Forbidden; fresh `402` with `info.reason`. |
| Retried settlement charged twice | `payment-identifier` idempotency, evaluated before the nonce replay check. |
| Free settlement via a leaked identifier | The idempotency record is bound to the payer recovered from the verified authorization; a cached result is returned only to that payer. An identifier is a key, not a credential. |
| Tampered counter-offer | Counter-offer carried in the same signed `quotedOffer` envelope. |

### Known limitations (stated plainly)

1. **Commitments are unenforceable.** `calls` binds no funds; a buyer may negotiate a
   volume tier and consume less. Recourse requires escrow or clawback, which are
   settlement-layer concerns and out of scope.
2. **Adverse selection.** Buyers with high willingness-to-pay do not negotiate; a server
   that accepts every offer at its floor earns the floor from exactly the customers it
   could have charged more.
3. **Free negotiation is free to abuse.** Whether negotiation requests should themselves
   cost money is unresolved: free is zero-friction but Sybil-spammable (key generation is
   free); paid adds a payment round trip before payment plus a refund path. Version 1
   bounds the damage instead: per-IP caps, short `expiresIn`, and optional
   volume thresholds for participation.
4. **No buyer privacy.** Under `eip712` the buyer's address is the negotiation identity
   and is linkable across resources on the same server.
5. **Volume splitting.** Under `cumulative` scope, a buyer may split identities to unlock
   a tier it has not earned; `commitment` scope avoids this.

### Out of scope

Refunds, chargebacks, dispute arbitration, escrow, slashing, reputation, delivery proof
and buyer identity systems are **not** part of negotiation. They belong to settlement
(`auth-capture`, `clearing`) or to an application layer above x402. Negotiation decides a
price; it does not move funds.

---

## Compatibility

| Concern | Behaviour |
| --- | --- |
| Server without the extension | Unchanged. No new fields, no new endpoints. |
| Client without the extension | Ignores `extensions["negotiation"]`; sees the ordinary 402. |
| Facilitator | Unchanged. Profile A settles an ordinary `accepts[].amount` under `exact`. |
| Other extensions | Composes with `payment-identifier` (idempotency) and `offer-receipt` (signed-offer envelope). |
| x402 v1 | Not addressed; this extension relies on v2 `extensions` and `accepts[]`. |

---

## Open questions

1. **Offer signature.** This document uses a standalone EIP-712 envelope so an offer is a
   durable artifact verifiable offline. The alternative is RFC 9421 via the existing
   `http-message-signatures` extension, which signs the HTTP request rather than the
   terms. Reuse argues for RFC 9421; durability argues against it. Transport
   authentication could be layered on the POST regardless.
2. **`offer-receipt` overlap.** The server-side `quotedOffer` uses the `offer-receipt`
   envelope, but `offer-receipt`'s `amount` means the amount for an `accepts[]` entry
   (per call here). Should `offer-receipt` gain an optional quantity field, or should
   the agreement remain the quantity carrier?
3. **`expiresIn` vs absolute `validUntil` in the advertisement.** The advertisement uses
   relative `expiresIn` for decisions, while signed quotes use absolute `validUntil`.
   Should the advertisement also be signed so it can be cached and verified offline?
4. **Does negotiation belong in the core spec as an extension, and if so should the
   optional Profile B (`ceiling`) remain, or should only Profile A (`requote`) be
   standardised?**

---

## Where this is being discussed

| Venue | Link |
| --- | --- |
| Feature issue with the review thread | https://github.com/x402-foundation/x402/issues/4710 |
| This pull request | https://github.com/x402-foundation/x402/pull/4749 |
| Technical Steering Committee agenda topic | https://github.com/x402-foundation/tsc/issues/23 |
| Full draft, schemas and a reference implementation | https://github.com/oleenwang/x402-negotiation |

A short answer to any one of the open questions above, in the issue, is more useful than a
merge. Closing the proposal as "not planned" is a perfectly good outcome for a proposal.
