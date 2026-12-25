---
"@x402/stellar": patch
---

Return `settlement_pending` with the broadcast hash when confirmation polling runs out of attempts, instead of `settle_exact_stellar_transaction_failed`, and reconcile a retried settle against the already-broadcast transaction through a `PendingSettlementStore` (keyed on the hash of the signed payload transaction) instead of verifying and broadcasting a second one. A pending transaction that is still NOT_FOUND once the ledger has passed the payer auth entry's `signatureExpirationLedger` can never be included, so both the first settle and a reconciled retry report `settle_exact_stellar_transaction_failed` with the hash instead of staying pending forever. The pending record is the bare transaction hash.
