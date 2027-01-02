---
"@x402/hono": patch
---

Fixed Hono settlement exceptions returning handler-set headers, such as `Set-Cookie` or `Content-Disposition`, in 402 and 502 responses. Settlement error and failure responses now keep the headers set by middleware in front of the payment middleware, such as `X-Request-Id`, like the Express and Fastify adapters.
