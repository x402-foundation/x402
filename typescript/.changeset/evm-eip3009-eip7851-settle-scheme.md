---
"@x402/evm": patch
---

Report `invalid_exact_evm_payer_validated_scheme_no_erc1271` from `exact` EIP-3009 settle when the broadcast fails its signature check, the payer's code is the EIP-7851 marker `0xef0101 || delegate`, and the account's ERC-1271 check accepts the presented signature, instead of `invalid_exact_evm_payer_ecdsa_disabled`.
