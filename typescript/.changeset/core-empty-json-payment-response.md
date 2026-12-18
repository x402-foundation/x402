---
"@x402/core": patch
---

Read payment headers in `x402HTTPClient.processResponse()` when a response has a JSON content type but no body.
