---
"@x402/base": patch
---

Sign steady-state clearing payments locally from TLS-verified operator epoch state and version-1 fee rules, refreshing via `POST /v1/payments:prepare` and `GET /v1/epochs/current` only on cold start, idle periods, low cached balance, or resyncable refusals.
