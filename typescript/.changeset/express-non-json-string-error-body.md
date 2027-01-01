---
"@x402/express": patch
---

Payment-error and settlement-failure string bodies declared with a non-JSON content type, such as `application/xml` or `text/csv`, are now sent as-is instead of JSON-encoded, matching `@x402/fastify` and `@x402/next`. Only `text/plain` was handled before.
