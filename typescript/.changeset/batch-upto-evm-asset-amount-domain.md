---
"@x402/evm": patch
---

The `batch-settlement` and `upto` EVM servers now fill missing `extra.name` and `extra.version` when a price is given as an asset amount for a known default asset, and `batch-settlement` also fills `extra.assetTransferMethod`, matching `"$..."` pricing and the `exact` server. Previously a `batch-settlement` client failed with "EIP-712 domain parameters (name, version) are required" unless the route set them by hand. Behavior change: on Permit2 routes (`upto`, or `batch-settlement` with `extra.assetTransferMethod: "permit2"`) that priced such an asset without `name`/`version`, a client with EIP-2612 gas sponsoring now signs a permit instead of falling back to ERC-20 approval sponsoring.
