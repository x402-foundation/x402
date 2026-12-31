---
"@x402/express": patch
---

Add `private` to a `Cache-Control` header the route handler sets with `res.writeHead()`, so shared caches do not store paid responses. The buffered `writeHead` call now applies its headers to the response when the handler makes it, so the middleware merges `private` into the handler's value as it does for `res.setHeader()`, instead of having it overwritten when the call is replayed. An object passed to `writeHead()` that names a header in two letter cases, such as `Set-Cookie` and `set-cookie`, keeps both values.
