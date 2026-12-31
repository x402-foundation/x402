---
"@x402/canton": patch
---

Fixed payments in registry tokens such as USDCx and USDXLR being refused by the client and the facilitator. The registry started to log `EventLog_HoldingsChange` on its `Holding` contract in every transfer, or on its `TransferRule` when the holding has a label, and the check of the prepared transaction did not expect that event there.
