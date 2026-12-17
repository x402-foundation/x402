---
"@x402/evm": patch
---

Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when the broadcast fails without a specific reason and the facilitator's native balance cannot cover the transfer gas. This covers the node's `gas required exceeds allowance (N)` message and a bare `execution reverted`, both of which an underfunded facilitator produces. The balance decides, not the error text: any broadcast failure without a specific reason, including a transport or nonce error, reports the shortfall when the balance is in fact too low, and the original error stays in `errorMessage`. Without a proven shortfall the reason stays `invalid_exact_evm_transaction_failed`. Like the check added for signature-shaped reverts, this runs only for a `FacilitatorEvmSigner` that provides `estimateCallGas`, `getBalance` and `estimateFeesPerGas`.
