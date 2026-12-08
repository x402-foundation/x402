---
"@x402/svm": patch
---

The SVM batch-settlement facilitator now finishes a confirmed `seal` or cooperative `refund` whose result was not stored. Such a close has already been marked completed, which drops its pending record, so a retry found nothing to resume, read a closed channel, and failed. `onDistributionConfirmed` never ran. A retry now finds the completed close and attributes it from the confirmed transaction, as a recorded close already is. This also keeps a close recoverable after a retry naming a receiver its transaction did not pay. A failure to store the result is now `settlement_pending` carrying the signature, instead of `transaction_failed` with an empty `transaction`.
