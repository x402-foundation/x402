---
"@x402/stellar": patch
---

Return `settlement_pending` with the broadcast hash when confirmation polling runs out of attempts, instead of `settle_exact_stellar_transaction_failed`, and reconcile a retried settle against the already-broadcast transaction through a `PendingSettlementStore` (keyed on the hash of the signed payload transaction) instead of verifying and broadcasting a second one. The pending record also carries the transaction's `maxTime`, so a retried settle whose transaction is still NOT_FOUND after that time reports `settle_exact_stellar_transaction_failed` instead of staying pending forever.
