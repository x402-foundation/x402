---
"@x402/evm": patch
---

Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when the broadcast fails with the node's `gas required exceeds allowance (N)` message and the facilitator's native balance cannot cover the transfer gas. The message alone can also mean the node's RPC gas cap, so the balance is checked first; without a proven shortfall the reason stays `invalid_exact_evm_transaction_failed`. Like the check added for signature-shaped reverts, this runs only for a `FacilitatorEvmSigner` that provides `estimateCallGas`, `getBalance` and `estimateFeesPerGas`.
