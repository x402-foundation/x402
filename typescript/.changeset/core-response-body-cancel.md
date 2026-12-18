---
"@x402/core": patch
---

Report `ResponseBodyTooLargeError` immediately when a response exceeds the byte limit, even if cancelling the stream stalls or fails.
