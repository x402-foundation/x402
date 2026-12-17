---
"@x402/base": patch
---

Report oversized clearing operator responses, redirects, and gateway errors without waiting for response body cancellation. A failed cancellation no longer masks the size error.
