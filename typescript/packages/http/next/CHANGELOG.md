# @x402/next Changelog

## 2.35.0

### Minor Changes

- Updated dependencies [f3145f7](https://github.com/x402-foundation/x402/commit/f3145f7)
- Updated dependencies [0bab090](https://github.com/x402-foundation/x402/commit/0bab090)
- Updated dependencies [0f25b57](https://github.com/x402-foundation/x402/commit/0f25b57)
- Updated dependencies [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24)
- Updated dependencies [4732af1](https://github.com/x402-foundation/x402/commit/4732af1)
- Updated dependencies [7741e7f](https://github.com/x402-foundation/x402/commit/7741e7f)
  - @x402/core@2.35.0
  - @x402/extensions@2.35.0
  - @x402/paywall@2.35.0

### Patch Changes

- [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24): Fixed TypeScript projects using `moduleResolution` `"node"` so current packages expose declarations at their public entrypoints. HTTP package `types` fields now point to shipped CJS declarations, and `typesVersions` maps every current public subpath to its shipped CJS declaration. Modern `exports` resolution is unchanged; frozen legacy packages are not modified. ([#4192](https://github.com/x402-foundation/x402/pull/4192)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.34.0

### Minor Changes

- Updated dependencies [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0)
- Updated dependencies [f9f4604](https://github.com/x402-foundation/x402/commit/f9f4604)
  - @x402/core@2.34.0
  - @x402/paywall@2.34.0
  - @x402/extensions@2.34.0

## 2.33.0

### Minor Changes

- Updated dependencies [a7ed5d4](https://github.com/x402-foundation/x402/commit/a7ed5d4)
- Updated dependencies [1c86317](https://github.com/x402-foundation/x402/commit/1c86317)
- Updated dependencies [e014e31](https://github.com/x402-foundation/x402/commit/e014e31)
  - @x402/paywall@2.33.0
  - @x402/extensions@2.33.0
  - @x402/core@2.33.0

### Patch Changes

- [259b988](https://github.com/x402-foundation/x402/commit/259b988): Raise the Next.js peer floor to 15.5.29 on the 15 line and 16.4.6 on the 16 line. The previous floors still allowed releases covered by the 2026-11-19 Next.js advisories. ([#4386](https://github.com/x402-foundation/x402/pull/4386)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.32.0

### Minor Changes

- Updated dependencies [bf3908f](https://github.com/x402-foundation/x402/commit/bf3908f)
- Updated dependencies [4e12019](https://github.com/x402-foundation/x402/commit/4e12019)
  - @x402/extensions@2.32.0
  - @x402/core@2.32.0
  - @x402/paywall@2.32.0

## 2.31.0

### Minor Changes

- Updated dependencies [d3eb19d](https://github.com/x402-foundation/x402/commit/d3eb19d)
- Updated dependencies [cfbfe65](https://github.com/x402-foundation/x402/commit/cfbfe65)
  - @x402/core@2.31.0
  - @x402/paywall@2.31.0
  - @x402/extensions@2.31.0

### Patch Changes

- [b9cbd85](https://github.com/x402-foundation/x402/commit/b9cbd85): Fixed Next.js builds failing with `ERR_MODULE_NOT_FOUND` for `@x402/extensions/bazaar` when Bazaar routes use either a pre-registered or automatically registered extension. The bazaar extension is lazily imported without `webpackIgnore` so the bundler traces `@x402/extensions`. Startup validation runs from that import for routes that declare Bazaar, including pre-registered extensions. ([#3976](https://github.com/x402-foundation/x402/pull/3976)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.30.0

### Minor Changes

- Updated dependencies [0f41a8d](https://github.com/x402-foundation/x402/commit/0f41a8d)
- Updated dependencies [c349511](https://github.com/x402-foundation/x402/commit/c349511)
- Updated dependencies [7074943](https://github.com/x402-foundation/x402/commit/7074943)
- Updated dependencies [6f1a533](https://github.com/x402-foundation/x402/commit/6f1a533)
- Updated dependencies [3c0a740](https://github.com/x402-foundation/x402/commit/3c0a740)
  - @x402/core@2.30.0
  - @x402/paywall@2.30.0
  - @x402/extensions@2.30.0

## 2.29.0

### Minor Changes

- Updated dependencies [636f585](https://github.com/x402-foundation/x402/commit/636f585)
- Updated dependencies [c1212ca](https://github.com/x402-foundation/x402/commit/c1212ca)
- Updated dependencies [87a9877](https://github.com/x402-foundation/x402/commit/87a9877)
- Updated dependencies [b70da0d](https://github.com/x402-foundation/x402/commit/b70da0d)
- Updated dependencies [76f2f28](https://github.com/x402-foundation/x402/commit/76f2f28)
- Updated dependencies [1566e13](https://github.com/x402-foundation/x402/commit/1566e13)
- Updated dependencies [732c181](https://github.com/x402-foundation/x402/commit/732c181)
- Updated dependencies [8c2b431](https://github.com/x402-foundation/x402/commit/8c2b431)
- Updated dependencies [deeb1f4](https://github.com/x402-foundation/x402/commit/deeb1f4)
- Updated dependencies [3525075](https://github.com/x402-foundation/x402/commit/3525075)
- Updated dependencies [e95b066](https://github.com/x402-foundation/x402/commit/e95b066)
- Updated dependencies [3bd3c1d](https://github.com/x402-foundation/x402/commit/3bd3c1d)
- Updated dependencies [43aaecb](https://github.com/x402-foundation/x402/commit/43aaecb)
- Updated dependencies [a9772e5](https://github.com/x402-foundation/x402/commit/a9772e5)
- Updated dependencies [43aaecb](https://github.com/x402-foundation/x402/commit/43aaecb)
- Updated dependencies [bc31d3e](https://github.com/x402-foundation/x402/commit/bc31d3e)
- Updated dependencies [db2c98e](https://github.com/x402-foundation/x402/commit/db2c98e)
- Updated dependencies [7abd80f](https://github.com/x402-foundation/x402/commit/7abd80f)
- Updated dependencies [fa5eb06](https://github.com/x402-foundation/x402/commit/fa5eb06)
- Updated dependencies [374216b](https://github.com/x402-foundation/x402/commit/374216b)
- Updated dependencies [3ca54cb](https://github.com/x402-foundation/x402/commit/3ca54cb)
- Updated dependencies [b609bf5](https://github.com/x402-foundation/x402/commit/b609bf5)
- Updated dependencies [8065278](https://github.com/x402-foundation/x402/commit/8065278)
  - @x402/core@2.29.0
  - @x402/extensions@2.29.0
  - @x402/paywall@2.29.0

### Patch Changes

- [95680ec](https://github.com/x402-foundation/x402/commit/95680ec): Fixed settled null-body responses returning 402 instead of preserving their status and settlement headers. ([#3733](https://github.com/x402-foundation/x402/pull/3733)) - Thanks [@sunruize93-cmyk](https://github.com/sunruize93-cmyk)!
- [20d9924](https://github.com/x402-foundation/x402/commit/20d9924): Fixed custom unpaid text responses being JSON-encoded and losing their configured Content-Type in the proxy and route wrapper. ([#3669](https://github.com/x402-foundation/x402/pull/3669)) - Thanks [@sunruize93-cmyk](https://github.com/sunruize93-cmyk)!
- [374216b](https://github.com/x402-foundation/x402/commit/374216b): Raise runtime and peer dependency floors so installs no longer resolve known-vulnerable releases of axios, express, hono, fastify, Next.js, the MCP SDK, ajv, and the Hedera SDK. ([#3981](https://github.com/x402-foundation/x402/pull/3981)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!

## 2.28.0

### Minor Changes

- Updated dependencies [dd89698](https://github.com/x402-foundation/x402/commit/dd89698)
  - @x402/paywall@2.28.0
  - @x402/core@2.28.0
  - @x402/extensions@2.28.0

## 2.27.0

### Minor Changes

- Updated dependencies [5d3a2b2](https://github.com/x402-foundation/x402/commit/5d3a2b2)
  - @x402/core@2.27.0
  - @x402/extensions@2.27.0
  - @x402/paywall@2.27.0

### Patch Changes

- [5d3a2b2](https://github.com/x402-foundation/x402/commit/5d3a2b2): HTTP resource servers now match protected routes against both the escaped request path and the framework's decoded routing view, requiring payment if either matches. A literal route such as `GET /api/premium` could previously be reached unpaid by encoding its path separator (`/api%2Fpremium`) when the adapter only consulted the escaped path while the framework dispatched on the decoded one. ([#3542](https://github.com/x402-foundation/x402/pull/3542)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.26.0

### Minor Changes

- Updated dependencies [76fe973](https://github.com/x402-foundation/x402/commit/76fe973)
- Updated dependencies [8ae5ff6](https://github.com/x402-foundation/x402/commit/8ae5ff6)
  - @x402/core@2.26.0
  - @x402/extensions@2.26.0
  - @x402/paywall@2.26.0

### Patch Changes

- [b444ce6](https://github.com/x402-foundation/x402/commit/b444ce6): Fixed Next.js adapter body reads consuming the request body before the route handler could read it. ([#3451](https://github.com/x402-foundation/x402/pull/3451)) - Thanks [@viviviviviid](https://github.com/viviviviviid)!
- [bb05610](https://github.com/x402-foundation/x402/commit/bb05610): Preserved leading empty values in repeated query parameters returned by the request adapter. ([#3456](https://github.com/x402-foundation/x402/pull/3456)) - Thanks [@sunruize93-cmyk](https://github.com/sunruize93-cmyk)!

## 2.25.0

### Minor Changes

- [a140d2b](https://github.com/x402-foundation/x402/commit/a140d2b): `withX402` now accepts a `RoutesConfig`, so the route's path pattern can be given explicitly (e.g. `{ "/api/users/[id]": config }`) instead of always registering a wildcard route. Passing a bare route config remains supported and unchanged. When a pattern-keyed config matches no request path, the handler runs without payment and a warning is logged once per wrapper. ([#3309](https://github.com/x402-foundation/x402/pull/3309)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [a140d2b](https://github.com/x402-foundation/x402/commit/a140d2b)
- Updated dependencies [1bc2ae8](https://github.com/x402-foundation/x402/commit/1bc2ae8)
- Updated dependencies [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc)
- Updated dependencies [bbcb974](https://github.com/x402-foundation/x402/commit/bbcb974)
  - @x402/extensions@2.25.0
  - @x402/core@2.25.0
  - @x402/paywall@2.25.0

### Patch Changes

- [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc): Exit the process when eager facilitator sync fails with a permanent capability or route-configuration error, instead of staying up until the first paid request. Transient facilitator timeouts remain retryable. ([#3346](https://github.com/x402-foundation/x402/pull/3346)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.24.0

### Minor Changes

- Updated dependencies [6557149](https://github.com/x402-foundation/x402/commit/6557149)
  - @x402/paywall@2.24.0
  - @x402/core@2.24.0
  - @x402/extensions@2.24.0

## 2.23.0

### Minor Changes

- Updated dependencies [79b6259](https://github.com/x402-foundation/x402/commit/79b6259)
- Updated dependencies [4f58723](https://github.com/x402-foundation/x402/commit/4f58723)
- Updated dependencies [ab1a31a](https://github.com/x402-foundation/x402/commit/ab1a31a)
- Updated dependencies [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3)
- Updated dependencies [656437e](https://github.com/x402-foundation/x402/commit/656437e)
  - @x402/core@2.23.0
  - @x402/paywall@2.23.0
  - @x402/extensions@2.23.0

## 2.22.0

### Minor Changes

- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Validate unsupported `paymentFlow` / `assetTransferMethod` at HTTP server construction and MCP `createPaymentWrapper` when the scheme is registered, and return a generic internal error from HTTP adapters and MCP wrappers for unexpected failures instead of leaking internal error details to clients. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!
- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Require ATM-keyed `paymentFlows` (and `defaultAssetTransferMethod`) on every `SchemeNetworkServer`. Core resolves ATM/flow from the table, rejects unsupported combinations, and always signals non-`authorization` `paymentFlow` on the 402 wire. All schemes currently declare `authorization` only. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [37412e7](https://github.com/x402-foundation/x402/commit/37412e7)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [1601942](https://github.com/x402-foundation/x402/commit/1601942)
  - @x402/core@2.22.0
  - @x402/extensions@2.22.0
  - @x402/paywall@2.22.0

## 2.21.0

### Minor Changes

- Updated dependencies [242d6e9](https://github.com/x402-foundation/x402/commit/242d6e9)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [e335d4f](https://github.com/x402-foundation/x402/commit/e335d4f)
- Updated dependencies [183b270](https://github.com/x402-foundation/x402/commit/183b270)
- Updated dependencies [6b04d5e](https://github.com/x402-foundation/x402/commit/6b04d5e)
- Updated dependencies [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [5192e50](https://github.com/x402-foundation/x402/commit/5192e50)
  - @x402/paywall@2.21.0
  - @x402/extensions@2.21.0
  - @x402/core@2.21.0

### Patch Changes

- [183b270](https://github.com/x402-foundation/x402/commit/183b270): Add a configurable per-request timeout to `HTTPFacilitatorClient` (`FacilitatorConfig.timeoutMs`, default 30s, matching the Go and Python facilitator clients; must be a positive integer of at most 2^31 - 1 milliseconds). `verify()`, `settle()`, and each `getSupported()` attempt now reject with a typed `FacilitatorTimeoutError` — a `FacilitatorResponseError` subclass the HTTP middlewares already surface as a 502 — instead of hanging indefinitely when a facilitator accepts a connection but never completes the response. A `settle()` timeout is indeterminate: the facilitator may still have completed the settlement. The Hono, Express, Fastify, and Next middlewares now attach a rejection handler to the eagerly created facilitator initialization promise, so an initialization failure before the first protected request no longer surfaces as an unhandled rejection; the first protected request still observes the failure and retries initialization. ([#2974](https://github.com/x402-foundation/x402/pull/2974)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148): Set Cache-Control on x402 HTTP payment responses: `no-store` on 402/412 PAYMENT-REQUIRED and settlement failures, and merge `private` on 200 PAYMENT-RESPONSE success so shared caches cannot store user-specific settlement metadata. ([#2990](https://github.com/x402-foundation/x402/pull/2990)) - Thanks [@phdargen](https://github.com/phdargen)!
- [5192e50](https://github.com/x402-foundation/x402/commit/5192e50): Fixed a payment bypass on wildcard (`*`) route patterns: the compiled route regex used `.*?` without the dotAll flag, so a percent-encoded ECMAScript line terminator (e.g. `%E2%80%A8`, `%0A`, `%0D`) surviving path normalization would fail to match, causing `requiresPayment()` to return `false` and the middleware to skip payment verification and settlement entirely. The route regex now compiles with the dotAll flag so wildcard segments match any character, including line terminators. ([#3036](https://github.com/x402-foundation/x402/pull/3036)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!

## 2.20.0

### Minor Changes

- Updated dependencies [b7bfa69](https://github.com/x402-foundation/x402/commit/b7bfa69)
- Updated dependencies [4453a92](https://github.com/x402-foundation/x402/commit/4453a92)
- Updated dependencies [32464a2](https://github.com/x402-foundation/x402/commit/32464a2)
  - @x402/extensions@2.20.0
  - @x402/core@2.20.0
  - @x402/paywall@2.20.0

## 2.19.0

### Minor Changes

- Updated dependencies [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee)
- Updated dependencies [21b0745](https://github.com/x402-foundation/x402/commit/21b0745)
- Updated dependencies [c1f2d90](https://github.com/x402-foundation/x402/commit/c1f2d90)
  - @x402/core@2.19.0
  - @x402/extensions@2.19.0
  - @x402/paywall@2.19.0

## 2.18.0

### Minor Changes

- Updated dependencies [a3ad102](https://github.com/x402-foundation/x402/commit/a3ad102)
  - @x402/core@2.18.0
  - @x402/extensions@2.18.0
  - @x402/paywall@2.18.0

## 2.17.0

### Minor Changes

- Updated dependencies [266b19d](https://github.com/x402-foundation/x402/commit/266b19d)
  - @x402/core@2.17.0
  - @x402/paywall@2.17.0
  - @x402/extensions@2.17.0

## 2.16.0

### Minor Changes

- Updated dependencies [59ac597](https://github.com/x402-foundation/x402/commit/59ac597)
  - @x402/core@2.16.0
  - @x402/extensions@2.16.0
  - @x402/paywall@2.16.0

## 2.15.0

### Minor Changes

- [4ddba37](https://github.com/x402-foundation/x402/commit/4ddba37): Fixed a bug in handleSettlement which never forwarded response headers to processSettlement, so setSettlementOverrides was ignored breaking dynamic pricing for upto and batch-settlement ([#2556](https://github.com/x402-foundation/x402/pull/2556)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [ae0bf9b](https://github.com/x402-foundation/x402/commit/ae0bf9b)
- Updated dependencies [bfa580e](https://github.com/x402-foundation/x402/commit/bfa580e)
- Updated dependencies [6acb8fc](https://github.com/x402-foundation/x402/commit/6acb8fc)
- Updated dependencies [3a60816](https://github.com/x402-foundation/x402/commit/3a60816)
- Updated dependencies [7539e93](https://github.com/x402-foundation/x402/commit/7539e93)
  - @x402/extensions@2.15.0
  - @x402/core@2.15.0
  - @x402/paywall@2.15.0

### Patch Changes

- [4ddba37](https://github.com/x402-foundation/x402/commit/4ddba37): Strip internal settlement-overrides header after settlement reads it, so its not exposed to the client ([#2556](https://github.com/x402-foundation/x402/pull/2556)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.14.0

### Minor Changes

- 0af31dd: Added startup-time JSON-schema validation for bazaar discovery extensions in middleware packages; Removed shallow bazaar validation from core in favor of full schema validation using the extensions package validator
- Updated dependencies [be788e0]
- Updated dependencies [0af31dd]
  - @x402/extensions@2.14.0
  - @x402/core@2.14.0
  - @x402/paywall@2.14.0

## 2.13.0

### Minor Changes

- 92f23c2: Bump next and react versions
- Updated dependencies [49ea054]
- Updated dependencies [e35becf]
- Updated dependencies [ad08a9a]
- Updated dependencies [f3deb60]
- Updated dependencies [5fca9f3]
- Updated dependencies [95f2094]
- Updated dependencies [49ea054]
  - @x402/extensions@2.13.0
  - @x402/paywall@2.13.0
  - @x402/core@2.13.0

## 2.12.0

### Minor Changes

- 45d7d19: Added setSettlementOverrides
- 45d7d19: Added cancellationDispatcher for failed route handlers
- Updated dependencies [608034f]
- Updated dependencies [d235050]
- Updated dependencies [45d7d19]
- Updated dependencies [ee7c156]
  - @x402/core@2.12.0
  - @x402/extensions@2.12.0
  - @x402/paywall@2.12.0

## 2.11.0

### Minor Changes

- Updated dependencies [a051f48]
- Updated dependencies [032295b]
- Updated dependencies [dc04108]
- Updated dependencies [484030b]
  - @x402/core@2.11.0
  - @x402/paywall@2.11.0
  - @x402/extensions@2.11.0

## 2.10.0

### Minor Changes

- Updated dependencies [a25800e]
- Updated dependencies [9424291]
- Updated dependencies [37b8347]
- Updated dependencies [a4e4911]
  - @x402/paywall@2.10.0
  - @x402/extensions@2.10.0
  - @x402/core@2.10.0

## 2.9.0

### Minor Changes

- 2250cae: Migrated project from coinbase/x402 to x402-foundation/x402 organization

### Patch Changes

- Updated dependencies [8cf3fca]
- Updated dependencies [c0e3969]
- Updated dependencies [2250cae]
- Updated dependencies [d352574]
  - @x402/core@2.9.0
  - @x402/paywall@2.9.0
  - @x402/extensions@2.9.0

## 2.8.0

### Minor Changes

- 4c1e44f: Treat malformed facilitator success payloads as upstream facilitator errors and return 502 responses from framework middleware instead of flattening them into payment failures.
- Updated dependencies [4f2f4f3]
- Updated dependencies [067f297]
- Updated dependencies [067f297]
- Updated dependencies [4c1e44f]
- Updated dependencies [5135fab]
  - @x402/extensions@2.8.0
  - @x402/core@2.8.0
  - @x402/paywall@2.8.0

## 2.7.0

### Minor Changes

- Updated dependencies [34d2442]
- Updated dependencies [8b731cb]
- Updated dependencies [f2bbb5c]
- Updated dependencies [8931cb3]
- Updated dependencies [34d2442]
  - @x402/extensions@2.7.0
  - @x402/core@2.7.0
  - @x402/paywall@2.7.0

## 2.6.0

### Minor Changes

- aeef1bf: Added dynamic function for servers to generate custom response for settlement failures defaulting to empty
- 205257b: Cleaned up dependencies
- 2564781: Include PAYMENT-RESPONSE header on settlement failure responses
- Updated dependencies [f41baed]
- Updated dependencies [aeef1bf]
- Updated dependencies [2564781]
- Updated dependencies [b341973]
- Updated dependencies [29fe09a]
  - @x402/core@2.6.0
  - @x402/paywall@2.6.0

## 2.5.0

### Minor Changes

- Updated dependencies [96a9db0]
- Updated dependencies [7fe268f]
- Updated dependencies [1ab1c86]
- Updated dependencies [d0a2b11]
- Updated dependencies
  - @x402/core@2.5.0
  - @x402/extensions@2.5.0
  - @x402/paywall@2.4.1

## 2.4.0

### Minor Changes

- Updated dependencies [57a5488]
- Updated dependencies [018181b]
- Updated dependencies [3fb55d7]
  - @x402/core@2.4.0
  - @x402/extensions@2.4.0
  - @x402/paywall@2.4.0

## 2.3.0

### Minor Changes

- 51b8445: Bumped @x402/core dependency to 2.3.0

### Patch Changes

- Updated dependencies [51b8445]
- Updated dependencies [51b8445]
- Updated dependencies [51b8445]
- Updated dependencies [fe42994]
- Updated dependencies [51b8445]
  - @x402/core@2.3.0
  - @x402/paywall@2.3.0
  - @x402/extensions@2.3.0

## 2.0.0

- Implements x402 2.0.0 for the TypeScript SDK.

## 1.0.0

- Implements x402 1.0.0 for the TypeScript SDK.
