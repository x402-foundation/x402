---
"@x402/mcp": patch
---

`onAfterSettlement` now gets `payer` from the settlement when the verify response did not name one. The README example sends its receipt to `payer`.
