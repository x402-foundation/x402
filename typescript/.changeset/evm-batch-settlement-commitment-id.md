---
"@x402/evm": patch
---

EVM `batch-settlement` voucher and deposit payment responses now include `extra.commitmentId` (`<channelId>:<maxClaimableAmount>` of the accepted voucher), the commitment identifier the scheme requires on success. Refund responses omit it.
