---
"@x402/core": patch
"@x402/evm": patch
---

Reject batch-settlement `voucher` and `deposit` payloads while the channel has a pending timed withdrawal, with the new `invalid_batch_settlement_evm_withdrawal_pending` reason, and mirror `withdrawRequestedAt` so outstanding vouchers are claimed first. `refund` payloads stay allowed. A failed deposit settle carries the channel snapshot in `extra.channelState`, and a self-managed server now also releases its admission lock on any structured `/verify` rejection.
