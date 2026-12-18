---
"@x402/evm": patch
---

Fixed the exact EIP-3009 relayer gas shortfall check reading the balance of the first address of a `FacilitatorEvmSigner` that reports several. The check now ran only when `getAddresses()` returned exactly one address, because with several the address that sent the failed broadcast is unknown. Signers with several addresses kept the reason the broadcast failure mapped to and no longer received `invalid_exact_evm_facilitator_insufficient_balance` from this check; the node's explicit `insufficient funds for gas` message was still reported that way.
