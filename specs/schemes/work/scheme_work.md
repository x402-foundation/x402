# Scheme: `work`

A client pays for a resource by solving a proof-of-work challenge (a job)
issued for the resource server. Each proof can pay for at most one request.
The client does not need a funded wallet. A server MAY offer `work` alongside
other schemes in the same `accepts` array.

## Payment envelope

The scheme uses the [x402 v2 messages](../../x402-specification-v2.md#5-types).
Each `PaymentRequirements` entry describes one offer.

| Field | Meaning |
| --- | --- |
| `scheme` | MUST be `"work"`. |
| `network` | CAIP-2 identifier of the network whose proof rules apply. |
| `asset` | MUST be `"hash"`. One unit represents one evaluation of the network's proof function. |
| `amount` | Nominal expected number of proof evaluations, encoded as a positive decimal integer string. |
| `payTo` | Beneficiary to whom the challenge binds the work. |
| `maxTimeoutSeconds` | Maximum time allowed to complete payment. |
| `extra` | Payment flow and network-defined parameters for the job. |

The client MUST copy the selected requirement unchanged into
`PaymentPayload.accepted` and put the network-defined proof in
`PaymentPayload.payload`. The client SHOULD enforce its own computation and
time limits before and during solving.

## Payment flow

`work` MUST use the [`upfront` flow](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models).
The server MUST issue a fresh job and check the paid retry against the
original offer. Settlement validates and atomically claims the proof before
the resource handler runs. The flow omits a separate `/verify` call because
concurrent requests could all pass a read-only check with the same proof.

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

### Proof Validity and Freshness

The facilitator MUST independently verify that the proof solves the issued
job at the difficulty required by `amount`. It MUST reject jobs that have
expired or been invalidated before the claim.

### Single-Use Claim

The facilitator MUST atomically claim each valid proof at most once, including
across concurrent requests and restarts. A replay MUST fail settlement.
Distinct valid proofs for the same job MAY settle independently.

## Settlement response

A successful `SettlementResponse` MUST copy `network` and `amount` from the
offer, identify the settled work in `transaction`, and omit `payer`. Any
subsequent mining reward is independent of payment success.

## Network specifications

Each network specification MUST define how `amount` determines difficulty,
how jobs and proofs are encoded, and how the facilitator authenticates jobs,
checks freshness and beneficiary binding, and identifies a proof for replay
protection. It MUST also define capability discovery, verification limits,
the settlement identifier, and errors.
