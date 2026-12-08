---
"@x402/svm": patch
---

Verify the channel's `channelStorage` caller-identity binding before reconciling a cached pending deposit or claim in `UptoSvmScheme`, and include `channelId` in the pending deposit store key. Unauthorized callers (including mismatched delegated identities, non-delegated downgrade requests, and forged `voucherSignature` claims on delegated channels) now fail closed with `invalid_upto_svm_delegated_settle_unauthenticated` without evicting the owner's pending entry.
