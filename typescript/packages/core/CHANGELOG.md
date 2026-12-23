# @x402/core Changelog

## 2.35.0

### Minor Changes

- [0bab090](https://github.com/x402-foundation/x402/commit/0bab090): Add optional `paymentPayload` to `PaymentCreationFailureContext` (populated when payload creation fails after `schemeNetworkClient.createPaymentPayload` returns, e.g. during extension enrichment or `afterPaymentCreation` hooks) and optional `delivered` to `PaymentResponseContext` (populated as `status >= 200 && status < 300` by `x402HTTPClient.processPaymentResult`). ([#4723](https://github.com/x402-foundation/x402/pull/4723)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!
- [f3145f7](https://github.com/x402-foundation/x402/commit/f3145f7): Read payment headers in `x402HTTPClient.processResponse()` when a response has a JSON content type but no body. ([#4779](https://github.com/x402-foundation/x402/pull/4779)) - Thanks [@fonecc](https://github.com/fonecc)!
- [0f25b57](https://github.com/x402-foundation/x402/commit/0f25b57): Report `ResponseBodyTooLargeError` immediately when a response exceeds the byte limit, even if cancelling the stream stalls or fails. ([#4738](https://github.com/x402-foundation/x402/pull/4738)) - Thanks [@fonecc](https://github.com/fonecc)!
- [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24): Fixed TypeScript projects using `moduleResolution` `"node"` so current packages expose declarations at their public entrypoints. HTTP package `types` fields now point to shipped CJS declarations, and `typesVersions` maps every current public subpath to its shipped CJS declaration. Modern `exports` resolution is unchanged; frozen legacy packages are not modified. ([#4192](https://github.com/x402-foundation/x402/pull/4192)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [4732af1](https://github.com/x402-foundation/x402/commit/4732af1): Fixed payment creation hooks to share a context per call and notify failure hooks for cleanup when a before hook aborts or throws, without allowing recovery to override the rejection. ([#3898](https://github.com/x402-foundation/x402/pull/3898)) - Thanks [@0204zll](https://github.com/0204zll)!
- [7741e7f](https://github.com/x402-foundation/x402/commit/7741e7f): Accept prices and percents (`"10%"`) for SVM exact split receiver amounts, resolved to base units on the server. ([#4732](https://github.com/x402-foundation/x402/pull/4732)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.34.0

### Minor Changes

- [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0): Reject batch-settlement `voucher` and `deposit` payloads while the channel has a pending timed withdrawal, with the new `invalid_batch_settlement_evm_withdrawal_pending` reason, and mirror `withdrawRequestedAt` so outstanding vouchers are claimed first. `refund` payloads stay allowed. A failed deposit settle carries the channel snapshot in `extra.channelState`, and a self-managed server now also releases its admission lock on any structured `/verify` rejection. ([#4571](https://github.com/x402-foundation/x402/pull/4571)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent), [@erkancamli](https://github.com/erkancamli)!

## 2.33.0

### Minor Changes

- [e014e31](https://github.com/x402-foundation/x402/commit/e014e31): Resolve a scheme registered for a network pattern such as `eip155:*` on a network that also has a different scheme registered for it, in both the client and the resource server. ([#4372](https://github.com/x402-foundation/x402/pull/4372)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!

## 2.32.0

### Minor Changes

- [4e12019](https://github.com/x402-foundation/x402/commit/4e12019): Fixed `x402Client.createPaymentPayload` throwing `TypeError` when a payment option has a missing or non-string `asset`. The client drops that option and pays a remaining valid option. If none remain, it throws an error that the payment requirement is missing `asset`. EVM `findDefaultAsset` returns undefined for a non-string asset. ([#4290](https://github.com/x402-foundation/x402/pull/4290)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.31.0

### Minor Changes

- [d3eb19d](https://github.com/x402-foundation/x402/commit/d3eb19d): Export `prepareHttpServer` and `PreparedHttpServer` from `@x402/core/server` and `@x402/core/http`. The helper owns the facilitator initialization the Express, Fastify, Hono, and Next middlewares previously duplicated: the eager `initialize()` promise shared with the first protected request, the retry after a retryable failure, and the fatal startup exit. Paywall registration is unchanged. The four adapters now share it, and their behavior is unchanged. ([#4183](https://github.com/x402-foundation/x402/pull/4183)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!
- [cfbfe65](https://github.com/x402-foundation/x402/commit/cfbfe65): Facilitator before-verify and before-settle hooks can return an optional `message` with an abort. Verify copies it to `invalidMessage`. Settle resolves with `success: false` and copies it to `errorMessage`, including when the message is an empty string. An omitted message leaves that field undefined. `settle()` no longer rejects with `Settlement aborted:` when a before-settle hook aborts. ([#4099](https://github.com/x402-foundation/x402/pull/4099)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.30.0

### Minor Changes

- [c349511](https://github.com/x402-foundation/x402/commit/c349511): Pre-facilitator settlement failures (for example a `beforeSettle` abort or throw, or `enrichSettlementPayload` failing) now dispatch `settlement_preflight_failed` cancellation to `onVerifiedPaymentCanceled` hooks and the scheme's `settleOnCancel`, then rethrow the original error. No cancel is dispatched for an after-handler settle on a flow that already settled before the handler. `onVerifiedPaymentCanceled` contexts also gain an optional `verifyResult`, set for `after_verify_aborted`. **Behavior change:** `onSettleFailure` hooks now run only once the facilitator was reached, so they no longer fire (or recover) for failures that happen before the facilitator call, matching the Go SDK. `VerifiedPaymentCancellationReason` gains `settlement_preflight_failed`; exhaustive `switch` statements over it need a new case. ([#4061](https://github.com/x402-foundation/x402/pull/4061)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!

### Patch Changes

- [0f41a8d](https://github.com/x402-foundation/x402/commit/0f41a8d): Rename resource-server gate hook throw outcomes to phase-specific codes: a throwing `beforeVerify` hook now returns `before_verify_hook_error` with message `before verify hook failed`, and a throwing `beforeSettle` hook now fails closed with `before_settle_hook_error` and `before settle hook failed`. Behavior is unchanged aside from the reason and message strings. ([#4133](https://github.com/x402-foundation/x402/pull/4133)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [7074943](https://github.com/x402-foundation/x402/commit/7074943): Isolate errors from advisory `x402Facilitator` hooks: a throwing `afterVerify`, `afterSettle`, `onVerifyFailure` or `onSettleFailure` hook is now logged and skipped instead of changing the verify/settle outcome. Previously a throwing `afterSettle` hook fired `onSettleFailure` hooks and rejected `settle()` after settlement had already executed onchain. Gate hooks (`beforeVerify`, `beforeSettle`) still fail closed: a throw stops verification or settlement before the scheme facilitator is called. ([#3151](https://github.com/x402-foundation/x402/pull/3151)) - Thanks [@hung-yueh](https://github.com/hung-yueh)!
- [3c0a740](https://github.com/x402-foundation/x402/commit/3c0a740): `decodePaymentSignatureHeader`, `decodePaymentRequiredHeader`, and `decodePaymentResponseHeader` throw when a header decodes to non-object JSON. ([#4051](https://github.com/x402-foundation/x402/pull/4051)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.29.0

### Minor Changes

- [db2c98e](https://github.com/x402-foundation/x402/commit/db2c98e): Require canonical CAIP-2 network identifiers for Algorand and remove support for full genesis hashes as network values. Clients, servers, and facilitators must use the truncated 32-character network references introduced in `@x402/avm` 2.20.0. ([#3894](https://github.com/x402-foundation/x402/pull/3894)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@cursoragent](https://github.com/cursoragent)!
- [8065278](https://github.com/x402-foundation/x402/commit/8065278): Depend on zod ^4.6.6 so GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404) is fixed. There is no patched zod 3.x. `PaymentRequired` `accepts`, the legacy `x402Response` and discovered-resource `accepts` arrays, legacy discovery `items`, legacy supported `kinds`, and SIWX `resources` now reject more than 1024 entries. Inferred payment object types are unchanged. The re-exported `z`, schema classes, and `parsePaymentRequired` / `parsePaymentRequirements` / `parsePaymentPayload` results are zod 4. Code that passed those schemas into a zod 3 API, or read `ZodError.errors`, needs zod 4 (use `.issues`). Legacy `processPriceToAtomicAmount` error text now uses zod 4 issue messages, for example "expected number to be >=0.0001". ([#3983](https://github.com/x402-foundation/x402/pull/3983)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

### Patch Changes

- [636f585](https://github.com/x402-foundation/x402/commit/636f585): Add `AfterSettleAbortError`: an `afterSettle` hook can throw it to fail an onchain-successful settle closed (`success: false`) while keeping transaction, amount, payer, and onchain extra. HTTP `PAYMENT-RESPONSE` and MCP `_meta` forward that receipt, and other `afterSettle` errors stay non-fatal. EVM batch-settlement deposit persistence failures now abort this way instead of surfacing as successful settles. ([#3994](https://github.com/x402-foundation/x402/pull/3994)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [76f2f28](https://github.com/x402-foundation/x402/commit/76f2f28): Bound the response bodies buffered by facilitator and Bazaar discovery clients: 1 MiB for control-plane responses (verify, settle, supported) and 4 MiB for discovery pages. A larger body throws `ResponseBodyTooLargeError` and cancels the stream instead of buffering the rest. Ports the Go behavior from #2973 to TypeScript. ([#3400](https://github.com/x402-foundation/x402/pull/3400)) - Thanks [@Ectsang](https://github.com/Ectsang)!
- [732c181](https://github.com/x402-foundation/x402/commit/732c181): Include the rejection reason (`error`) in the JSON 402 body for non-browser clients when no custom unpaid response is provided, and return `{ error: "settlement_failed" }` instead of `{}` from the Express adapter's settlement catch-all, so agent clients that read the body instead of the PAYMENT-REQUIRED header can tell why a payment was rejected. ([#3795](https://github.com/x402-foundation/x402/pull/3795)) - Thanks [@clawdbotworker](https://github.com/clawdbotworker)!
- [8c2b431](https://github.com/x402-foundation/x402/commit/8c2b431): Fixed `@x402/paywall` auto-detection. Browser 402 responses served the static fallback page even when `@x402/paywall` was installed, because core called a `getPaywallHtml` export that v2 removed (and used `require`, which ESM builds don't have). Core now imports `@x402/paywall` at request time when no paywall provider is registered, and renders its EVM, Solana or Algorand paywall when the route's first payment option is an `exact` payment on one of those networks. Other routes keep the static page. ([#3600](https://github.com/x402-foundation/x402/pull/3600)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [3525075](https://github.com/x402-foundation/x402/commit/3525075): Run facilitator `afterVerify` hooks when verify returns `isValid: false`. `onVerifyFailure` runs only when verify throws. ([#3989](https://github.com/x402-foundation/x402/pull/3989)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [e95b066](https://github.com/x402-foundation/x402/commit/e95b066): Require payment for HEAD requests when the matching route is configured for GET. ([#3796](https://github.com/x402-foundation/x402/pull/3796)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!
- [3bd3c1d](https://github.com/x402-foundation/x402/commit/3bd3c1d): Fixed method-less routes and single route configs matching `OPTIONS` preflight requests, which answered the browser's CORS preflight with a 402. Routes keyed explicitly as `"OPTIONS /path"` still require payment. ([#3738](https://github.com/x402-foundation/x402/pull/3738)) - Thanks [@agnij-dutta](https://github.com/agnij-dutta)!
- [bc31d3e](https://github.com/x402-foundation/x402/commit/bc31d3e): Stop `createPaymentRequiredResponse` from mutating the extensions object it is given. The response aliased that object and the `enrichPaymentRequiredResponse` output was written through the alias, so a declaration was replaced by the 402 enrichment before `enrichSettlementResponse` could read it. For `offer-receipt` that meant a route declaring `includeTxHash: true` always issued receipts with an empty `transaction`. ([#3826](https://github.com/x402-foundation/x402/pull/3826)) - Thanks [@holistis](https://github.com/holistis)!
- [7abd80f](https://github.com/x402-foundation/x402/commit/7abd80f): Call scheme `settleOnCancel` even when no before-handler settle has completed, passing the completed `settledPhases` so the scheme decides. A failure-path receipt includes a cancel settle only when a before-handler settlement exists; otherwise it echoes that settlement or is omitted, and MCP rethrows the handler error when there is no failure receipt. SVM `upto` and auth-capture `settleOnCancel` return nothing unless the before-handler settle already completed. ([#3993](https://github.com/x402-foundation/x402/pull/3993)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- [fa5eb06](https://github.com/x402-foundation/x402/commit/fa5eb06): `resolveSettlementOverrideAmount()` now enforces the settlement override ceiling against `PaymentRequirements.amount` across raw, percent, and dollar override formats. Previously a settlement override could resolve above the requirement's authorized maximum, which contradicts the documented `SettlementOverrides.amount` contract and the `upto` scheme's maximum-amount rule. ([#3338](https://github.com/x402-foundation/x402/pull/3338)) - Thanks [@Eras256](https://github.com/Eras256) and [@claude](https://github.com/claude)!
- [3ca54cb](https://github.com/x402-foundation/x402/commit/3ca54cb): Reject malformed V2 network identifiers that do not match CAIP-2 syntax. ([#3285](https://github.com/x402-foundation/x402/pull/3285)) - Thanks [@shibutatsu](https://github.com/shibutatsu)!
- [b609bf5](https://github.com/x402-foundation/x402/commit/b609bf5): Fixed `x402Facilitator.derivePattern()` silently dropping wildcard network matching when a single `register()`/`registerV1()` call spans more than one CAIP-2 namespace (e.g. `["stellar:testnet", "stellar:futurenet", "eip155:8453"]`). Previously any mixed-namespace registration collapsed to a single literal exact-match pattern derived from `networks[0]`, discarding the wildcard a same-namespace group would otherwise have earned on its own — even for a namespace with multiple explicitly registered networks. Each namespace present in a registration now derives its own wildcard pattern independently. ([#3215](https://github.com/x402-foundation/x402/pull/3215)) - Thanks [@Eras256](https://github.com/Eras256) and [@claude](https://github.com/claude)!

## 2.28.0

### Minor Changes

- Bumped to align version with dependent packages

## 2.27.0

### Minor Changes

- [5d3a2b2](https://github.com/x402-foundation/x402/commit/5d3a2b2): HTTP resource servers now match protected routes against both the escaped request path and the framework's decoded routing view, requiring payment if either matches. A literal route such as `GET /api/premium` could previously be reached unpaid by encoding its path separator (`/api%2Fpremium`) when the adapter only consulted the escaped path while the framework dispatched on the decoded one. ([#3542](https://github.com/x402-foundation/x402/pull/3542)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.26.0

### Minor Changes

- [76fe973](https://github.com/x402-foundation/x402/commit/76fe973): Pass the resolved atomic `spendControls` cap to every scheme on `PaymentPayloadContext.maxAmountPerPayment` (omitted when uncapped) so capital-locking schemes can reuse client policy without re-resolving it. Batch-settlement EVM servers always announce `extra.minDeposit` (default `10 × amount`, optional per-route override via `accepts.extra.minDeposit`). Clients size deposits from the hint when valid, clamped to that cap × `depositMultiplier` when a spend cap is set. Uncapped payments (`spendControls: false` or no per-asset cap) also leave deposits uncapped. Older 402s fall back to `depositMultiplier` for sizing. Servers may opt in to SDK enforcement via `enforceMinDeposit: true` (default off; facilitator never enforces). Export `invalid_batch_settlement_evm_deposit_below_min_deposit` for custom server enforcement. ([#3372](https://github.com/x402-foundation/x402/pull/3372)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!

## 2.25.0

### Minor Changes

- [1bc2ae8](https://github.com/x402-foundation/x402/commit/1bc2ae8): Populate `extensionResponses` on verify/settle from the facilitator `EXTENSION-RESPONSES` header as a server-internal sidechannel (aligned with Python). Do not merge into `extensions`; strip the sidechannel from buyer-facing `PAYMENT-RESPONSE` encoding. ([#3278](https://github.com/x402-foundation/x402/pull/3278)) - Thanks [@Bartok9](https://github.com/Bartok9)!
- [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc): Exit the process when eager facilitator sync fails with a permanent capability or route-configuration error, instead of staying up until the first paid request. Transient facilitator timeouts remain retryable. ([#3346](https://github.com/x402-foundation/x402/pull/3346)) - Thanks [@phdargen](https://github.com/phdargen)!
- [bbcb974](https://github.com/x402-foundation/x402/commit/bbcb974): `x402ResourceServer.buildPaymentRequirements()` now throws when no scheme server is registered for the requested scheme and network, instead of logging a `console.warn` and resolving with an empty array. It previously produced a 402 response carrying an empty `accepts` list, which is unusable to a client and gives no signal that the server is misconfigured. The new error matches the adjacent guard that already throws when the facilitator does not advertise the scheme and network. This is a breaking change. A call that previously resolved with `[]` now rejects, so any resource server that reaches a priced route without a registered scheme server changes from answering 402 to surfacing an error. Callers must register a scheme server for every network they price a route on. ([#3051](https://github.com/x402-foundation/x402/pull/3051)) - Thanks [@VedantAnand17](https://github.com/VedantAnand17) and [@cursoragent](https://github.com/cursoragent), [@phdargen](https://github.com/phdargen)!

## 2.24.0

### Minor Changes

- Bumped to align version with dependent packages

## 2.23.0

### Minor Changes

- [79b6259](https://github.com/x402-foundation/x402/commit/79b6259): Add scheme hooks for usage-based payments: `SchemeNetworkServer.settleOnCancel` settles once when a verified payment is canceled, and `dynamicExtraFields` excludes per-response `extra` keys from v2 requirement matching. Export `resolveFailurePathSettlement` and use it in MCP so handler failure/throw paths prefer cancel/refund receipts (with deposit recovery `extra` on failed cancel) over echoing the before-handler deposit alone. ([#3094](https://github.com/x402-foundation/x402/pull/3094)) - Thanks [@phdargen](https://github.com/phdargen) and [@lgalabru](https://github.com/lgalabru)!
- [4f58723](https://github.com/x402-foundation/x402/commit/4f58723): Normalize each mechanism's default assets into `DEFAULT_ASSETS` + `getDefaultAsset` / `findDefaultAsset`, and add client `spendControls`: by default only recognized pegged assets are allowed with a `$1` USD cap; opt into other tokens via `allowedAssets` (list with optional integer atomic `maxAmountPerPayment`, or `true` to allow any); pass `spendControls: false` to disable all spend controls. A non-integer per-asset cap is a config error; a non-integer 402 amount on that path is dropped. Keeta, XRPL, and Concordium now ship USD defaults (USDC, RLUSD, USDR). XRPL pins the RLUSD issuer in the client scheme before signing. `$` settlement overrides throw when `getAssetDecimals` is unknown instead of guessing 6 decimals. Notable API moves: `DEFAULT_STABLECOINS` / `USDC_CONFIG` / `DEFAULT_ASSET_BY_NETWORK` → `DEFAULT_ASSETS` (list per network); identifier field `address` / `asaId` → `asset`; TVM `getDefaultAsset` returns an entry (use `.asset`). EVM `getAssetDecimals` is asset-aware; aptos unknown networks throw; EVM/SVM register helpers scope v1 networks to `config.networks`. Paywall uses `spendControls: false` (UI approval); MCP forwards `spendControls`. ([#3124](https://github.com/x402-foundation/x402/pull/3124)) - Thanks [@phdargen](https://github.com/phdargen)!
- [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3): Require SIWX client origin binding before signing. `x402HTTPClient.handlePaymentRequired` now accepts the response URL and passes it to hooks via `PaymentRequiredContext.requestUrl`. **`createSIWxPayload(serverExtension, signer, requestUrl)`** — new required third argument: the final URL of the 402 response (after redirects). Callers that previously invoked `createSIWxPayload(info, signer)` must pass the response URL; signing is refused when challenge `domain` or `uri` origin does not match that URL's origin. ([#3133](https://github.com/x402-foundation/x402/pull/3133)) - Thanks [@phdargen](https://github.com/phdargen)!
- [656437e](https://github.com/x402-foundation/x402/commit/656437e): Keep public `Money` as `string | number`, but parse and convert internally as decimal strings only. `parseMoney` / `parseMoneyString` return the extracted decimal substring; `MoneyParser` amount is `string | number` (`parsePrice` always passes a string). `convertToTokenAmount` pads/truncates toward zero including to `"0"` instead of throwing on dust. ([#3154](https://github.com/x402-foundation/x402/pull/3154)) - Thanks [@phdargen](https://github.com/phdargen)!

### Patch Changes

- [ab1a31a](https://github.com/x402-foundation/x402/commit/ab1a31a): Handled missing accepted payment requirements without leaking a runtime error. ([#3180](https://github.com/x402-foundation/x402/pull/3180)) - Thanks [@JasonColapietro](https://github.com/JasonColapietro)!

## 2.22.0

### Minor Changes

- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Validate unsupported `paymentFlow` / `assetTransferMethod` at HTTP server construction and MCP `createPaymentWrapper` when the scheme is registered, and return a generic internal error from HTTP adapters and MCP wrappers for unexpected failures instead of leaking internal error details to clients. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!
- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Require ATM-keyed `paymentFlows` (and `defaultAssetTransferMethod`) on every `SchemeNetworkServer`. Core resolves ATM/flow from the table, rejects unsupported combinations, and always signals non-`authorization` `paymentFlow` on the 402 wire. All schemes currently declare `authorization` only. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!

### Patch Changes

- [37412e7](https://github.com/x402-foundation/x402/commit/37412e7): Fixed a paywall bypass where a backslash in a `:param`/`[param]` segment let an unauthenticated request reach a protected handler. `normalizePath` rewrote `\` to `/` after decoding, so the middleware saw more segments than the framework router did, missed the route, and fell through to the handler with nothing settled. Percent-escapes are now decoded one segment at a time and any separator they yield is re-escaped, matching the Go and Python SDKs. Reachable on Express via a raw `\` and on Hono via `%5C`. ([#3116](https://github.com/x402-foundation/x402/pull/3116)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe) and [@claude](https://github.com/claude)!
- [1601942](https://github.com/x402-foundation/x402/commit/1601942): Fixed trailing wildcard route matching when `normalizePath` strips a trailing slash, so bare prefix paths like `/api/premium` and `/api/premium/` still require payment under a `/*` route pattern. ([#3073](https://github.com/x402-foundation/x402/pull/3073)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.21.0

### Minor Changes

- [e805616](https://github.com/x402-foundation/x402/commit/e805616): `builder-code` `s` entries now use dedicated, non-overlapping reservations per party instead of one shared cap: `MAX_CLIENT_SERVICE_CODES` (5) for `BuilderCodeClientExtension`, `MAX_SERVER_SERVICE_CODES` (5) for `declareBuilderCodeExtension`, and a new `MAX_FACILITATOR_SERVICE_CODES` (1) reservation for `BuilderCodeFacilitatorExtension`'s new `serviceCode` config option. `MAX_SERVICE_CODES` is now the sum of the three (11) and is enforced by the facilitator as a defensive backstop, so a compliant client and server can no longer have their entries silently dropped by each other. The resource server's extension echo validation also now rejects a client echo whose `s` exceeds the combined client+server budget outright, instead of accepting it and leaving truncation to the facilitator. ([#3027](https://github.com/x402-foundation/x402/pull/3027)) - Thanks [@ethanoroshiba](https://github.com/ethanoroshiba)!
- [183b270](https://github.com/x402-foundation/x402/commit/183b270): Add a configurable per-request timeout to `HTTPFacilitatorClient` (`FacilitatorConfig.timeoutMs`, default 30s, matching the Go and Python facilitator clients; must be a positive integer of at most 2^31 - 1 milliseconds). `verify()`, `settle()`, and each `getSupported()` attempt now reject with a typed `FacilitatorTimeoutError` — a `FacilitatorResponseError` subclass the HTTP middlewares already surface as a 502 — instead of hanging indefinitely when a facilitator accepts a connection but never completes the response. A `settle()` timeout is indeterminate: the facilitator may still have completed the settlement. The Hono, Express, Fastify, and Next middlewares now attach a rejection handler to the eagerly created facilitator initialization promise, so an initialization failure before the first protected request no longer surfaces as an unhandled rejection; the first protected request still observes the failure and retries initialization. ([#2974](https://github.com/x402-foundation/x402/pull/2974)) - Thanks [@notorious-d-e-v](https://github.com/notorious-d-e-v)!
- [e335d4f](https://github.com/x402-foundation/x402/commit/e335d4f): Registered client extensions now always receive `enrichPaymentPayload`, regardless of whether the resource server advertised the extension key in `PaymentRequired.extensions`. Server declarations continue to govern field preservation via merge and echo validation. Extensions that require a server declaration must no-op internally when the server did not advertise them. ([#2994](https://github.com/x402-foundation/x402/pull/2994)) - Thanks [@phdargen](https://github.com/phdargen)!
- [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148): Set Cache-Control on x402 HTTP payment responses: `no-store` on 402/412 PAYMENT-REQUIRED and settlement failures, and merge `private` on 200 PAYMENT-RESPONSE success so shared caches cannot store user-specific settlement metadata. ([#2990](https://github.com/x402-foundation/x402/pull/2990)) - Thanks [@phdargen](https://github.com/phdargen)!
- [e805616](https://github.com/x402-foundation/x402/commit/e805616): Merge server and client builder-code `s` arrays during extension re-merge instead of dropping the client's (fully deduped, including duplicates within either side), and treat echoed builder-code `s` specifically as additive (client-first, with scalar/array coercion) in extension echo validation. Other extensions' array fields, and payment-requirements `extra` matching, are unaffected and continue to require exact array equality. ([#3027](https://github.com/x402-foundation/x402/pull/3027)) - Thanks [@ethanoroshiba](https://github.com/ethanoroshiba)!
- [5192e50](https://github.com/x402-foundation/x402/commit/5192e50): Fixed a payment bypass on wildcard (`*`) route patterns: the compiled route regex used `.*?` without the dotAll flag, so a percent-encoded ECMAScript line terminator (e.g. `%E2%80%A8`, `%0A`, `%0D`) surviving path normalization would fail to match, causing `requiresPayment()` to return `false` and the middleware to skip payment verification and settlement entirely. The route regex now compiles with the dotAll flag so wildcard segments match any character, including line terminators. ([#3036](https://github.com/x402-foundation/x402/pull/3036)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!

## 2.20.0

### Minor Changes

- [4453a92](https://github.com/x402-foundation/x402/commit/4453a92): Throw a clear error when the `HTTPFacilitatorClient` `createAuthHeaders` callback returns a flat headers object instead of one keyed by facilitator path (`verify`/`settle`/`supported`). Previously this silently dropped authentication on every request. Also documented the expected shape on the `createAuthHeaders` option. ([#2957](https://github.com/x402-foundation/x402/pull/2957)) - Thanks [@cristianizzo](https://github.com/cristianizzo)!

## 2.19.0

### Minor Changes

- [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee): Widen the resource-server and extension `AfterVerifyHook` contracts so a hook can return `{ abort: true, reason, message? }`. When an after-verify hook aborts, `verifyPayment` stops the remaining after-verify hooks, dispatches verified-payment cancellation so a scheme that already reserved state can clear it when a later hook aborts. Existing `skipHandler` accumulation for non-aborting hooks is unchanged. This lets schemes defer their first authoritative state mutation until after verification succeeds without leaking reservations when a later hook aborts. When `onVerifyFailure` recovers with a verify result, that result now also runs through after-verify hooks (same as a normal successful verify), so schemes can still commit post-verify state after recovery. ([#2863](https://github.com/x402-foundation/x402/pull/2863)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.18.0

### Minor Changes

- [a3ad102](https://github.com/x402-foundation/x402/commit/a3ad102): Fixed cross-SDK MCP interop: optional `PaymentRequired`/`ResourceInfo`/`PaymentPayload` wire fields serialized as explicit `null` by the Python and Go SDKs are now accepted and normalized to `undefined` instead of failing validation. The MCP client routes both result and error extraction through `parsePaymentRequired`, so 402 responses from other implementations reliably trigger auto-payment. ([#2774](https://github.com/x402-foundation/x402/pull/2774)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.17.0

### Minor Changes

- [266b19d](https://github.com/x402-foundation/x402/commit/266b19d): Added an optional `validateFacilitatorSupport` hook to `SchemeNetworkServer` and wired it into `x402ResourceServer.initialize()`. After supported kinds are loaded, each registered scheme that the facilitator actually supports is asked to validate the advertised capabilities against its own configuration; any reported problems are aggregated and thrown so misconfigurations fail fast at server startup, not just on the first protected request. ([#2700](https://github.com/x402-foundation/x402/pull/2700)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.16.0

### Minor Changes

- [59ac597](https://github.com/x402-foundation/x402/commit/59ac597): Added a dynamicInfoFields capability so an extension can mark certain info fields (nonces, timestamps) as regenerated per PaymentRequired response. Those fields are then excluded from the client-echo validatio (extension_echo_mismatch), while all other fields stay strictly compared. Wired into the offer-receipt (["offers"]) and sign-in-with-x (["nonce", "issuedAt", "expirationTime"]) extensions. ([#2653](https://github.com/x402-foundation/x402/pull/2653)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.15.0

### Minor Changes

- [bfa580e](https://github.com/x402-foundation/x402/commit/bfa580e): Add transport-agnostic `parsePaymentResult` and simplify the parsed result to `HTTPResourceResponse` (`{ status, body, header }`), where `header` is the decoded `SettleResponse` (from `PAYMENT-RESPONSE`) or `PaymentRequired` (from `PAYMENT-REQUIRED`, whose `error` carries the server's failure reason). This lets clients surface server-delivered payment errors without branching. ([#2558](https://github.com/x402-foundation/x402/pull/2558)) - Thanks [@phdargen](https://github.com/phdargen)!

### Patch Changes

- [3a60816](https://github.com/x402-foundation/x402/commit/3a60816): Harden wildcard route and network pattern matching. ([#2541](https://github.com/x402-foundation/x402/pull/2541)) - Thanks [@skyc1e](https://github.com/skyc1e)!
- [7539e93](https://github.com/x402-foundation/x402/commit/7539e93): Fixed client extension echo merging to preserve server-declared extension fields while adding client-provided extension data ([#2561](https://github.com/x402-foundation/x402/pull/2561)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.14.0

### Minor Changes

- be788e0: Thread Bazaar service metadata from HTTP `RouteConfig` and MCP `PaymentWrapperConfig` into `PaymentRequired.resource`, and extend bazaar facilitator discovery/catalog types so verified payments persist description, MIME type, service metadata, and echoed extension payloads.
- 0af31dd: Added startup-time JSON-schema validation for bazaar discovery extensions in middleware packages; Removed shallow bazaar validation from core in favor of full schema validation using the extensions package validator

## 2.13.0

### Minor Changes

- 49ea054: Add extension hook adapters for client and HTTP flows
- ad08a9a: Preserve %2F/%5C in normalizePath so encoded path separators can no longer hide segment boundaries from :param route regexes, closing a paywall bypass on requests like /api/report/a%2Fb.
- 5fca9f3: Allow paymentPayload.accepted.extra to include additive client fields, while all server-declared fields still have to match
- 95f2094: Replace the dynamic fallback paywall HTML (used when @x402/paywall is not installed) with a static template, eliminating reflected XSS surface from interpolated request URLs and config values.

## 2.12.0

### Minor Changes

- 608034f: Added Bazaar service metadata fields (`serviceName`, `tags`, `iconUrl`) on `ResourceInfo`, plus `isValidServiceName` / `sanitizeTags` / `isValidIconUrl` / `sanitizeResourceServiceMetadata` helpers in `@x402/extensions/bazaar` that `extractDiscoveryInfo` now applies with soft-drop semantics. Fields are optional and additive — providers that omit them produce byte-identical 402 bodies.
- 45d7d19: - Extended scheme surface with optional schemeHooks
  - Added skip primitives to verify/route/settle for custom flows
  - Added VerifyResponse / SettleResponse extra
  - Added onPaymentResponse client hook and processPaymentResult utility
- d235050: Log the `EXTENSION-RESPONSES` header from facilitator verify/settle responses. The HTTP facilitator client decodes the header and logs allowlisted fields (`status`, `rejectedReason`, `reason`, `code`) without attaching data to `VerifyResponse` or `SettleResponse`.

## 2.11.0

### Minor Changes

- a051f48: Enables `ResourceServerExtension` to register resource-server verify/settle hooks, and enforces extension mutation policy: `enrichPaymentRequiredResponse` may only change `payTo` / `amount` / `asset` when those baseline values are vacant; `scheme` / `network` / `maxTimeoutSeconds` and baseline `extra` entries are immutable. `enrichSettlementResponse` may not rewrite facilitator core fields (`success`, `transaction`, `network`, etc.). Lifecycle hook contexts are typed as read-only for core protocol fields.
- dc04108: Fixed a bug affecting USD prices with 7+ decimal places of precision (e.g. `$0.0000001` or smaller).

## 2.10.0

### Minor Changes

- Bumped to align version with dependent packages

## 2.9.0

### Minor Changes

- 2250cae: Migrated project from coinbase/x402 to x402-foundation/x402 organization
- d352574: Add SettlementOverrides support for partial settlement (upto scheme). Route handlers can call setSettlementOverrides() to settle less than the authorized maximum, enabling usage-based billing.

### Patch Changes

- 8cf3fca: Export all hook types and hook context interfaces from the server entry point
- c0e3969: Fixed HTTPFacilitatorClient not following 308 redirects from facilitator endpoints. Normalized base URL to strip trailing slashes and explicitly set `redirect: "follow"` on all fetch calls for cross-runtime compatibility.

## 2.8.0

### Minor Changes

- 067f297: Added `routePattern` to `HTTPRequestContext` and `pattern` to `CompiledRoute` to thread the matched route pattern through to server extensions, enabling dynamic route support in discovery extensions.
- 4c1e44f: Treat malformed facilitator success payloads as upstream facilitator errors and return 502 responses from framework middleware instead of flattening them into payment failures.
- 5135fab: Accept null in extra and extension fields

## 2.7.0

### Minor Changes

- 8931cb3: Added support for Express-style `:param` dynamic route parameters in route matching. Routes like `/api/users/:id` and `/api/chapters/:seriesId/:chapterId` now match correctly alongside the existing `[param]` (Next.js) and `*` (wildcard) patterns.

## 2.6.0

### Minor Changes

- f41baed: Added `x402Version` field to `VerifyRequest`, `SettleRequest`, `VerifyRequestV1`, and `SettleRequestV1` types to match what all SDK implementations already send in facilitator request bodies.
- aeef1bf: Added dynamic function for servers to generate custom response for settlement failures defaulting to empty
- 2564781: Include PAYMENT-RESPONSE header on settlement failure responses
- b341973: Remove duplicate server-local `ResourceInfo` interface; use the wire-format `ResourceInfo` from `types/payments.ts` directly throughout the server module.
- 29fe09a: Make ResourceInfo.description, ResourceInfo.mimeType, and PaymentPayload.resource optional to match v2 spec

## 2.5.0

### Minor Changes

- Bumped to align version with dependent packages (@x402/evm, @x402/extensions)

### Patch Changes

- 96a9db0: Fix extra field passthrough in buildPaymentRequirementsFromOptions for custom schemes
- d0a2b11: Added transport context to enrichSettleResponse and enrichPaymentRequiredResponse hooks

## 2.4.0

### Minor Changes

- 57a5488: Add Aptos blockchain support to x402 payment protocol

  - Introduces new `@x402/aptos` package with full client, server, and facilitator scheme implementations
  - Supports exact payment mechanism for Aptos using native APT and fungible assets
  - Includes sponsored transaction support where facilitator pays gas fees
  - Provides `registerExactAptosScheme` helpers for easy client and server integration
  - Adds Aptos network constants for mainnet and testnet
  - Updates core types to support Aptos-specific payment flows

- 018181b: Implement EIP-2612 gasless Permit2 approval extension

  - Added extension enrichment hooks to `x402Client`, enabling scheme clients to inject extension data (e.g. EIP-2612 permits) into payment payloads when the server advertises support

### Patch Changes

- 3fb55d7: Upgraded facilitator extension registration from string keys to FacilitatorExtension objects. Added FacilitatorContext threaded through SchemeNetworkFacilitator.verify/settle for mechanism access to extension capabilities

## 2.3.1

### Patch Changes

- 9ec9f15: Loosened zod optional any types to be nullable for Python interopability

## 2.3.0

### Minor Changes

- 51b8445: Added new hooks on clients & servers to improve extension extensibility
- 51b8445: Added new zod exports for type validation

## 2.0.0

- Implements x402 2.0.0 for the TypeScript SDK.

## 1.0.0

- Implements x402 1.0.0 for the TypeScript SDK.
