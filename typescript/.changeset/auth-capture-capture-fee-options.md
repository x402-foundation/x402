---
"@x402/evm": patch
---

The auth-capture lifecycle manager captured with the route's minimum fee when `feeBps` or `feeAmount` was passed without `feeReceiver`, and always ignored `feeBps` on v1.1 deployments. It now submits the requested fee, and `feeReceiver` defaults to the route's `feeRecipient`. Passing only `feeAmount` on a v1.0 deployment now throws.
