---
"@x402/axios": patch
---

Buffered Node stream request bodies, such as `fs.createReadStream` or `form-data`, before the first send so the paid retry sends the same body. The first request consumed the stream, so the paid retry went out with an empty body or never finished.

A wrapped instance now reads a Node stream request body into memory before the first send, including on endpoints that never answer 402. The read is bounded by `maxBodyLength` (rejecting with `ERR_BAD_REQUEST` as soon as the running total exceeds it, rather than after the whole body is already in memory), honors `formDataHeaderPolicy`, rejects a stream destroyed without an error instead of hanging, and aborts when the request's `signal` or `cancelToken` fires. The `timeout` option still covers the network send rather than this pre-send buffering.
