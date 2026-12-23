---
"@x402/evm": patch
---

Fixed the exact EIP-3009 relayer gas shortfall check for a `FacilitatorEvmSigner` that reports several addresses. It read the balance of the first address, although the address that sent the failed broadcast was unknown, so the verdict could be wrong in either direction. The check was limited to signers whose `getAddresses()` returned exactly one address. Signers with several addresses kept the reason the broadcast failure mapped to and no longer received `invalid_exact_evm_facilitator_insufficient_balance` from this check; the node's explicit `insufficient funds for gas` message was still reported that way.
