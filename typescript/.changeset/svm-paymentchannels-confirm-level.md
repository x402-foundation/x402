---
"@x402/svm": patch
---

`payment-channels` `confirmSignature` now reports an on-chain failure only once the transaction is confirmed or finalized, as `TransactionOnchainFailureError`. `getSignatureStatuses` already sets the error at processed, where the block can still be dropped, so a transaction that landed later was reported as failed.
