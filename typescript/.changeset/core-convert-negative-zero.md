---
"@x402/core": patch
---

Fix `convertToTokenAmount` returning `"-"` for a negative amount smaller than one atomic unit (for example `"-0.0000001"` at 6 decimals) and `"-0500000"` for `"-0.5"`. Negative amounts now truncate toward zero to `"0"` and otherwise keep a canonical sign with no leading zeros.
