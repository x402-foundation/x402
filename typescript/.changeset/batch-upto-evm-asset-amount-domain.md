---
"@x402/evm": patch
---

The `batch-settlement` and `upto` EVM servers fill missing `extra.name` and `extra.version` when a known default asset is priced as an asset amount, and `batch-settlement` also fills `extra.assetTransferMethod`, by the same rule as the `exact` server. `upto` `"$..."` pricing no longer advertises an EIP-712 domain for Permit2 default assets without EIP-2612. Behavior change: on Permit2 routes that left out `name`/`version`, a client with EIP-2612 gas sponsoring may now sign a permit instead of using ERC-20 approval sponsoring.
