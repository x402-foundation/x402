---
"@x402/evm": patch
---

Report `invalid_exact_evm_transaction_failed` instead of `invalid_exact_evm_signature` when an `exact` EIP-3009 settlement broadcast fails with an invalid-signature revert but the same transfer still simulates, as when an ERC-1271 payer's signature check runs out of gas under the broadcast's gas estimate.
