# Scheme: `split`

## Summary

`split` transfers a specific amount from a client and divides it, in one settlement, between the
resource server's recipient and one fee recipient. The client authorizes the total once, and that
authorization commits to the split: both recipients and both amounts. After the client has signed,
nobody can change the recipients, take more from the client, or pay the merchant less.

Where `exact` pays one party, `split` pays two, and the second is paid by the client's own
authorization, not by an arrangement between the resource server and whoever settles.

## Example use cases

- a facilitator or relay recovering the gas cost of each settlement, with no account between it
  and the resource server;
- a marketplace taking a commission on each sale;
- a managed payment gateway charging a per-payment service fee.

## Payment flow

By default, `split` uses the `authorization` payment flow (verify → resource → settle): the payment
is verified before the resource executes and settled afterward.

`split` MAY also use the `upfront` payment flow (settle → resource → respond) when the resource
needs payment finality before execution.

## Core properties

1. **One signature, one split.** The client's signature fixes the total, the merchant and the fee
   recipient, the least the merchant receives, the most the fee can be, and the resource server's
   reference for the purchase. The fee recipient is either a named address or whoever submits the
   settlement.
2. **`payTo` is the party that is paid.** `payTo` is the merchant, as in every other x402 scheme.
   The fee is carried in `extra`.
3. **The submitter cannot redirect the payment.** Whoever submits a settlement, the client's funds
   go where the client's signature says.
4. **A client without support signs nothing.** The mechanism MUST be requested as
   `scheme: "split"` and MUST NOT be expressed as an asset transfer method of `exact`.
5. **Support is advertised.** A resource server MUST NOT issue a `split` requirement unless the
   facilitator it uses advertises the scheme for that network.
6. **The merchant's amount is a floor and the fee a ceiling.** A settlement takes exactly the
   committed total from the client and pays all of it to the merchant and the fee recipient, or
   does nothing. The fee recipient receives at most the committed fee, so the merchant receives
   at least the total less that fee.
7. **Settlement is idempotent.** A payment that has settled is reported as settled to every
   request, whoever submitted it. Settlement establishes that the payment was made. Whether it
   has already bought something is for the resource server to track.

A resource server MAY offer a `split` entry and a plain `exact` entry in the same `accepts` array.
A client without `split` support can then pay through `exact`.

## Relationship to other schemes

`exact` defines an optional `extra.splits` array, which is network-agnostic in shape and currently
encoded only for Solana. There the client signs the whole transaction, with a transfer for each
leg, and the fee payer must co-sign it, so a client that ignores the splits produces something the
fee payer refuses. If `exact` carried the extension on EVM, a client that ignored it would produce
a complete ERC-3009 authorization that anyone can submit, which pays `payTo` the whole amount.
`split` encodes the same model on EVM under its own name. Its fee is one split leg: an absolute
amount in the same asset, with `payTo` receiving at least the remainder, which must be greater
than zero. Unlike a split leg, the fee may be zero and is a ceiling (property 6).

[`exact`'s Solana binding](../exact/scheme_exact_svm.md) also reaches the settlement semantics of
property 7. Its `extra.memo` is a payment reference that the resource server sets and the client
signs in place of a random nonce, the role `extra.intentSalt` has here. Solana deduplicates a
transaction, so a facilitator asked to settle the same payment again can report success to each
caller, and the binding asks merchants or facilitators to keep a short-lived cache of settlements
in flight, as `split` asks the resource server to claim a payment.

`auth-capture` can charge a payment and pay a fee in one step. It ties the payment to the operator
the client signed for, expresses the fee as bounds in basis points, and needs the resource server
to sign each charge. `split` is the narrower alternative: a fee fixed as an amount, no server
signature and no per-payment state.

Dividing a payment among more than two recipients is out of scope and would be a separate proposal.

## Appendix

### Network requirements

Every `split` network binding MUST specify:

1. **Client authorization** — what the client signs, and how that signature commits to both
   recipients and both amounts.
2. **Settlement mechanism** — how the total is collected and both recipients are paid atomically,
   and what the mechanism guarantees.
3. **Clients without support** — what a client that does not implement the scheme does with a
   `split` requirement, and why that cannot move funds.
4. **Fee recipient** — the values `extra.feeRecipient` may take, including whether the fee can be
   paid to whoever submits the settlement.
5. **Verification and settlement** — the checks a facilitator runs and the call it makes.
6. **Advertisement** — what a facilitator advertises in `/supported`, and what a resource server
   takes from it.
7. **Settled payments** — how a facilitator establishes that a payment was made, whoever
   submitted it, and what a successful settlement response identifies.

### Network bindings

- [`scheme_split_evm.md`](./scheme_split_evm.md) — EVM.

## Version History

| Version | Date       | Changes       | Authors |
| ------- | ---------- | ------------- | ------- |
| v1.0    | 2026-11-29 | Initial draft | @HarryR |
| v1.1    | 2026-12-06 | The resource server's reference for the purchase; idempotent settlement | @HarryR |
