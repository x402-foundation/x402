---
"@x402/evm": patch
---

Reject a missing top-level address in `toFacilitatorEvmSigner` at construction time so JavaScript callers cannot accidentally advertise an undefined signer.
