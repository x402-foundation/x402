---
"@x402/core": patch
---

`x402Facilitator.verify()` and `settle()` now resolve with `isValid: false` / `success: false` and reason `unsupported_scheme` when no facilitator is registered for the payload's x402 version, scheme and network, instead of throwing. `onAfterVerify` and `onAfterSettle` hooks see this result; `onVerifyFailure` and `onSettleFailure` hooks no longer run for it.
