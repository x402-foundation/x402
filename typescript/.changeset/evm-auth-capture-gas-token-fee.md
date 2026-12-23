---
"@x402/evm": patch
---

Custom-operator auth-capture collect allows the facilitator's balance of the network gas token to fall by the confirmed transaction fee. On `eip155:5042` and `eip155:5042002` that token is `0x3600000000000000000000000000000000000000`, and the allowance is `ceil(gasUsed * effectiveGasPrice / 10^12)` from the receipt. A missing `gasUsed` or `effectiveGasPrice`, or any other payment token, still rejects a drop below the expected movement. When the facilitator address is also the payer, token store, receiver, or fee receiver, those expected movements add and the fee allowance applies once to that balance.
