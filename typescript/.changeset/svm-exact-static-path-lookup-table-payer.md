---
"@x402/svm": patch
---

Fix the `exact` facilitator throwing out of `verify` and `settle` for a standard-layout payment whose instructions load an account from an Address Lookup Table. The payer is now read from the matched transfer, and `getTokenPayerFromTransaction` no longer throws on lookup-table accounts.
