---
"@x402/evm": patch
---

Add USDC on Injective EVM mainnet (`eip155:1776`, `0xa00C59fF5a080D2b954d0c75e46E22a0c371235a`) and testnet (`eip155:1439`, `0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d`), EIP-712 domain `USDC` / `2`, as the default assets for those networks, so money prices such as `"$0.01"` work on Injective without spelling out the asset.
