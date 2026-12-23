---
"@x402/work": minor
"@x402/core": patch
"@x402/mcp": patch
---

Add `@x402/work` for proof-of-work payments with provider-issued mining jobs, amount-derived targets, and atomic fingerprint consumption. Core clients can opt into checking individual offers before selection. Server enrichment runs once per scheme and network, receives the network and HTTP or MCP retry payload, and may omit its own unavailable offers.
