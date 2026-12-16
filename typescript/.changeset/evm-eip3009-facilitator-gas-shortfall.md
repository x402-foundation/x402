---
"@x402/evm": patch
---

Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when a signature-shaped transfer revert is a relayer gas shortfall. The check is opt-in: it runs only for a `FacilitatorEvmSigner` that provides the new optional `estimateCallGas`, `getBalance` and `estimateFeesPerGas` methods. It prices the transfer with an `eth_estimateGas` that sets no fee cap and compares it with the facilitator's native balance. Signers without those methods, and failures where the balance covers the gas, keep the existing behaviour: `invalid_exact_evm_transaction_failed` when the transfer still simulates, otherwise `invalid_exact_evm_signature`.
