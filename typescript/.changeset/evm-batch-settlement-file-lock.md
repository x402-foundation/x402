---
"@x402/evm": patch
---

Fixed a batch-settlement file-lock race that could let two processes hold the same channel lock after recovering a dead owner's marker. Stale recovery now rechecks, unlinks, and recreates the marker under a recovery lock, a missing marker is not treated as stale, and release removes a marker only when it still belongs to the releasing holder.
