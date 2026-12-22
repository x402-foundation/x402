---
"@x402/stellar": patch
---

Accept smart-account payers in facilitator event validation by skipping events from other contracts (for example verifier and spending-limit policy events emitted during `__check_auth`) instead of rejecting the payment. Transfer, mint, burn and clawback events from other contracts are still rejected, and the asset contract may only emit the single expected transfer.
