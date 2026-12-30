---
"@x402/svm": patch
---

The `upto` facilitator now rejects a deposit with `invalid_upto_svm_settlement_simulation` when the payer, `payTo` or treasury token account is missing or unusable, and a nonzero claim when the `payTo` account is. A `payTo` without a token account previously settled successfully while the payment-channels program sent the payment to its treasury. In `batch-settlement`, a failed read of one of these accounts now names the account and returns `invalid_batch_settlement_svm_settlement_simulation` instead of `transaction_failed`.
