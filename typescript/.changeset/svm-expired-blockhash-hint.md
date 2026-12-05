---
"@x402/svm": patch
---

`resolveBlockhash` no longer reuses an `extra.recentBlockhash` hint whose `extra.lastValidBlockHeight` the chain has already reached. When the hint carries a height, the client reads the current block height and fetches its own blockhash if the hint has expired, so a 402 served from a stale cache no longer leads to a signed transaction that cannot land. Hints without a height are used as before.
