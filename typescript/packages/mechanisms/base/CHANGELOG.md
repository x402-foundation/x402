# @x402/base

## 2.34.0

### Minor Changes

- [5a74911](https://github.com/x402-foundation/x402/commit/5a74911): Initial release of `@x402/base`, the Base implementation of the `clearing` scheme. The package provides the TypeScript `client` and `server` roles. ([#4620](https://github.com/x402-foundation/x402/pull/4620)) - Thanks [@patnir](https://github.com/patnir) and [@cursoragent](https://github.com/cursoragent)!
- [b966978](https://github.com/x402-foundation/x402/commit/b966978): Sign steady-state clearing payments locally from TLS-verified operator epoch state and version-1 fee rules when `deployment.epochSeconds` is known (populated by `fetchClearingDeployment`), refreshing via `POST /v1/payments:prepare` and `GET /v1/epochs/current` on cold start, after epoch freshness expiry, when cached spendable balance or limits need refresh, or on resyncable refusals. Defaults to `localSigning: true`; pass `localSigning: false` to `ClearingEvmScheme` to keep preparing every payment with no automatic retries (shared pre-sign 64-recipient and monotonic same-epoch checks still apply to `prepare`). ([#4687](https://github.com/x402-foundation/x402/pull/4687)) - Thanks [@patnir](https://github.com/patnir) and [@cursoragent](https://github.com/cursoragent)!
