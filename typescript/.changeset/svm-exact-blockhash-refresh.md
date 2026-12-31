---
"@x402/svm": patch
---

Fixed the SVM `exact` server so it omits `recentBlockhash` and `lastValidBlockHeight` from the 402 response when `getLatestBlockhash` fails.
