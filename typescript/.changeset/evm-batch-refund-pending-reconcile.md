---
"@x402/evm": patch
---

EVM batch-settlement refunds now record a broadcast transaction in the `PendingSettlementStore` when the receipt wait times out, as deposits already do. A retry of the same refund (same channel and refund nonce, whatever amount it recomputes) waits on that transaction instead of re-simulating it. Previously the retry of a refund that had already landed failed with `invalid_batch_settlement_evm_refund_simulation_failed` or `invalid_batch_settlement_evm_refund_no_balance`. The retry stays `settlement_pending` until the transaction confirms and the advanced refund nonce is visible onchain, and a reverted one is terminal. A store read error fails the refund with `invalid_batch_settlement_evm_refund_transaction_failed` before any chain access.
