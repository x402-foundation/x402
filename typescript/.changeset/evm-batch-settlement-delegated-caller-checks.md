---
"@x402/evm": minor
---

Add delegated caller-identity binding support and enforcement in `BatchSettlementEvmScheme` (`resolveCallerIdentity`, `delegatedAuthStore`, `onStorageError`, `InMemoryDelegatedAuthStore`, `DelegatedAuthIdentityConflictError`, and `DelegatedSettleStep`) across `/verify` (`deposit`, `voucher`, and `refund`) and `/settle` (`deposit` open/top-up/reconcile, `claim`, and `refund` including bundled claims). Self-authorizing channels without an existing binding continue to work while conflicting bindings and unbound delegated channels fail closed with `invalid_batch_settlement_evm_delegated_settle_unauthenticated`. Wire format is unchanged.
