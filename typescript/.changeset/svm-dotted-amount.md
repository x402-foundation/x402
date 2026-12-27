---
"@x402/svm": patch
---

The SVM `exact`, `upto` and `batch-settlement` servers now convert a decimal asset amount (for example `{ amount: "0.01", asset }` for a default asset) to atomic units. Previously `exact` and `upto` sent the decimal string in the 402 and `batch-settlement` failed with `Cannot convert 0.01 to a BigInt`. A dotted amount for an asset that is not a known default, or a positive amount below one atomic unit, now throws.
