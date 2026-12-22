---
"@x402/evm": patch
---

`ExactEvmScheme` (server) now fills missing `extra.name`, `extra.version` and `extra.assetTransferMethod` when a price is given as an asset amount for a known default asset, matching `"$..."` pricing and the Python server. Previously the client failed with "EIP-712 domain parameters (name, version) are required" unless the route set them by hand. Behavior change: a route that prices a default asset with `extra.assetTransferMethod: "permit2"` and no `name`/`version` now advertises the token's EIP-712 domain, so a client with EIP-2612 gas sponsoring signs a permit instead of falling back to ERC-20 approval sponsoring.
