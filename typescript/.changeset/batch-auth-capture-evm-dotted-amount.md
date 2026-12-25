---
"@x402/evm": patch
---

The `batch-settlement` and `auth-capture` EVM servers now convert a decimal asset amount (for example `{ amount: "0.01", asset, extra: { name, version } }` for a default asset) to atomic units, as the `exact` and `upto` servers do. Previously `batch-settlement` failed with `Cannot convert 0.01 to a BigInt` and `auth-capture` sent the decimal string in the 402. A dotted amount for an asset that is not a known default now throws. `extra.name` and `extra.version` must still be set on the route.
