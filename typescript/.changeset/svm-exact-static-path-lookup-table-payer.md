---
"@x402/svm": patch
---

Fix the `exact` facilitator throwing out of `verify` and `settle` for a standard-layout payment whose instructions load an account from an Address Lookup Table. Such a payment is now verified and settled on the static path like any other. The payer is read from the matched transfer, and `getTokenPayerFromTransaction` no longer throws on lookup-table accounts.
