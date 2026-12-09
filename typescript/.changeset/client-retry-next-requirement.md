---
"@x402/core": minor
"@x402/svm": patch
---

Add opt-in `retryNextRequirementOnCreationFailure` to `x402Client`: when the scheme client rejects the selected requirement with the new `PaymentRequirementUnsupportedError` (thrown before any signature or side effect), try the next eligible requirement in order. Default off. Hook errors, enrichment or post-creation errors and untyped scheme errors are never retried. `@x402/svm` exact client throws `PaymentRequirementUnsupportedError` when `extra.feePayer` is missing (same message).
