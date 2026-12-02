---
"@x402/evm": patch
---

Custom-operator auth-capture collect allows the facilitator's balance of the network gas token to fall by the confirmed transaction fee. On `eip155:5042` and `eip155:5042002` that token is `0x3600000000000000000000000000000000000000`, and the allowance is `ceil(gasUsed * effectiveGasPrice / 10^12)` from the receipt. A missing `gasUsed` or `effectiveGasPrice`, or any other payment token, still rejects a facilitator balance drop. Payer and escrow token-store checks are unchanged.
