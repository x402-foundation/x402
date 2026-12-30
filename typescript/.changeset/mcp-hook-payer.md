---
"@x402/mcp": minor
---

Added `payer` to the context of the server hooks (`onBeforeExecution`, `onAfterExecution`, `onAfterSettlement`) and of the paid tool handler. It is the payer reported by the facilitator: from the verify response or, for flows that settle before the handler, from that settlement.
