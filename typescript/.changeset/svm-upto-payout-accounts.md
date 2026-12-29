---
"@x402/svm": patch
---

The `upto` facilitator now rejects a deposit with `invalid_upto_svm_settlement_simulation` when the payer, `payTo` or treasury token account is missing or unusable. A `payTo` without a token account previously settled successfully while the payment-channels program sent the payment to its treasury.
