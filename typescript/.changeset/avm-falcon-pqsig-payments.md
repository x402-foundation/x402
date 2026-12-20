---
"@x402/avm": patch
---

Stop refusing exact payments signed by native Falcon-1024 (post-quantum) Algorand accounts as unsigned. `hasSignature` now counts the `pqsig` field, which the algokit-utils decoder drops. algod still checks the signature when the payer's original bytes are simulated and submitted. The built-in `toFacilitatorAvmSigner` simulates through algokit-utils models, which drop `pqsig`, so end-to-end support with that signer also needs `pqsig` in algokit-utils.
