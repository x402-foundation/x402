---
"@x402/evm": patch
---

The auth-capture lifecycle manager captured with the route's minimum fee when `feeBps` or `feeAmount` was passed without `feeReceiver`, always ignored `feeBps` on v1.1 deployments, and ignored `feeReceiver` passed on its own. It now applies all three options, with `feeReceiver` defaulting to the route's `feeRecipient`. Passing `feeAmount` on a v1.0 deployment, which takes `feeBps`, now throws, and so does a fee outside the route's bounds or a `feeReceiver` other than the route's non-zero `feeRecipient`, before anything is signed.
