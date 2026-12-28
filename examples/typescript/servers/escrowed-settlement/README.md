# Escrowed Settlement Server Example

Reference server for the `escrowed-settlement` extension
([spec](../../../../specs/extensions/escrowed-settlement.md)): a `402`
response points at a neutral escrow agreement instead of demanding immediate
transfer. The client locks the amount, the server verifies the lock and
serves, and payout releases to `payTo` after the dispute window unless the
named arbiter objects.

Zero dependencies (Node ≥ 18 built-ins only) so the wire shape can be read
and run without installing the SDK. The agreement store in `escrow.mjs` is
an in-memory stand-in for an escrow provider — no real funds move. Against a
live provider (the spec appendix documents Timotheia), locking is a
wallet-signed transaction and verify reads the chain.

## Run

```bash
node index.mjs            # WINDOW_SECONDS=10 by default for the demo
# in another terminal:
node ../../clients/escrowed-settlement/index.mjs
```

Endpoints:

- `GET /research-report` — `402` with the extension, or `200` when the
  `PAYMENT-SIGNATURE` payload carries a verified lock.
- `POST /agreements` — simulate locking an agreement (provider step).
- `POST /agreements/:id/object` — arbiter objection, inside the window only;
  optional `decisionDigest` records the arbiter's signed decision statement.
- `POST /agreements/:id/failed` — seller (`payTo`) concedes a failed
  delivery inside the window; equivalent to an objection for refund.
- `POST /agreements/:id/settle` — release after the window, or refund after
  objection plus expiry. Anyone may call it.
- `GET /agreements/:id` — agreement state.

## Test

```bash
node --test escrow.test.mjs
```

Covers the 402 shape, lock-then-serve, nonce replay, arbiter independence,
nonce/amount/criteria binding mismatches, objection with decisionDigest,
verified-then-failed delivery, refund, release, over-lock
excess refund, and every error reason in the spec.
`conformance-vectors.json` lists the same cases machine-readably for other
implementations.
