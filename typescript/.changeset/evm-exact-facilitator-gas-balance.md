---
"@x402/evm": patch
---

Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when the facilitator's own native balance cannot pay for gas (`insufficient funds for gas`, or `gas required exceeds allowance` from gas estimation). These failures were reported as `invalid_exact_evm_transaction_failed` or as the payer's `invalid_exact_evm_insufficient_balance`.
