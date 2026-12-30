---
"@x402/evm": patch
---

Custom-operator auth-capture collect accepts a confirmed payment whose token is the network gas token when this receipt shows no unexpected Transfer out of the facilitator. On `eip155:5042` and `eip155:5042002` that token is `0x3600000000000000000000000000000000000000`. Gas fees emit no Transfer, so a later balance read can include another fee from the same wallet without failing the collect. A Transfer of the payment token, or an Arc system Transfer, out of the facilitator beyond the collect's expected movement still fails. Any other payment token still rejects a facilitator balance drop. Simulation still rejects a facilitator drop.
