---
"@x402/hono": patch
"@x402/next": patch
---

Fixed a response body that fails while the middleware reads it being answered with an empty 402. The payment is now cancelled. If it had settled before the handler, the response is a 500 with the `PAYMENT-RESPONSE` receipt. Otherwise the error is rethrown to the app, as for a route handler that throws.
