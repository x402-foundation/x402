---
"@x402/evm": patch
---

Exact EIP-3009 settlement now returns `invalid_exact_evm_facilitator_insufficient_balance` when a signature-shaped transfer revert is a relayer gas shortfall. The check uses an `eth_estimateGas` that sets no fee cap and the facilitator's native balance at the fee the signer will use. An uncapped revert still returns `invalid_exact_evm_signature`.
