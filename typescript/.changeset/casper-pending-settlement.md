---
"@x402/casper": patch
"@x402/core": patch
---

The exact Casper facilitator now remembers a broadcast transaction whose confirmation wait ends with an unknown outcome (timeout or RPC error) in a `PendingSettlementStore` (configurable via `pendingSettlementStore`, in-memory by default) and returns the retryable `settlement_pending` reason. A retry of the same authorization reconciles against the broadcast hash instead of submitting again or failing verification once the nonce is used onchain. Terminal execution failures still return `invalid_exact_casper_facilitator_settle_failed` immediately.

`PendingSettlementStore` gains an optional atomic `claim` compare-and-swap (implemented by `InMemoryPendingSettlementStore`): the Casper facilitator claims a pending entry into its in-flight marker state before reconciling, so exactly one concurrent retry across replicas sharing a store can report the payment's outcome, and a retry arriving during the reconcile wait reports pending instead of broadcasting again. If restoring the pending record after a still-unknown retry outcome fails, the result downgrades to the non-retryable settle failure carrying the hash instead of the retryable `settlement_pending` shape.
