# @x402/extensions Changelog

## 2.35.0

### Minor Changes

- Updated dependencies [f3145f7](https://github.com/x402-foundation/x402/commit/f3145f7)
- Updated dependencies [0bab090](https://github.com/x402-foundation/x402/commit/0bab090)
- Updated dependencies [0f25b57](https://github.com/x402-foundation/x402/commit/0f25b57)
- Updated dependencies [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24)
- Updated dependencies [4732af1](https://github.com/x402-foundation/x402/commit/4732af1)
- Updated dependencies [7741e7f](https://github.com/x402-foundation/x402/commit/7741e7f)
  - @x402/core@2.35.0

### Patch Changes

- [3b64a24](https://github.com/x402-foundation/x402/commit/3b64a24): Fixed TypeScript projects using `moduleResolution` `"node"` so current packages expose declarations at their public entrypoints. HTTP package `types` fields now point to shipped CJS declarations, and `typesVersions` maps every current public subpath to its shipped CJS declaration. Modern `exports` resolution is unchanged; frozen legacy packages are not modified. ([#4192](https://github.com/x402-foundation/x402/pull/4192)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!

## 2.34.0

### Minor Changes

- Updated dependencies [d3b0ef0](https://github.com/x402-foundation/x402/commit/d3b0ef0)
  - @x402/core@2.34.0

## 2.33.0

### Minor Changes

- Updated dependencies [e014e31](https://github.com/x402-foundation/x402/commit/e014e31)
  - @x402/core@2.33.0

### Patch Changes

- [1c86317](https://github.com/x402-foundation/x402/commit/1c86317): `wrapFetchWithSIWx` now picks the SIWX chain that matches the signer type, as `createSIWxClientHook` does. Previously it looked up only the network of `accepts[0]`, so it never signed in on auth-only routes (`accepts: []`) and gave up when the first payment option was on a different chain family than the signer. ([#4482](https://github.com/x402-foundation/x402/pull/4482)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!

## 2.32.0

### Minor Changes

- Updated dependencies [4e12019](https://github.com/x402-foundation/x402/commit/4e12019)
  - @x402/core@2.32.0

### Patch Changes

- [bf3908f](https://github.com/x402-foundation/x402/commit/bf3908f): Apply the facilitator client's `timeoutMs` to `withBazaar` `listResources()` and `search()`. An unresponsive facilitator now rejects with `FacilitatorTimeoutError` instead of leaving discovery calls pending indefinitely. ([#4349](https://github.com/x402-foundation/x402/pull/4349)) - Thanks [@mortezashojaei](https://github.com/mortezashojaei)!

## 2.31.0

### Minor Changes

- Updated dependencies [d3eb19d](https://github.com/x402-foundation/x402/commit/d3eb19d)
- Updated dependencies [cfbfe65](https://github.com/x402-foundation/x402/commit/cfbfe65)
  - @x402/core@2.31.0

## 2.30.0

### Minor Changes

- Updated dependencies [0f41a8d](https://github.com/x402-foundation/x402/commit/0f41a8d)
- Updated dependencies [c349511](https://github.com/x402-foundation/x402/commit/c349511)
- Updated dependencies [7074943](https://github.com/x402-foundation/x402/commit/7074943)
- Updated dependencies [3c0a740](https://github.com/x402-foundation/x402/commit/3c0a740)
  - @x402/core@2.30.0

## 2.29.0

### Minor Changes

- [1566e13](https://github.com/x402-foundation/x402/commit/1566e13): Added facilitator-authored settlement metadata (`m`) to the builder-code ERC-8021 Schema 2 suffix. `DataSuffixContext` accepts `metadata`, `encodeBuilderCodeSuffix` and `parseBuilderCodeSuffixFromCalldata` handle `m`, and encoding now throws instead of truncating when the CBOR exceeds 65,535 bytes. ([#3666](https://github.com/x402-foundation/x402/pull/3666)) - Thanks [@phdargen](https://github.com/phdargen)!
- [8065278](https://github.com/x402-foundation/x402/commit/8065278): Depend on zod ^4.6.6 so GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404) is fixed. There is no patched zod 3.x. `PaymentRequired` `accepts`, the legacy `x402Response` and discovered-resource `accepts` arrays, legacy discovery `items`, legacy supported `kinds`, and SIWX `resources` now reject more than 1024 entries. Inferred payment object types are unchanged. The re-exported `z`, schema classes, and `parsePaymentRequired` / `parsePaymentRequirements` / `parsePaymentPayload` results are zod 4. Code that passed those schemas into a zod 3 API, or read `ZodError.errors`, needs zod 4 (use `.issues`). Legacy `processPriceToAtomicAmount` error text now uses zod 4 issue messages, for example "expected number to be >=0.0001". ([#3983](https://github.com/x402-foundation/x402/pull/3983)) - Thanks [@PhilBot402](https://github.com/PhilBot402) and [@phdargen](https://github.com/phdargen)!
- Updated dependencies [636f585](https://github.com/x402-foundation/x402/commit/636f585)
- Updated dependencies [76f2f28](https://github.com/x402-foundation/x402/commit/76f2f28)
- Updated dependencies [732c181](https://github.com/x402-foundation/x402/commit/732c181)
- Updated dependencies [8c2b431](https://github.com/x402-foundation/x402/commit/8c2b431)
- Updated dependencies [3525075](https://github.com/x402-foundation/x402/commit/3525075)
- Updated dependencies [e95b066](https://github.com/x402-foundation/x402/commit/e95b066)
- Updated dependencies [3bd3c1d](https://github.com/x402-foundation/x402/commit/3bd3c1d)
- Updated dependencies [bc31d3e](https://github.com/x402-foundation/x402/commit/bc31d3e)
- Updated dependencies [db2c98e](https://github.com/x402-foundation/x402/commit/db2c98e)
- Updated dependencies [7abd80f](https://github.com/x402-foundation/x402/commit/7abd80f)
- Updated dependencies [fa5eb06](https://github.com/x402-foundation/x402/commit/fa5eb06)
- Updated dependencies [3ca54cb](https://github.com/x402-foundation/x402/commit/3ca54cb)
- Updated dependencies [b609bf5](https://github.com/x402-foundation/x402/commit/b609bf5)
- Updated dependencies [8065278](https://github.com/x402-foundation/x402/commit/8065278)
  - @x402/core@2.29.0

### Patch Changes

- [c1212ca](https://github.com/x402-foundation/x402/commit/c1212ca): Skip Bazaar startup schema consistency checks in runtimes that disallow dynamic code generation. ([#3648](https://github.com/x402-foundation/x402/pull/3648)) - Thanks [@Niri7981](https://github.com/Niri7981)!
- [87a9877](https://github.com/x402-foundation/x402/commit/87a9877): Fix `extractDiscoveryInfo` building a broken canonical URL (`"null/..."`) for resource URLs on schemes without a WHATWG-defined origin, such as `mcp://tool/{toolName}`. The canonical is now reconstructed from `protocol` + `host` + `pathname` for any opaque-origin scheme, not just `mcp://`, which strips the query string and fragment the same way the special-scheme path already does, instead of falling back to the raw resource URL unstripped. ([#3138](https://github.com/x402-foundation/x402/pull/3138)) - Thanks [@Eras256](https://github.com/Eras256) and [@claude](https://github.com/claude)!
- [b70da0d](https://github.com/x402-foundation/x402/commit/b70da0d): Bazaar no longer advertises a probe method that contradicts the declared input: a verbless route probed with GET for a body declaration now advertises POST (and vice versa) instead of `method: "GET"` with `bodyType` and `body`. ([#3567](https://github.com/x402-foundation/x402/pull/3567)) - Thanks [@dor-sr](https://github.com/dor-sr)!
- [76f2f28](https://github.com/x402-foundation/x402/commit/76f2f28): Bound the response bodies buffered by facilitator and Bazaar discovery clients: 1 MiB for control-plane responses (verify, settle, supported) and 4 MiB for discovery pages. A larger body throws `ResponseBodyTooLargeError` and cancels the stream instead of buffering the rest. Ports the Go behavior from #2973 to TypeScript. ([#3400](https://github.com/x402-foundation/x402/pull/3400)) - Thanks [@Ectsang](https://github.com/Ectsang)!
- [deeb1f4](https://github.com/x402-foundation/x402/commit/deeb1f4): Fixed `canonicalize` (offer-receipt JCS) to match RFC 8785. Strings now use ECMAScript `JSON.stringify` escaping, so `\b \t \n \f \r` are emitted as short escapes instead of `\u00XX` (previously any offer or receipt string containing a tab or newline produced different signed bytes than other RFC 8785 implementations). Lone surrogates and top-level `undefined` are now rejected, sparse array holes serialize as `null` instead of producing invalid JSON, and `toJSON` and boxed primitives are honored the way `JSON.stringify` honors them. ([#3700](https://github.com/x402-foundation/x402/pull/3700)) - Thanks [@MajorTal](https://github.com/MajorTal) and [@claude](https://github.com/claude)!
- [374216b](https://github.com/x402-foundation/x402/commit/374216b): Raise runtime and peer dependency floors so installs no longer resolve known-vulnerable releases of axios, express, hono, fastify, Next.js, the MCP SDK, ajv, and the Hedera SDK. ([#3981](https://github.com/x402-foundation/x402/pull/3981)) - Thanks [@phdargen](https://github.com/phdargen) and [@cursoragent](https://github.com/cursoragent)!

## 2.28.0

### Minor Changes

- Updated dependencies
  - @x402/core@2.28.0

## 2.27.0

### Minor Changes

- Updated dependencies [5d3a2b2](https://github.com/x402-foundation/x402/commit/5d3a2b2)
  - @x402/core@2.27.0

## 2.26.0

### Minor Changes

- Updated dependencies [76fe973](https://github.com/x402-foundation/x402/commit/76fe973)
  - @x402/core@2.26.0
- [8ae5ff6](https://github.com/x402-foundation/x402/commit/8ae5ff6): `isValidRouteTemplate` now decodes a routeTemplate to a fixed point (up to a bounded pass budget) before running its traversal/scheme-injection checks, instead of a single decode pass. A double- or deeper-encoded payload (`%252e%252e`, `%253a%252f%252f`, ...) previously survived one decode still percent-encoded and slipped past the `..`/`://` checks, letting a malicious routeTemplate cause the facilitator to catalog a payment under an arbitrary URL. ([#3213](https://github.com/x402-foundation/x402/pull/3213)) - Thanks [@ygd58](https://github.com/ygd58)!

## 2.25.0

### Minor Changes

- [a140d2b](https://github.com/x402-foundation/x402/commit/a140d2b): Bazaar discovery no longer emits a `routeTemplate` for bare wildcard (`*`) route patterns. Previously the auto-generated `:var1` template failed facilitator's required `matches_resource` check, so Next.js resources using the default `withX402()` wildcard registration were never indexed. ([#3309](https://github.com/x402-foundation/x402/pull/3309)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [1bc2ae8](https://github.com/x402-foundation/x402/commit/1bc2ae8)
- Updated dependencies [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc)
- Updated dependencies [bbcb974](https://github.com/x402-foundation/x402/commit/bbcb974)
  - @x402/core@2.25.0

## 2.24.0

### Minor Changes

- Updated dependencies
  - @x402/core@2.24.0

## 2.23.0

### Minor Changes

- [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3): Require SIWX client origin binding before signing. `x402HTTPClient.handlePaymentRequired` now accepts the response URL and passes it to hooks via `PaymentRequiredContext.requestUrl`. **`createSIWxPayload(serverExtension, signer, requestUrl)`** — new required third argument: the final URL of the 402 response (after redirects). Callers that previously invoked `createSIWxPayload(info, signer)` must pass the response URL; signing is refused when challenge `domain` or `uri` origin does not match that URL's origin. ([#3133](https://github.com/x402-foundation/x402/pull/3133)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [79b6259](https://github.com/x402-foundation/x402/commit/79b6259)
- Updated dependencies [4f58723](https://github.com/x402-foundation/x402/commit/4f58723)
- Updated dependencies [ab1a31a](https://github.com/x402-foundation/x402/commit/ab1a31a)
- Updated dependencies [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3)
- Updated dependencies [656437e](https://github.com/x402-foundation/x402/commit/656437e)
  - @x402/core@2.23.0

## 2.22.0

### Minor Changes

- Updated dependencies [37412e7](https://github.com/x402-foundation/x402/commit/37412e7)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [1601942](https://github.com/x402-foundation/x402/commit/1601942)
  - @x402/core@2.22.0

## 2.21.0

### Minor Changes

- [e805616](https://github.com/x402-foundation/x402/commit/e805616): `builder-code` `s` entries now use dedicated, non-overlapping reservations per party instead of one shared cap: `MAX_CLIENT_SERVICE_CODES` (5) for `BuilderCodeClientExtension`, `MAX_SERVER_SERVICE_CODES` (5) for `declareBuilderCodeExtension`, and a new `MAX_FACILITATOR_SERVICE_CODES` (1) reservation for `BuilderCodeFacilitatorExtension`'s new `serviceCode` config option. `MAX_SERVICE_CODES` is now the sum of the three (11) and is enforced by the facilitator as a defensive backstop, so a compliant client and server can no longer have their entries silently dropped by each other. The resource server's extension echo validation also now rejects a client echo whose `s` exceeds the combined client+server budget outright, instead of accepting it and leaving truncation to the facilitator. ([#3027](https://github.com/x402-foundation/x402/pull/3027)) - Thanks [@ethanoroshiba](https://github.com/ethanoroshiba)!
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [e335d4f](https://github.com/x402-foundation/x402/commit/e335d4f)
- Updated dependencies [183b270](https://github.com/x402-foundation/x402/commit/183b270)
- Updated dependencies [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [5192e50](https://github.com/x402-foundation/x402/commit/5192e50)
  - @x402/core@2.21.0

### Patch Changes

- [e805616](https://github.com/x402-foundation/x402/commit/e805616): `declareBuilderCodeExtension` accepts an optional service code(s) argument so a resource server can attribute its own dependencies (e.g. a server-side SDK) via builder-code `s`. `BuilderCodeClientExtension` and `declareBuilderCodeExtension` now both reject more than `MAX_SERVICE_CODES` codes. ([#3027](https://github.com/x402-foundation/x402/pull/3027)) - Thanks [@ethanoroshiba](https://github.com/ethanoroshiba)!
- [6b04d5e](https://github.com/x402-foundation/x402/commit/6b04d5e): Reject bazaar discovery extension schemas containing external "$ref"/"$id" values (anything other than a same-document "#" fragment) before validation, preventing an attacker-controlled schema from triggering an outbound HTTP request or local file read (SSRF/LFI, CWE-918) ([#3039](https://github.com/x402-foundation/x402/pull/3039)) - Thanks [@CarsonRoscoe](https://github.com/CarsonRoscoe)!

## 2.20.0

### Minor Changes

- Updated dependencies [4453a92](https://github.com/x402-foundation/x402/commit/4453a92)
  - @x402/core@2.20.0

### Patch Changes

- [b7bfa69](https://github.com/x402-foundation/x402/commit/b7bfa69): Cap builder-code service codes (`s`) to 5 entries. ([#2912](https://github.com/x402-foundation/x402/pull/2912)) - Thanks [@phdargen](https://github.com/phdargen)!
- [32464a2](https://github.com/x402-foundation/x402/commit/32464a2): Rejected small-order Ed25519 public keys in SIWx Solana signature verification. ([#2933](https://github.com/x402-foundation/x402/pull/2933)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.19.0

### Minor Changes

- [21b0745](https://github.com/x402-foundation/x402/commit/21b0745): Require a configured `origin` for SIWX server integration. Challenge issuance and proof validation now bind to this operator-defined public origin instead of deriving trust from request headers, route resources, or per-route declaration fields. **Migration:** pass `origin` when creating the resource server extension or request hook: `typescript createSIWxResourceServerExtension({ storage, origin: "https://api.example.com", }); ` Remove `domain` and `resourceUri` from `declareSIWxExtension()` — configure the public origin once at the server level. Behind TLS-terminating reverse proxies, set `origin` to the browser-visible URL (for example `https://api.example.com`), not the upstream listener address. ([#2859](https://github.com/x402-foundation/x402/pull/2859)) - Thanks [@phdargen](https://github.com/phdargen)!
- [c1f2d90](https://github.com/x402-foundation/x402/commit/c1f2d90): Reshaped `SIWxValidationResult` and `SIWxVerifyResult` into discriminated unions aligned with the facilitator verify response: `{ isValid: true } | { isValid: false; invalidReason; invalidMessage }` (verify success includes `payer`), where `invalidReason` is a stable spec-documented `invalid_siwx_*` code, replacing the previous `{ valid, error }` shapes. Also fixed `verifySIWxSignature` rejecting on malformed CAIP-2 chainIds; it now resolves with a failure result as documented. ([#2888](https://github.com/x402-foundation/x402/pull/2888)) - Thanks [@phdargen](https://github.com/phdargen) and [@vraspar](https://github.com/vraspar)!
- Updated dependencies [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee)
  - @x402/core@2.19.0

## 2.18.0

### Minor Changes

- Updated dependencies [a3ad102](https://github.com/x402-foundation/x402/commit/a3ad102)
  - @x402/core@2.18.0

## 2.17.0

### Minor Changes

- Updated dependencies [266b19d](https://github.com/x402-foundation/x402/commit/266b19d)
  - @x402/core@2.17.0

## 2.16.0

### Minor Changes

- [59ac597](https://github.com/x402-foundation/x402/commit/59ac597): Added a dynamicInfoFields capability so an extension can mark certain info fields (nonces, timestamps) as regenerated per PaymentRequired response. Those fields are then excluded from the client-echo validatio (extension_echo_mismatch), while all other fields stay strictly compared. Wired into the offer-receipt (["offers"]) and sign-in-with-x (["nonce", "issuedAt", "expirationTime"]) extensions. ([#2653](https://github.com/x402-foundation/x402/pull/2653)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [59ac597](https://github.com/x402-foundation/x402/commit/59ac597)
  - @x402/core@2.16.0

## 2.15.0

### Minor Changes

- [ae0bf9b](https://github.com/x402-foundation/x402/commit/ae0bf9b): builder-code: accept and encode multiple service codes (`s`). The client extension now accepts a string or an array of codes, and the facilitator/CBOR layers encode and parse every valid entry, so layered clients (e.g. an MCP middleware) can attribute multiple participants onchain. ([#2606](https://github.com/x402-foundation/x402/pull/2606)) - Thanks [@phdargen](https://github.com/phdargen)!
- [6acb8fc](https://github.com/x402-foundation/x402/commit/6acb8fc): Implemented builder-code extension ([#2329](https://github.com/x402-foundation/x402/pull/2329)) - Thanks [@0xClouds](https://github.com/0xClouds) and [@pk-coinbase](https://github.com/pk-coinbase), [@phdargen](https://github.com/phdargen)!
- Updated dependencies [bfa580e](https://github.com/x402-foundation/x402/commit/bfa580e)
- Updated dependencies [3a60816](https://github.com/x402-foundation/x402/commit/3a60816)
- Updated dependencies [7539e93](https://github.com/x402-foundation/x402/commit/7539e93)
  - @x402/core@2.15.0

### Patch Changes

- [7539e93](https://github.com/x402-foundation/x402/commit/7539e93): Fixed client extension echo merging to preserve server-declared extension fields while adding client-provided extension data ([#2561](https://github.com/x402-foundation/x402/pull/2561)) - Thanks [@phdargen](https://github.com/phdargen)!

## 2.14.0

### Minor Changes

- be788e0: Thread Bazaar service metadata from HTTP `RouteConfig` and MCP `PaymentWrapperConfig` into `PaymentRequired.resource`, and extend bazaar facilitator discovery/catalog types so verified payments persist description, MIME type, service metadata, and echoed extension payloads.
- Updated dependencies [be788e0]
- Updated dependencies [0af31dd]
  - @x402/core@2.14.0

## 2.13.0

### Minor Changes

- 49ea054: Use extension hook adapters and auto-register hooks in SIWX extension
- Updated dependencies [ad08a9a]
- Updated dependencies [5fca9f3]
- Updated dependencies [95f2094]
- Updated dependencies [49ea054]
  - @x402/core@2.13.0

## 2.12.0

### Minor Changes

- 608034f: Added Bazaar service metadata fields (`serviceName`, `tags`, `iconUrl`) on `ResourceInfo`, plus `isValidServiceName` / `sanitizeTags` / `isValidIconUrl` / `sanitizeResourceServiceMetadata` helpers in `@x402/extensions/bazaar` that `extractDiscoveryInfo` now applies with soft-drop semantics. Fields are optional and additive — providers that omit them produce byte-identical 402 bodies.
- ee7c156: chore: tighten viem dependency floor to ^2.48.11

  Raises the viem floor in every `@x402/*` package.json that lists viem as a direct dep so future `pnpm install` re-resolutions cannot regress below this version. Fixes the incomplete tightening from #2013.

- Updated dependencies [608034f]
- Updated dependencies [d235050]
- Updated dependencies [45d7d19]
  - @x402/core@2.12.0

## 2.11.0

### Minor Changes

- Updated dependencies [a051f48]
- Updated dependencies [dc04108]
  - @x402/core@2.11.0

## 2.10.0

### Minor Changes

- 9424291: chore: bump viem lockfile to 2.47.12

  Updates the resolved viem version across all direct dependencies, adding chain definitions for Mezo Testnet, MegaETH, Stable, and Stable Testnet that were missing from previously locked versions.

- a4e4911: Migrate SIWE dependency from `siwe` (Spruce) to `@signinwithethereum/siwe` (Ethereum Identity Foundation). The new package is the official successor, supports viem natively as a peer dependency, and maintains the same `SiweMessage` API.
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

## 2.8.0

### Minor Changes

- 4f2f4f3: Added auth-only route support in createSIWxRequestHook via accepts: [] detection
- 067f297: Added dynamic route support to the Bazaar discovery extension — servers can now declare `[param]` route segments that consolidate to a single catalog entry per route template, with automatic `pathParams` enrichment and `:param`-style `routeTemplate` in discovery output.

### Patch Changes

- Updated dependencies [067f297]
- Updated dependencies [4c1e44f]
- Updated dependencies [5135fab]
  - @x402/core@2.8.0

## 2.7.0

### Minor Changes

- 8b731cb: Replaced `sendRawApprovalAndSettle` with a generic `sendTransactions` signer method that accepts an array of pre-signed serialized transactions or unsigned call intents. The signer owns execution strategy (sequential, batched, or atomic bundling). Closed fail-open verification paths, aligned Permit2 amount check to exact match, and added `signerForNetwork` to the extensions package.
- f2bbb5c: Added offer-receipt extension to enable signed offers and receipts in x402 payment flows

### Patch Changes

- 34d2442: Removed dependencie on node’s crypto module
- Updated dependencies [8931cb3]
  - @x402/core@2.7.0

## 2.6.0

### Minor Changes

- Updated dependencies
  - @x402/core@2.6.0

## 2.5.0

### Minor Changes

- 7fe268f: Implemented the erc20 approval gas sponsorship extension

### Patch Changes

- 1ab1c86: Guard against undefined `resource` in SIWX settle hook to prevent runtime crash when `PaymentPayload.resource` is absent
- Updated dependencies [96a9db0]
- Updated dependencies [d0a2b11]
- Updated dependencies
  - @x402/core@2.5.0

## 2.4.0

### Minor Changes

- 018181b: Implement EIP-2612 gasless Permit2 approval extension

  - Added `eip2612GasSponsoring` extension types, resource service declaration, and facilitator validation utilities

- 664285e: Add MCP tool discovery support to the bazaar extension system

### Patch Changes

- 3fb55d7: Upgraded facilitator extension registration from string keys to FacilitatorExtension objects. Added FacilitatorContext threaded through SchemeNetworkFacilitator.verify/settle for mechanism access to extension capabilities
- Updated dependencies [57a5488]
- Updated dependencies [018181b]
- Updated dependencies [3fb55d7]
  - @x402/core@2.4.0

## 2.3.1

### Patch Changes

- f93fc09: Added solanakit support for siwx
- Updated dependencies [9ec9f15]
  - @x402/core@2.3.1

## 2.3.0

### Minor Changes

- fe42994: Added Sign-In-With-X (SIWX) extension for wallet-based authentication. Clients can prove previous payment by signing a message, avoiding re-payment. Supports EVM and Solana signature schemes with multi-chain support, lifecycle hooks for servers and clients, and optional nonce tracking for replay protection.
- 51b8445: Added payment-identifier extension for tracking and validating payment identifiers

### Patch Changes

- Updated dependencies [51b8445]
- Updated dependencies [51b8445]
  - @x402/core@2.3.0

## 2.0.0

- Implements x402 2.0.0 for the TypeScript SDK.

## 1.0.0

- Implements x402 1.0.0 for the TypeScript SDK.
