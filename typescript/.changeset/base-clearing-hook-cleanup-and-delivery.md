---
"@x402/base": patch
---

Release `ClearingEvmScheme` in-flight reservations via `schemeHooks.onPaymentCreationFailure` when post-creation hooks fail (without affecting real in-flight reservations when concurrent calls fail with `PaymentInFlightError`), and track resource delivery (`ctx.delivered`) independently from settlement receipt verification so delivered responses with missing/invalid receipts are not counted as `chargedNotServed` on reconciliation while failed responses with valid upfront receipts are counted as `chargedNotServed`.
