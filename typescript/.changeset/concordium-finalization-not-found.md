---
"@x402/concordium": patch
---

Bound each Concordium block-item status read by the remaining finalization timeout, and keep polling while the node reports the submitted transaction as not found. A transaction that is not finalized before the timeout, or whose status cannot be read after broadcast, returns `settlement_pending` with the transaction hash. The next settle for the same payload polls that hash instead of submitting again. Callers that treated `finalization_timeout` or `finalization_failed: ... finalization timed out` as terminal should handle `settlement_pending`.
