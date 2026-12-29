---
"@x402/extensions": patch
---

SIWX records successful settlements only for the HTTP request path and ignores the client-supplied resource URL.

**Breaking**: Custom integrations must pass the HTTP request with a nonempty `transportContext.request.path` at settlement. Otherwise SIWX records no access and buyers must pay again on their next request.
