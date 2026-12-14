---
"@x402/base": minor
---

Align the `@x402/base` clearing client and server API with other x402 schemes. **Breaking:** `ClearingEvmScheme` client now takes `(signer, options?)` instead of `({ signer, maxPerPayment, ... })`; per-payment caps are enforced through `@x402/core` `spendControls` (`context.maxAmountPerPayment`), and omitting `deployment`/`deployments` loads `CLEARING_CANONICAL_DEPLOYMENTS` (Base Sepolia). `ClearingEvmServerScheme` now accepts no arguments or `{ deployment }` / `{ deployments }` in addition to a single deployment object. Added `getAccount`, `deposit`, and `withdraw` ledger helpers (and standalone `getClearingAccount`, `depositClearing`, `withdrawClearing`, `buildWithdrawalTypedData`, `parseClearingLedgerAmount`) plus `CLEARING_CANONICAL_DEPLOYMENTS` and `ClearingWithdrawalStatus` exports. Unchanged on the wire.
