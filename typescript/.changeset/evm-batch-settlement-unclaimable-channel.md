---
"@x402/evm": patch
---

Batch-settlement self-managed claims no longer stall on one unclaimable channel: a batch that fails simulation is split to isolate it, its row is resynced from the `extra.channelState` the facilitator now returns, and later claims are capped at the channel balance. A voucher commit also rejects a charge above the channel balance and ignores a verify snapshot older than a later refund or onchain resync, so a slow request cannot restore a balance that was lowered meanwhile.
