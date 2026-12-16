---
"@x402/mcp": patch
---

Pass `delivered: !result.isError` to `x402Client.handlePaymentResponse` in `x402MCPClient.callToolWithPayment` (including corrective retries) so scheme response hooks can distinguish tool delivery from upfront settlement confirmation.
