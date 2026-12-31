---
"@x402/svm": patch
---

The `exact` SVM facilitator reports the owner of the source token account as `payer` for payments verified through the smart wallet path. Previously it reported the transfer authority, which for a delegated transfer (such as an allowance draw) is the delegate rather than the wallet that paid. Payments verified through the static path still report the transfer authority.
