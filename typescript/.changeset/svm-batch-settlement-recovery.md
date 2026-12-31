---
"@x402/svm": patch
---

Reject concurrent duplicate batch settlements, reconcile pending transactions once and retain undelivered payouts until the recording hook succeeds.

**Breaking** The facilitator no longer replays completed settlements. Multi-worker deployments must share a `duplicateSettlementStore` in addition to `pendingSettlementStore`. Drain existing payout callbacks before upgrading and configure a durable `payoutStore` when using `onDistributionConfirmed`.
