# Escrowed Settlement Server Example

Reference server for the `escrowed-settlement` extension
([spec](../../../specs/extensions/escrowed-settlement.md)), Timotheia binding.

The server advertises an external escrow agreement in its `402` challenge
(a valid v2 `PaymentRequired`: `resource` and a single
`escrowed-settlement` entry in `accepts` — escrow-only, `required: true`,
no `exact` entry this example cannot settle — per-order `nonce` in the
extension `info`).
The client funds the agreement (funds lock in the escrow contract, never with this
server) and retries with a valid v2 `PaymentPayload` (`accepted` = the
escrow entry, `payload: {}`, full `info` echo). The server claims the
`agreementId` atomically, verifies the agreement state itself — funded,
exact amount, asset, beneficiary, conditions, expiry, fail-closed on
missing fields — marks it consumed after one delivery (any reuse is `409`),
and only then delivers. Release / refund / dispute follow the agreement's
conditions outside the HTTP cycle. Set `AGREEMENT_EXPIRES_AT` to advertise
and enforce an expiry.

Standalone, no dependencies beyond Node >= 18:

```bash
AGREEMENT_ID=89 CHAIN=base PAY_TO=0xYourAddress npx tsx index.ts
curl -i http://localhost:4021/premium   # 402 + escrowed-settlement extension
```

Pair with `examples/typescript/clients/escrowed-settlement/`.
