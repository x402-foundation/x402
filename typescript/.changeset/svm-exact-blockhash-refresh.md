---
"@x402/svm": patch
---

Fixed the SVM `exact` and `upto` servers to omit `recentBlockhash` and `lastValidBlockHeight` from the 402 response when `getLatestBlockhash` fails. The `upto` server also omits `recentSlot`.
