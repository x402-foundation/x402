---
"@x402/stellar": patch
---

Accept smart-account payers in facilitator event validation by skipping non-transfer contract events (for example verifier and spending-limit policy events emitted during `__check_auth`) instead of rejecting the payment, while still validating the single transfer event's asset, sender, recipient, and amount.
