---
"@x402/svm": patch
---

`resolveBlockhash` now reuses an `extra.recentBlockhash` hint only when it comes with a positive `extra.lastValidBlockHeight` that the current block height is still below. An expired hint, a hint with a missing or invalid height, or a failed block height read makes the client fetch its own blockhash, so a 402 served from a stale cache no longer leads to a signed transaction that cannot land.
