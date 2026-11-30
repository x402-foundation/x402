---
"@x402/hono": patch
---

Fixed Hono settlement exceptions returning handler-set headers, such as `Set-Cookie` or `Content-Disposition`, in 402 and 502 responses.
