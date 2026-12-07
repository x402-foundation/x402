---
"@x402/svm": minor
---

Enforce `delegatedReceiverAuth` caller-identity binding checks in `BatchSvmScheme` during `verify` (`deposit`, `voucher`, `authorization`, and `refund`) and `settle` (top-up `deposit`, open replay, and `claim`), adding `"verify"` and `"claim"` to `BatchDelegatedSettleStep` and exporting `BatchDelegatedSettleStep` from `@x402/svm/batch-settlement/facilitator`. Self-managed channels without an existing binding continue to work while conflicting bindings and unbound delegated channels fail closed with `invalid_batch_settlement_svm_delegated_unauthenticated`. Wire format is unchanged.
