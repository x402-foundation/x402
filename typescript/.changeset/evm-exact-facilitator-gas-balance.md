---
"@x402/evm": patch
---

Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when the node rejects the settlement transaction with `insufficient funds for gas`, meaning the facilitator's own native balance cannot pay for gas. This failure was reported as the payer's `invalid_exact_evm_insufficient_balance`.
