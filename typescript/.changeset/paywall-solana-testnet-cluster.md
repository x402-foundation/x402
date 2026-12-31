---
"@x402/paywall": patch
---

The SVM paywall now uses Solana testnet for Solana testnet payments. It read the USDC balance from the mainnet RPC when no `rpcUrls` entry was set, and asked the wallet for a `solana:devnet` account and signature.
