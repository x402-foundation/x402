---
"@x402/evm": patch
---

The `batch-settlement` and `upto` EVM servers now fill missing `extra.name` and `extra.version` when a price is given as an asset amount for a known default asset whose token needs them, and `batch-settlement` also fills `extra.assetTransferMethod`, matching the `exact` server. Previously a `batch-settlement` client failed with "EIP-712 domain parameters (name, version) are required" unless the route set them by hand. `upto` `"$..."` pricing no longer advertises an EIP-712 domain for Permit2 default assets without EIP-2612, so a client uses ERC-20 approval sponsoring instead of failing on the permit. Behavior change: on Permit2 routes that priced an EIP-2612 default asset without `name`/`version`, a client with EIP-2612 gas sponsoring now signs a permit instead of falling back to ERC-20 approval sponsoring.
