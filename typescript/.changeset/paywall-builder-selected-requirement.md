---
"@x402/paywall": patch
---

`createPaywall()` now moves the payment option it picked a handler for to the front of `accepts` before rendering. The bundled paywalls read `accepts[0]`, so an EVM-only paywall on a route that listed a Solana option first read the chain ID from the Solana network and showed the wrong chain.
