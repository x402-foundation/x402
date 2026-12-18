---
"@x402/core": minor
---

Default assets can declare a non-USD `currency`. The client caps those with `spendControls.maxAmountPerPaymentByCurrency` and rejects them when their currency has no cap, instead of applying the `$1` USD cap to their token units.
