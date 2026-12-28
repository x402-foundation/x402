# @x402/base

## 2.35.0

### Minor Changes

- Updated dependencies [f3145f7](https://github.com/x402-foundation/x402/commit/f3145f7)
- Updated dependencies [0bab090](https://github.com/x402-foundation/x402/commit/0bab090)
- Updated dependencies [0f25b57](https://github.com/x402-foundation/x402/commit/0f25b57)
- Updated dependencies [857a73e](https://github.com/x402-foundation/x402/commit/857a73e)
- Updated dependencies [8a3a151](https://github.com/x402-foundation/x402/commit/8a3a151)
- Updated dependencies [6a4d742](https://github.com/x402-foundation/x402/commit/6a4d742)
- Updated dependencies [857f51d](https://github.com/x402-foundation/x402/commit/857f51d)
- Updated dependencies [57fbc7c](https://github.com/x402-foundation/x402/commit/57fbc7c)
- Updated dependencies [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24)
- Updated dependencies [4732af1](https://github.com/x402-foundation/x402/commit/4732af1)
- Updated dependencies [7741e7f](https://github.com/x402-foundation/x402/commit/7741e7f)
  - @x402/core@2.35.0
  - @x402/evm@2.35.0

### Patch Changes

- [0bab090](https://github.com/x402-foundation/x402/commit/0bab090): Release `ClearingEvmScheme` in-flight reservations via `schemeHooks.onPaymentCreationFailure` when post-creation hooks fail (without affecting real in-flight reservations when concurrent calls fail with `PaymentInFlightError`), and track resource delivery (`ctx.delivered`) independently from settlement receipt verification so delivered responses with missing/invalid receipts are not counted as `chargedNotServed` on reconciliation while failed responses with valid upfront receipts are counted as `chargedNotServed`. ([#4723](https://github.com/x402-foundation/x402/pull/4723)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [30cd7f7](https://github.com/x402-foundation/x402/commit/30cd7f7): Report oversized clearing operator responses, redirects, and gateway errors without waiting for response body cancellation. A failed cancellation no longer masks the size error. ([#4777](https://github.com/x402-foundation/x402/pull/4777)) - Thanks [@fonecc](https://github.com/fonecc)!
- [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24): Fixed TypeScript projects using `moduleResolution` `"node"` so current packages expose declarations at their public entrypoints. HTTP package `types` fields now point to shipped CJS declarations, and `typesVersions` maps every current public subpath to its shipped CJS declaration. Modern `exports` resolution is unchanged; frozen legacy packages are not modified. ([#4192](https://github.com/x402-foundation/x402/pull/4192)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.34.0

### Minor Changes

- [5a74911](https://github.com/x402-foundation/x402/commit/5a74911): Initial release of `@x402/base`, the Base implementation of the `clearing` scheme. The package provides the TypeScript `client` and `server` roles. ([#4620](https://github.com/x402-foundation/x402/pull/4620)) - Thanks [@patnir](https://github.com/patnir) and [@cursoragent](https://github.com/cursoragent)!
- [b966978](https://github.com/x402-foundation/x402/commit/b966978): Sign steady-state clearing payments locally from TLS-verified operator epoch state and version-1 fee rules when `deployment.epochSeconds` is known (populated by `fetchClearingDeployment`), refreshing via `POST /v1/payments:prepare` and `GET /v1/epochs/current` on cold start, after epoch freshness expiry, when cached spendable balance or limits need refresh, or on resyncable refusals. Defaults to `localSigning: true`; pass `localSigning: false` to `ClearingEvmScheme` to keep preparing every payment with no automatic retries (shared pre-sign 64-recipient and monotonic same-epoch checks still apply to `prepare`). ([#4687](https://github.com/x402-foundation/x402/pull/4687)) - Thanks [@patnir](https://github.com/patnir) and [@cursoragent](https://github.com/cursoragent)!
