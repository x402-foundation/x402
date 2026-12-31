---
"@x402/core": patch
---

`x402Facilitator.verify()` and `settle()` no longer throw when no facilitator matches the payment. They resolve with `isValid: false` / `success: false` and reason `invalid_x402_version` when nothing is registered for the payload's x402 version, and `unsupported_scheme` when nothing is registered for the requirements' scheme and network. `onAfterVerify` and `onAfterSettle` hooks see this result, as for any other result a facilitator returns; `onVerifyFailure` and `onSettleFailure` hooks no longer run for it.
