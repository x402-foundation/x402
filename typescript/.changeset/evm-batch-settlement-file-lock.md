---
"@x402/evm": patch
---

Fixed a batch-settlement file-lock race that could let two processes hold the same channel lock after recovering a dead owner's marker. Stale recovery now runs under a recovery lock, and release removes a marker only when it still belongs to the releasing holder.
