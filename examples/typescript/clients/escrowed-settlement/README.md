# Escrowed Settlement Client Example

Reference client for the `escrowed-settlement` extension
([spec](../../../specs/extensions/escrowed-settlement.md)), Timotheia binding.

On a `402`, the client reads the advertised escrow agreement, checks it
against local policy (provider allowlist, amount cap, expiry) and against
the agreement itself (beneficiary must match the challenge) **before**
funding, then retries with the extension echo
(`provider` + `agreementId` + `fundingTx`).

Funding is provider-specific and always signed by the client's own wallet;
this demo is a dry run by default and never moves funds. Set `FUND=1` only
after wiring in a signer for the provider's approve + fund transactions.

Standalone, no dependencies beyond Node >= 18:

```bash
npx tsx index.ts http://localhost:4021/premium
```

Pair with `examples/typescript/servers/escrowed-settlement/`.
