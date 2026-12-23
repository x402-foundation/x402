# Escrowed Settlement Client Example

Reference client for the `escrowed-settlement` extension
([spec](../../../specs/extensions/escrowed-settlement.md)), Timotheia binding.

On a `402`, the client reads the advertised escrow agreement, checks it
against local policy (provider allowlist, amount cap, expiry) and against
the agreement itself (beneficiary, exact amount, asset, conditions, expiry
must match the challenge; unreadable agreement state aborts) **before**
funding, then retries with a valid v2 `PaymentPayload` (`accepted` = the
escrow entry, `payload: {}`, full advertised `info` echoed unchanged with
`fundingTx` appended).

Funding is provider-specific and always signed by the client's own wallet;
this demo is a dry run by default and never moves funds. Set `FUND=1` only
after wiring in a signer for the provider's approve + fund transactions.

Standalone, no dependencies beyond Node >= 18:

```bash
npx tsx index.ts http://localhost:4021/premium
```

Pair with `examples/typescript/servers/escrowed-settlement/`.
