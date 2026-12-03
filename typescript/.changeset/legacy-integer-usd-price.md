---
"x402": patch
---

Fixed `processPriceToAtomicAmount` returning a fractional `maxAmountRequired` for some USD prices (for example `"$2.01"` became `"2009999.9999999998"`). Such requirements failed the package's own `PaymentRequirementsSchema`, and clients and facilitators could not convert the amount to `BigInt`, so the route could not be paid. The atomic amount is now rounded to an integer.
