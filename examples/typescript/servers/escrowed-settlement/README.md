# Escrowed Settlement Server Example

Reference server for the `escrowed-settlement` extension
([spec](../../../specs/extensions/escrowed-settlement.md)), Timotheia binding.

The server advertises an external escrow agreement in its `402` challenge.
The client funds the agreement (funds lock in the escrow contract, never
with this server) and retries with the extension echo; the server verifies
the agreement state itself — funded, amount, asset, beneficiary, expiry —
binds the `agreementId` to the resource, and only then delivers. Release /
refund / dispute follow the agreement's conditions outside the HTTP cycle.

Standalone, no dependencies beyond Node >= 18:

```bash
AGREEMENT_ID=89 CHAIN=base PAY_TO=0xYourAddress npx tsx index.ts
curl -i http://localhost:4021/premium   # 402 + escrowed-settlement extension
```

Pair with `examples/typescript/clients/escrowed-settlement/`.
