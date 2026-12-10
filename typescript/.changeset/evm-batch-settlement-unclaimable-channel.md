---
"@x402/evm": patch
---

Batch-settlement self-managed claims no longer stall on one unclaimable channel: a batch that fails simulation is split to isolate it, its row is resynced from the `extra.channelState` the facilitator now returns, and later claims are capped at the channel balance. A voucher commit also rejects a charge above the channel balance and ignores a verify snapshot older than a later refund or onchain resync, so a slow request cannot restore a balance that was lowered meanwhile. After a single failed claim is resynced, the part still held in escrow is claimed in the same run, and a row that fails with no onchain state to resync from is skipped for a few minutes. A claim capped at a cached balance also raises the stored balance to the claimed total, and the rest of such a row is tried once uncapped in the same run, so a top-up this process never saw is not left unclaimed.
