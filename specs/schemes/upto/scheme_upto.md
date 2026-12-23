# Scheme: `upto`

## Summary

`upto` is a scheme that authorizes a transfer of up to a **maximum amount** of funds from a client to a resource server. The actual amount charged is determined at settlement time based on resource consumption during the request.

This scheme is ideal for usage-based pricing models where the final cost is not known until after the resource has been consumed.

## Example Use Cases

- Paying for LLM token generation (charge per token generated)
- Bandwidth or data transfer metering (charge per byte transferred in a single request)
- Dynamic compute pricing (charge based on actual resources consumed)

## Payment Flow

`upto` cannot use `upfront` because the settled amount is known only after the route handler runs, so settlement cannot precede resource execution.

## Core Properties (MUST)

The `upto` scheme MUST enforce the following properties across ALL network implementations:

### 1. Single-Use Authorization

Each authorization MUST be settled at most once. A nonzero settlement consumes the authorization and
cannot be reused. A zero-charge outcome that submits no onchain transaction leaves the authorization
unconsumed and usable until its validity deadline unless the network-specific mechanism cancels it.

- Rationale: A successful nonzero settlement must have one payment outcome. A zero-charge outcome
  need not consume an authorization when no payment transaction is submitted.
- Implementation: Each network-specific spec MUST define replay protection for nonzero settlements
  and document its zero-charge behavior.

### 2. Time-Bound Authorization

Each authorization MUST have explicit validity time constraints:

- **Start time** (`validAfter`): Authorization is not valid before this timestamp
- **End time** (`deadline`): Authorization expires after this timestamp

- Rationale: Limits exposure window for unused authorizations and ensures timely settlement.
- Implementation: Each network-specific spec MUST define how these time bounds are enforced.

### 3. Recipient Binding

The authorization MUST cryptographically bind the recipient address. The server/facilitator cannot redirect funds to a different address than what the client signed.

- Rationale: Prevents malicious facilitators from stealing funds.
- Implementation: Each network-specific spec MUST define how the recipient is bound.

### 4. Maximum Amount Enforcement

The settled amount MUST be less than or equal to the authorized maximum.

- The settled `amount` MUST be `<=` the authorized maximum
- The settled `amount` MAY be `0` (no charge if no usage occurred)

### 5. Phase-Dependent `amount` Semantics in `PaymentRequirements`

In the x402 protocol, the verify and settle requests share the same `PaymentPayload` and `PaymentRequirements` types. In the `upto` scheme, the `amount` field of `PaymentRequirements` is **phase-dependent** for server-to-facilitator communication:

- At **verification** time, `amount` represents the **maximum** amount the client authorizes.
- At **settlement** time, `amount` represents the **actual amount to settle**, which MUST be less than or equal to the previously authorized maximum.

The actual settled amount is communicated by the resource server to the facilitator via the `amount` field in the settlement-time `PaymentRequirements`. This allows the resource server to determine the final charge based on actual resource consumption (e.g., tokens generated, bytes transferred) and communicate it to the facilitator without requiring additional fields or a separate settlement type.

- Rationale: Reusing the existing `PaymentRequirements` type for both phases keeps the protocol simple and avoids introducing settlement-specific message types. The `amount` field naturally maps to "how much" in both contexts — "how much is authorized" at verification time and "how much to charge" at settlement time.
- Implementation: The resource server MUST set the `amount` field in the `PaymentRequirements` passed to the facilitator's settle endpoint to the desired settlement amount. The facilitator MUST verify that this amount does not exceed the authorized maximum from the client's signed authorization. **Critically, the facilitator MUST re-verify the client's signature using the signed maximum, not the settlement-time `requirements.amount`.** See the network-specific specs (e.g., [`scheme_upto_evm.md`](./scheme_upto_evm.md)) for the exact procedure.

## Delivery-Before-Settlement Risk

This section applies to the `authorization` payment flow, where the client signs before the
resource executes and funds move only at settlement. It does not apply to an `escrow` flow, where
funds are locked before the handler runs.

In the `authorization` flow, verification does not reserve funds or make a later settlement
inevitable. Before settlement, a client may move funds, revoke an allowance or authorization, or
consume a single-use nonce through another valid path. A resource server that delivers work before
settlement bears this non-payment risk.

Servers SHOULD bound unpaid exposure, re-verify immediately before expensive or irreversible work,
and settle as soon as the charge is known. Network-specific settle-time checks and simulations remain
mandatory but cannot eliminate state changes that occur after verification.

## Out of Scope

The following patterns are NOT supported by `upto` and would require different schemes:

- **Multi-settlement / streaming**: Settling the same authorization multiple times (e.g., pay-per-chunk streaming)
- **Recurring payments**: Automatic periodic charges without new authorizations
- **Open-ended allowances**: Authorizations without time bounds or single-use constraints

## Network-Specific Implementation

Network-specific rules and implementation details are defined in the per-network scheme documents:

- Stellar: See [`scheme_upto_stellar.md`](./scheme_upto_stellar.md)
- EVM chains: See [`scheme_upto_evm.md`](./scheme_upto_evm.md)
- Casper network: See [`scheme_upto_casper.md`](./scheme_upto_casper.md)
