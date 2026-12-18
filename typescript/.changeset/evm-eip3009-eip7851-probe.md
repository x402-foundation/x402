---
"@x402/evm": patch
---

Report `invalid_exact_evm_payer_ecdsa_disabled` from `exact` EIP-3009 verify when the payer's code is the EIP-7851 marker `0xef0101 || delegate` and the signature check fails, instead of `invalid_exact_evm_signature`. Payers with the EIP-7702 designator `0xef0100` keep their previous reason.
