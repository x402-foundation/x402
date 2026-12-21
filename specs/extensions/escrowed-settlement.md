# Extension: `escrowed-settlement`

## Summary

The `escrowed-settlement` extension lets a `402 Payment Required` response
point at an **external escrow agreement** instead of (or in addition to) an
immediate transfer. The client funds the agreement — funds lock in a smart
contract, not with the server — and the server delivers once it can verify,
on-chain or through the agreement provider's public verifier, that the
agreement is funded on the advertised terms. Release, refund, and dispute
then follow the agreement's conditions (arbiter decision, optimistic veto
window, milestone attestation, expiry refund, …) rather than the HTTP
request/response cycle.

This extension is **settlement-rail agnostic**: it standardizes how a 402
challenge advertises an escrow agreement and how the client proves funding.
It does not standardize the escrow contract itself. A concrete provider
binding is given in [Appendix A](#appendix-a-timotheia-binding) (Timotheia
agreements); other escrow providers can publish bindings in the same shape.

### Why not `exact` or `auth-capture`?

- `exact` settles immediately and irrevocably. It cannot express "pay when
  the work is accepted", a dispute window, or an automatic refund on
  non-delivery.
- `auth-capture` holds an authorization the *facilitator* later captures,
  voids, or refunds. The hold, its conditions, and its lifetime live inside
  the facilitator's flow; there is no independently verifiable agreement
  object a third party (arbiter, evaluator, auditor) can inspect or act on,
  and no condition language beyond capture/void/refund.
- `escrowed-settlement` references an agreement that exists independently
  of the HTTP exchange: either party — and a named arbiter — can verify its
  state without trusting the server or the facilitator, conditions can be
  richer than a single capture decision (panel vote, cooling-off veto,
  price/time triggers), and expiry refund does not depend on the server
  being online.

### Use cases

- Paying an unknown agent for work or data that takes longer than one HTTP
  request: fund escrow, deliver, release on acceptance or after a veto
  window.
- Marketplaces where a neutral arbiter must be able to release or refund.
- High-value API calls where the buyer requires a dispute window before
  funds become final.

---

## `PaymentRequired`

The server advertises the extension in the `402` response. `info` describes
the agreement the client must fund; `schema` is the JSON Schema for `info`.

```json
{
  "x402Version": 2,
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "5000000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x1111111111111111111111111111111111111111"
    }
  ],
  "extensions": {
    "escrowed-settlement": {
      "info": {
        "required": false,
        "provider": "timotheia",
        "agreementId": "89",
        "network": "eip155:8453",
        "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "amount": "5000000",
        "payTo": "0x1111111111111111111111111111111111111111",
        "escrowContract": "0x09B8a527bb6a9f1bee5f5334acd849011e9067bF",
        "conditions": [
          { "type": "optimistic", "windowSeconds": 86400 }
        ],
        "expiresAt": 1798122124,
        "verifyUrl": "https://api.timotheia.com/api/v1/agreements/89?chain=base"
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "required": { "type": "boolean" },
          "provider": { "type": "string" },
          "agreementId": { "type": "string" },
          "network": { "type": "string" },
          "asset": { "type": "string" },
          "amount": { "type": "string", "pattern": "^[0-9]+$" },
          "payTo": { "type": "string" },
          "escrowContract": { "type": "string" },
          "conditions": { "type": "array", "items": { "type": "object" } },
          "expiresAt": { "type": "integer" },
          "verifyUrl": { "type": "string", "format": "uri" }
        },
        "required": ["provider", "agreementId", "network", "asset", "amount", "payTo"]
      }
    }
  }
}
```

A server MAY advertise `escrowed-settlement` alongside ordinary `accepts`
entries (client chooses immediate or escrowed settlement), or as the only
way to pay (`required: true` and no usable `accepts` entry). A server that
sets `required: true` MUST NOT also settle the same request through an
immediate scheme.

### `info` fields

| Field | Type | Required | Meaning |
|---|---|---|---|
| `required` | boolean | no (default `false`) | Escrow is the only accepted settlement for this resource. |
| `provider` | string | yes | Escrow provider / binding identifier, e.g. `timotheia`. Clients MUST ignore providers they do not implement. |
| `agreementId` | string | yes | Provider-scoped identifier of the agreement to fund. Opaque to generic clients. |
| `network` | string | yes | CAIP-2 network the agreement lives on, e.g. `eip155:8453`. |
| `asset` | string | yes | Asset contract/mint address, in the network's canonical form. |
| `amount` | string | yes | Amount to lock, in the asset's smallest unit, decimal string. MUST equal the amount the agreement will hold for `payTo`. |
| `payTo` | string | yes | Beneficiary of the agreement on release. |
| `escrowContract` | string | no | Contract holding the funds, when the binding has a single well-known escrow contract per network. |
| `conditions` | array | no | Human/machine-readable summary of release conditions. Advisory: the agreement itself is authoritative (see Verification). |
| `expiresAt` | integer | no | Unix seconds after which the agreement can no longer be funded or released and refund becomes available. |
| `verifyUrl` | string | no | Public URL returning the agreement's current state. A hint only; see Security Considerations. |

The `amount`, `asset`, `payTo`, and `network` in `info` MUST match the
corresponding `accepts` entry when the server offers the same purchase both
ways, so a client can compare rails without re-pricing.

---

## `PaymentPayload`

After funding the agreement, the client retries the request and echoes the
extension with a funding proof:

```json
{
  "x402Version": 2,
  "extensions": {
    "escrowed-settlement": {
      "info": {
        "provider": "timotheia",
        "agreementId": "89",
        "fundingTx": "0xabc123…",
        "payer": "0x2222222222222222222222222222222222222222"
      },
      "schema": { "…": "same schema as advertised" }
    }
  }
}
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `provider` | string | yes | MUST equal the advertised `provider`. |
| `agreementId` | string | yes | MUST equal the advertised `agreementId`. |
| `fundingTx` | string | no | Transaction that funded the agreement, when funding is a discrete transaction. |
| `payer` | string | no | Address that funded the agreement (the refund beneficiary on expiry). |

The payload is a *pointer*, not a proof: the server MUST verify funding
itself (next section) and MUST NOT deliver based on `fundingTx` or
`verifyUrl` alone.

---

## Verification

Before delivering, the server MUST establish, from a source it trusts
(its own chain reads, or the provider's verifier over an authenticated
channel), that:

1. The agreement `agreementId` exists on `network` under `provider`.
2. It is in a **funded** state (funds locked, not merely created/quoted).
3. The locked `amount` and `asset` are at least / exactly the advertised
   values, and the release beneficiary is `payTo`.
4. Its conditions and `expiresAt` match what was advertised — in
   particular, the client must not be able to substitute an agreement with
   a weaker condition set (e.g. instant self-release) or a shorter dispute
   window than advertised.
5. The agreement has not already been consumed for a different resource
   delivery. Servers SHOULD bind `agreementId` to the resource (path +
   method + a request fingerprint, cf. `payment-identifier`) and return
   `409 Conflict` on reuse for a different purchase.

If verification fails, the server responds `402` again with a fresh
challenge (and SHOULD include an `error` describing the mismatch). If the
agreement is funded but a condition precedent to delivery is still pending
(e.g. arbiter confirmation), the server MAY respond `202 Accepted` with the
agreement reference and deliver asynchronously.

## Settlement

Settlement is the agreement's own lifecycle, outside the HTTP exchange:

- **Release**: when the agreement's conditions are satisfied (acceptance,
  arbiter/panel decision, veto window lapsing, …), funds move to `payTo`.
  Who may trigger release is defined by the binding; it MUST NOT require
  the client's further signature unless the conditions say so.
- **Refund**: on expiry, rejection, or arbiter decision for the payer,
  funds return to the funding `payer` address. Refund after expiry SHOULD
  be triggerable by anyone, so a disappearing server cannot strand funds.
- **Dispute**: during any advertised dispute/veto window, the payer (or
  named arbiter) can block release per the binding's rules.

The server SHOULD expose the agreement state to the client (e.g. via
`verifyUrl` or a `SettlementResponse` extension echo) so both sides can
follow release/refund without provider-specific tooling. Facilitators MAY
offer verification of `escrowed-settlement` payloads as a service, but a
facilitator is not required: the agreement is publicly verifiable.

## Error handling

| Scenario | Response |
|---|---|
| Extension required, client paid via immediate scheme only | `402` with fresh challenge |
| `agreementId` unknown / not funded | `402`, `error: "agreement_not_funded"` |
| Funded amount/asset/beneficiary mismatch | `402`, `error: "agreement_terms_mismatch"` |
| Conditions weaker than advertised | `402`, `error: "agreement_terms_mismatch"` |
| Agreement already consumed for another resource | `409 Conflict` |
| Agreement expired before delivery | `402` with a new agreement advertised |
| Funded, condition precedent pending | `202 Accepted` (optional) |

## Security considerations

- **Verify, don't trust pointers.** `verifyUrl`, `fundingTx`, and the
  `conditions` summary are hints. A malicious client can point at someone
  else's funded agreement, an agreement on a look-alike contract, or one
  whose conditions release back to itself. The checks in
  [Verification](#verification) are the security boundary.
- **Terms binding.** The advertised `amount`/`asset`/`payTo`/`network`/
  `expiresAt` and condition summary MUST be compared against the actual
  agreement. Escrow that releases on weaker terms than advertised is not
  payment.
- **Replay / double-spend of one agreement.** One funded agreement pays for
  one delivery unless the binding explicitly supports splitting. Bind
  `agreementId` to the delivered resource.
- **Expiry races.** Do not deliver against an agreement that expires before
  the dispute window the server relied on has run; check `expiresAt`
  against delivery time, not challenge time.
- **Provider trust.** The client trusts the escrow contract and the named
  arbiter, not the server. Clients SHOULD surface `provider`,
  `escrowContract`, conditions, and expiry to the user/agent policy before
  funding, and MUST NOT fund an agreement whose beneficiary or amount
  differs from the challenge they accepted.
- **No custody by the server.** Servers MUST NOT ask the client to fund an
  agreement whose release beneficiary is an address the server can drain
  outside the advertised conditions.

## Conformance checklist

A server claiming `escrowed-settlement` support:

- [ ] Advertises `info` + `schema` as above; amounts as decimal strings.
- [ ] Verifies funded state, amount, asset, beneficiary, conditions, expiry
      from a trusted source before delivering.
- [ ] Binds each `agreementId` to one delivery; `409` on conflicting reuse.
- [ ] Returns the documented errors; never delivers on pointer alone.

A client claiming support:

- [ ] Ignores unknown `provider` values; never funds a mismatched agreement.
- [ ] Checks beneficiary/amount/conditions/expiry against the challenge
      before funding.
- [ ] Echoes `provider` + `agreementId` (and `fundingTx`/`payer` when
      available) on retry.

---

## Appendix A: Timotheia binding

Timotheia is a non-custodial settlement layer whose *agreements* are
programmable escrows (arbiter escrow, optimistic veto window,
confirmed-with-cooling, panel / two-of-three, milestones, time/price/balance
triggers, …) on EVM chains and Solana. It maps onto this extension as:

| Extension field | Timotheia |
|---|---|
| `provider` | `"timotheia"` |
| `agreementId` | Agreement id returned by `POST /api/v1/agreements` (or an x402 prepare call) |
| `network` | CAIP-2 of the agreement chain (`eip155:8453` Base, `eip155:4663` Robinhood Chain, …) |
| `escrowContract` | The chain's Timotheia agreement contract |
| `conditions` | The agreement's condition list (e.g. `optimistic` with its veto window, `arbiter`, `panel` k-of-n) |
| `expiresAt` | Agreement expiry; after it, release is impossible and anyone can refund the payer |
| `verifyUrl` | `GET https://api.timotheia.com/api/v1/agreements/{id}?chain={chain}` |

Flow: the server creates (or quotes) an agreement naming itself `payTo` and
advertises it in the 402 challenge; the client funds it with the
transactions the Timotheia API returns (approve + create/fund), then retries
with the extension echo; the server reads the agreement state from the API
or chain and delivers once funded on the advertised terms. Release follows
the agreement conditions — e.g. an optimistic agreement auto-releases after
its veto window unless the payer objects, and a keeper releases satisfied
agreements and refunds expired ones, so neither side must stay online.

Reference client and server examples:
`examples/typescript/servers/escrowed-settlement/` and
`examples/typescript/clients/escrowed-settlement/`.

## Appendix B: Relation to other extensions

- `payment-identifier`: orthogonal; combine to deduplicate retries of the
  funding proof.
- `offer-and-receipt`: the receipt can reference the `agreementId` as the
  settlement object.
- `sign-in-with-x`: orthogonal identity layer.
