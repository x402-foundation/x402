---
"@x402/core": patch
---

Warn once per route when the encoded `PAYMENT-REQUIRED` header exceeds 8,190 bytes, and again past 16 KB. Python aiohttp rejects a single header value over 8,190 bytes and Node.js `fetch` fails once all response headers together reach 16 KB, so those clients never see the 402. The warning names the route, the encoded size and the largest fields.
