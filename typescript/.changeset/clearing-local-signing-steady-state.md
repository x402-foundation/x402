---
"@x402/base": minor
---

Sign steady-state clearing payments locally from TLS-verified operator epoch state and version-1 fee rules when `deployment.epochSeconds` is known (populated by `fetchClearingDeployment`), refreshing via `POST /v1/payments:prepare` and `GET /v1/epochs/current` on cold start, after epoch freshness expiry, when cached spendable balance or limits need refresh, or on resyncable refusals. Defaults to `localSigning: true`; pass `localSigning: false` to `ClearingEvmScheme` to keep preparing every payment with no automatic retries (shared pre-sign 64-recipient and monotonic same-epoch checks still apply to `prepare`).
