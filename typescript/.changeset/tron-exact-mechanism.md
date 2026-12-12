---
"@x402/tron": minor
---

Add the TRON exact mechanism with TIP-3009 and Permit2 client, resource-server and facilitator support. Include canonical TIP-712 validation, exact transfer evidence, configurable chain-time/confirmation policies, and original-transaction settlement recovery through an operator-provided durable store.

Reject overlapping payer/submitting accounts before broadcast, and include opt-in live Nile integration tests, e2e catalog wiring, all-network examples and publishing configuration.

Enforce ordinary owner readiness and transaction signer identity, preserve stable wire reasons, reject explicit simulation failure before considering unavailable output, and keep large timing budgets exact.

Refresh workspace follow-redirects resolution to 1.16.3 to address three credential-disclosure advisories in the TronWeb HTTP dependency chain. The ethers-pinned ws advisory remains open.
