---
"@x402/core": minor
---

Add opt-in `retryNextRequirementOnCreationFailure` to `x402Client`: when building the payment payload for the selected requirement throws, try the next eligible requirement in order (default off; abort from `beforePaymentCreation` is never retried).
