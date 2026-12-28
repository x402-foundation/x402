---
"@x402/near": patch
---

Serialize settlement submissions per NEAR relayer account. Concurrent settlements previously read the same relayer access-key nonce (at `final` finality, before the first transaction was final), so they could sign the same nonce and the later one failed. A settlement waits at most `queueTimeoutMs` (default 30 seconds) behind at most `maxQueuedSettlements` (default 20) others, and is rejected with `relayer_queue_timeout` or `relayer_queue_full` otherwise. A queued settlement that timed out or whose delegate action has expired is never sent.
