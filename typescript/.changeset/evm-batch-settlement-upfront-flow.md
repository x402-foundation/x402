---
"@x402/core": minor
"@x402/evm": minor
"@x402/mcp": patch
---

Add fixed-price `upfront` payment flow support (`extra.paymentFlow: "upfront"`) to EVM `batch-settlement` in both self-managed and facilitator-managed modes, with tail-only, at-most-once offchain voucher-charge rollback via `settleOnCancel` on route-handler failure (`invalid_batch_settlement_evm_charge_not_revertible` when state already advanced). Extends `BeforeVerifyHook` in `@x402/core` with `{ requireVerify: true }` so `upfront` routes can still run `/verify` for cooperative refunds and cold/stale or EIP-1271 self-managed vouchers, fixes HTTP and MCP `skipHandler` settlement under `upfront`, and adds client corrective recovery from failed `SettleResponse` payloads via `processCorrectiveSettleFailure`. Default remains `paymentFlow: "authorization"`; omitting `extra.paymentFlow` is unchanged on the wire.
