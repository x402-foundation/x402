# Escrowed Settlement Client Example

Reference client for the `escrowed-settlement` extension
([spec](../../../../specs/extensions/escrowed-settlement.md)):

1. `GET /research-report` → `402` with `extensions["escrowed-settlement"]`.
2. Check the trust terms (arbiter is a third party, window, amount, `payTo`).
3. Lock the full amount into an agreement bound to the one-time nonce.
4. Retry with a `PaymentPayload` echoing the server `info` and appending
   `agreement: { id, payer }`.

Zero dependencies (Node ≥ 18). Start the
[server example](../../servers/escrowed-settlement/README.md) first, then:

```bash
node index.mjs
```

Against a live provider, step 3 is the provider's prepare call plus a
wallet signature (see the Timotheia binding in the spec appendix); the
payload shape in step 4 is unchanged.

## Live binding check (read-only)

Reproduce the spec appendix's live-provider claim without a wallet or any
transaction:

```bash
node check-supported.mjs   # GETs the facilitator /supported, prints kinds
```
