SIWX records successful settlements only for the HTTP request path and ignores the client-supplied resource URL.

**Breaking**: Custom integrations must pass the HTTP request with a nonempty path. Both sync and async `process_settlement` accept `context` alone and honor an explicit `transport_context` first. Without a request path, SIWX records no access and buyers must pay again on their next request.
