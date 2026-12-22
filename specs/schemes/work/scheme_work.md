# Scheme: `work`

The `work` scheme lets a client pay for access to a resource through
computation. The client needs no funded wallet. The resource server issues
a proof-of-work job bound to a beneficiary. The beneficiary receives
independently verifiable work and can, for example, submit eligible
solutions for mining rewards.

Each proof can pay for at most one request. Settlement is independent of
any subsequent reward and does not guarantee one. A server MAY offer
`work` alongside other schemes in the same `accepts` array.

## Payment envelope

The scheme uses the [x402 v2 messages](../../x402-specification-v2.md#5-types).
Each `PaymentRequirements` entry offers one job at one price. A work
profile defines how to construct and evaluate a proof. The server MUST
offer different profiles as separate entries in `PaymentRequired.accepts`.

| Field | Meaning |
| --- | --- |
| `scheme` | MUST be `"work"`. |
| `network` | CAIP-2 identifier of the network whose proof rules apply. |
| `asset` | Versioned work profile identifier defined by the network. One hash is one evaluation of that profile's proof function. |
| `amount` | Expected number of hashes required for payment under that profile, represented as a base-10 integer string. |
| `payTo` | Beneficiary to whom the challenge binds the work. |
| `maxTimeoutSeconds` | Maximum time allowed to complete payment. |
| `extra` | Payment flow and network-defined parameters for the job. |

The client MUST check that it supports the offered `network` and `asset`
before solving. Equal amounts under different profiles can have different
costs. Clients SHOULD set price limits per network and asset and enforce
their own computation and time limits while solving.

## Optional profile selection

On the unpaid request, the client MAY send `profiles`, a nonempty list of
work profile identifiers it can solve. Each identifier MUST be a nonempty
string of visible ASCII characters excluding commas. Matching is exact and
case-sensitive. Order and duplicates have no effect. Clients MAY omit
the list to avoid disclosing their capabilities. See the
[HTTP](../../transports-v2/http.md#work-profile-selection)
and [MCP](../../transports-v2/mcp.md#work-profile-selection) encodings.

Servers MAY ignore the hint. If it is missing, malformed or ignored, the
server offers its usual payment options. Before issuing jobs, a server
honoring the hint MUST restrict work offers to profiles the client lists,
the server accepts for the operation and the facilitator supports on the
offered network. Unknown identifiers do not match. The server MUST set
prices itself and preserve other schemes. If filtering excludes every payment
option, the server MUST report no match through the transport without
issuing a job or executing the operation.

The hint applies only to offer selection. The server MUST ignore it when
matching a paid retry, even if the client changes or omits it.

## Payment flow

`work` MUST use the [`upfront` flow](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models).
The server MUST offer an unexpired job issued for the requested operation.
The client MUST copy the selected requirement unchanged into
`PaymentPayload.accepted` and put the network-defined proof in
`PaymentPayload.payload`. The server MUST check the paid retry against
the original offer. Settlement validates and atomically claims the proof
before the resource handler runs. The flow omits a separate `/verify`
call because concurrent requests could all pass a read-only check with
the same proof.

The server MUST NOT run the handler unless settlement succeeds for that
request. If the handler fails, the proof remains consumed. This scheme
defines no refund.

## Core Properties (MUST)

These requirements apply to every network and to servers that self-facilitate.

### Job Authenticity

The facilitator MUST verify that the job came from an authorized issuer,
was issued for the advertised network and `payTo`, and matches the original
payment terms. It MUST reject forged or altered jobs. Evidence MAY include
trusted issuer records or an authenticated issuer attestation.

### Request Binding

Before settlement, the resource server MUST establish that the proof
corresponds to an offer issued for the requested operation and its payment
terms. It MUST derive the operation from the actual request and check it
against trusted server state or authenticated issuer evidence. Client-supplied
requirements alone MUST NOT establish issuance or request binding.

### Proof Validity and Freshness

The facilitator MUST independently verify that the proof solves the issued
job at the difficulty required by `amount`. At claim time it MUST reject
expired jobs and any jobs invalidated under the network specification.
Each network MUST state whether any event invalidates a job before expiry
and, if so, how the facilitator checks for it.

### Single-Use Claim

The facilitator MUST atomically claim each valid proof at most once, including
across concurrent requests and restarts. A replay MUST fail settlement.
Distinct valid proofs for the same job MAY settle independently.

## Settlement response

A successful `SettlementResponse` MUST copy `network` and `amount` from the
offer, identify the settled work in `transaction`, and omit `payer`.

### Lost responses

If the server cannot confirm that settlement succeeded for this request,
it MUST NOT run the handler. A timeout can occur after the facilitator
claims the proof. A duplicate rejection cannot authorize execution.

While the outcome is unknown, the client SHOULD NOT automatically pay
again for the same operation. If the server cached the result using the
[`payment-identifier` extension](../../extensions/payment_identifier.md),
the client can retry with the same request, identifier and payload to
recover that result without executing the operation again. If the proof
was consumed and the result cannot be recovered, the client loses the
work even if the handler never ran.

## Network specifications

Each network specification MUST define its profile identifiers,
how `amount` determines difficulty for each profile,
how jobs and proofs are encoded, how the server binds offers to requests,
and how the facilitator authenticates jobs, checks freshness and beneficiary
binding, and identifies a proof for replay protection. It MUST also define
capability discovery, verification limits, the settlement identifier, and errors.
