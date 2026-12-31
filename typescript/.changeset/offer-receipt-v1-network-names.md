---
"@x402/extensions": patch
---

`convertNetworkStringToCAIP2` now converts the v1 EVM network names `megaeth`, `monad`, `monad-testnet`, `stable`, `stable-testnet`, `celo`, `flare`, `hemi` and `hemi-testnet` instead of throwing `Unknown network identifier`. These names are already accepted by `@x402/evm`.
