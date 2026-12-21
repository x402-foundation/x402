# Changelog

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

- [e0db63e](https://github.com/x402-foundation/x402/commit/e0db63e): Add the `transferExecutor` asset transfer method: payers whose funds a contract controls pay `exact` quotes through an admitted `ITransferExecutor`. Clients sign with the `createTransferExecutorAuthorization` hook; facilitators enable the `transferExecutor` option, with SDK defaults (`createHederaResolveEvmAddress`, …). New exports: `Err*` codes from `@x402/hedera/exact/facilitator`, root guards `isTransferExecutorPayload` and `isCryptoTransferPayload`, and `HEDERA_*` constants. **Behavior changes:** an `extra.assetTransferMethod` this package does not define is now rejected instead of paid with `cryptoTransfer`, as the scheme spec requires. `transferExecutor` quotes may use `upfront`, and fail to build when they list an executor the facilitator does not advertise or carry `extra.splits` other than `[]` or `null`. Registering under `"hedera:*"` with executors admitted makes `/supported` throw. Against `cryptoTransfer` requirements, a payment whose `accepted` names another defined method is now rejected with `accepted_payment_requirements_mismatch`; 2.28.0 ignored the method. The server scheme's `defaultAssetTransferMethod` is now `"cryptoTransfer"` instead of `"default"`: routes that omit the method get the same flows and the same wire output. ([#4030](https://github.com/x402-foundation/x402/pull/4030)) - Thanks [@kacpers-blocky](https://github.com/kacpers-blocky) and [@skurzyp-blockydevs](https://github.com/skurzyp-blockydevs)!
- Updated dependencies [e014e31](https://github.com/x402-foundation/x402/commit/e014e31)
  - @x402/core@2.33.0

## 2.32.0

### Minor Changes

- Updated dependencies [4e12019](https://github.com/x402-foundation/x402/commit/4e12019)
  - @x402/core@2.32.0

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

## 2.25.0

### Minor Changes

- Updated dependencies [1bc2ae8](https://github.com/x402-foundation/x402/commit/1bc2ae8)
- Updated dependencies [299b9bc](https://github.com/x402-foundation/x402/commit/299b9bc)
- Updated dependencies [bbcb974](https://github.com/x402-foundation/x402/commit/bbcb974)
  - @x402/core@2.25.0

## 2.24.0

### Minor Changes

- [bb46ffc](https://github.com/x402-foundation/x402/commit/bb46ffc): Declare `upfront` payment flow support on Hedera `exact` server schemes. `authorization` remains the default; servers opt in per route via `accepts.extra.paymentFlow`. ([#3240](https://github.com/x402-foundation/x402/pull/3240)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies
  - @x402/core@2.24.0

## 2.23.0

### Minor Changes

- [4f58723](https://github.com/x402-foundation/x402/commit/4f58723): Normalize default assets into `DEFAULT_ASSETS` + `getDefaultAsset` / `findDefaultAsset`, and add client `spendControls`: by default only recognized pegged assets are allowed with a `$1` USD cap; opt into other tokens via `allowedAssets` (list with optional integer atomic `maxAmountPerPayment`, or `true` to allow any); pass `spendControls: false` to disable all spend controls. A non-integer per-asset cap is a config error; a non-integer 402 amount on that path is dropped. `$` settlement overrides throw when `getAssetDecimals` is unknown instead of guessing 6 decimals. ([#3124](https://github.com/x402-foundation/x402/pull/3124)) - Thanks [@phdargen](https://github.com/phdargen)!
- [656437e](https://github.com/x402-foundation/x402/commit/656437e): Keep public `Money` as `string | number`, but parse and convert internally as decimal strings only. `parseMoney` / `parseMoneyString` return the extracted decimal substring; `MoneyParser` amount is `string | number` (`parsePrice` always passes a string). `convertToTokenAmount` pads/truncates toward zero including to `"0"` instead of throwing on dust. ([#3154](https://github.com/x402-foundation/x402/pull/3154)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [79b6259](https://github.com/x402-foundation/x402/commit/79b6259)
- Updated dependencies [4f58723](https://github.com/x402-foundation/x402/commit/4f58723)
- Updated dependencies [ab1a31a](https://github.com/x402-foundation/x402/commit/ab1a31a)
- Updated dependencies [c2612d3](https://github.com/x402-foundation/x402/commit/c2612d3)
- Updated dependencies [656437e](https://github.com/x402-foundation/x402/commit/656437e)
  - @x402/core@2.23.0

## 2.22.0

### Minor Changes

- [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e): Require ATM-keyed `paymentFlows` (and `defaultAssetTransferMethod`) on every `SchemeNetworkServer`. Core resolves ATM/flow from the table, rejects unsupported combinations, and always signals non-`authorization` `paymentFlow` on the 402 wire. All schemes currently declare `authorization` only. ([#3053](https://github.com/x402-foundation/x402/pull/3053)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [37412e7](https://github.com/x402-foundation/x402/commit/37412e7)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [db5da2e](https://github.com/x402-foundation/x402/commit/db5da2e)
- Updated dependencies [1601942](https://github.com/x402-foundation/x402/commit/1601942)
  - @x402/core@2.22.0

## 2.21.0

### Minor Changes

- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [e335d4f](https://github.com/x402-foundation/x402/commit/e335d4f)
- Updated dependencies [183b270](https://github.com/x402-foundation/x402/commit/183b270)
- Updated dependencies [ee1b148](https://github.com/x402-foundation/x402/commit/ee1b148)
- Updated dependencies [e805616](https://github.com/x402-foundation/x402/commit/e805616)
- Updated dependencies [5192e50](https://github.com/x402-foundation/x402/commit/5192e50)
  - @x402/core@2.21.0

## 2.20.0

### Minor Changes

- Updated dependencies [4453a92](https://github.com/x402-foundation/x402/commit/4453a92)
  - @x402/core@2.20.0

## 2.19.0

### Minor Changes

- Updated dependencies [c72cfee](https://github.com/x402-foundation/x402/commit/c72cfee)
  - @x402/core@2.19.0

## 2.18.0

### Minor Changes

- [d00e388](https://github.com/x402-foundation/x402/commit/d00e388): **[Breaking for facilitator implementers]** Hardened the exact Hedera facilitator `verify()` path so it closes the unsigned/wrong-key and unassociated-recipient gaps between verify and settle. (This is not full verify⇒settle parity: paused/frozen/KYC, custom fees, and expiry remain out of scope.) `verify()` now (1) confirms every debited sender actually signed the frozen transaction body — including KeyList/threshold accounts — by reading the payer's onchain account key from the free Hedera Mirror Node REST API, and (2) pre-checks balance and token association for each sender against the Mirror Node (the reliable data source, since consensus-node token data is no longer dependable). Both run unconditionally and fail closed. The whole verify path is now Mirror-Node-only and requires no operator-funded queries. Migration for `FacilitatorHederaSigner` implementers: - `verifyPayerSignature` and `preflightTransfer` are now both required (previously optional/absent). Custom signers will fail to compile until both are wired, and an unwired `verifyPayerSignature` fails closed at runtime by rejecting all payments. - `createHederaVerifyPayerSignature` no longer takes a client factory. Its signature is now `createHederaVerifyPayerSignature(config?: { mirrorNodeUrl?: string })`; it reads the payer key from the Mirror Node instead of a paid `AccountInfoQuery`, so the verify-only operator setup is no longer needed. - `createHederaPreflightTransfer(buildClient)` → `createHederaPreflightTransfer(config?: { mirrorNodeUrl?: string })`. This is a silent change: callers still passing a client factory put a function where a config object is expected, so `mirrorNodeUrl` is `undefined` and it silently falls back to the public Mirror Node. Bumped `@hiero-ledger/sdk` to `2.85.0` and added `@hiero-ledger/proto` `2.31.0` (kept in lockstep, since the SDK pins that proto version). No breaking changes for this package's API surface; the SDK bump is a minor (non-major) version, so the re-exported SDK primitives are unaffected. ([#2707](https://github.com/x402-foundation/x402/pull/2707)) - Thanks [@phdargen](https://github.com/phdargen)!
- Updated dependencies [a3ad102](https://github.com/x402-foundation/x402/commit/a3ad102)
  - @x402/core@2.18.0

## 2.17.0

### Minor Changes

- Updated dependencies [266b19d](https://github.com/x402-foundation/x402/commit/266b19d)
  - @x402/core@2.17.0

## 2.16.0

### Minor Changes

- Updated dependencies [59ac597](https://github.com/x402-foundation/x402/commit/59ac597)
  - @x402/core@2.16.0

## 2.15.0

### Minor Changes

- Updated dependencies [bfa580e](https://github.com/x402-foundation/x402/commit/bfa580e)
- Updated dependencies [3a60816](https://github.com/x402-foundation/x402/commit/3a60816)
- Updated dependencies [7539e93](https://github.com/x402-foundation/x402/commit/7539e93)
  - @x402/core@2.15.0

## 2.14.0

### Minor Changes

- Align version with the monorepo fixed release group.

## 2.13.2

### Minor Changes

- Updated dependencies [be788e0]
- Updated dependencies [0af31dd]
  - @x402/core@2.14.0

## 2.13.1

### Patch Changes

- Fix `@x402/core` workspace resolution.

## 2.13.0

### Minor Changes

- Updated dependencies [ad08a9a]
- Updated dependencies [5fca9f3]
- Updated dependencies [95f2094]
- Updated dependencies [49ea054]
  - @x402/core@2.13.0

## 2.12.0

### Minor Changes

- Updated dependencies [608034f]
- Updated dependencies [d235050]
- Updated dependencies [45d7d19]
  - @x402/core@2.12.0

## 2.11.0

- Add initial `@x402/hedera` package with x402 v2 exact scheme support.
