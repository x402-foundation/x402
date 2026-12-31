---
"@x402/evm": minor
---

Added `maxWithdrawDelaySeconds` to the batch-settlement `BatchSettlementEvmScheme` client options (default 7 days). The client now rejects, before signing a deposit or top-up, a server-announced `withdrawDelay` longer than this, so a server can no longer lock a deposit for the contract maximum of 30 days without the payer opting in. Servers that advertise a longer delay need clients to raise the option.
