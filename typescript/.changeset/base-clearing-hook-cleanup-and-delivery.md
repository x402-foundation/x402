---
"@x402/base": patch
---

Release `ClearingEvmScheme` in-flight reservations via `schemeHooks.onPaymentCreationFailure` when post-creation hooks fail (without affecting real in-flight reservations when concurrent calls fail with `PaymentInFlightError`), and track HTTP resource delivery (`ctx.status`) independently from settlement receipt verification so `200` responses with missing/invalid receipts are not counted as `chargedNotServed` on reconciliation while `500` responses with valid upfront receipts are counted as `chargedNotServed`.
