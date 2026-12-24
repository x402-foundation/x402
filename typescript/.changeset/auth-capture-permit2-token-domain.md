---
"@x402/evm": patch
---

The `auth-capture` client, facilitator and server no longer require `extra.name` and `extra.version` when `assetTransferMethod` is `"permit2"`, matching the Go SDK. Previously `"$..."` prices on networks whose default asset is Permit2 without EIP-2612 could not be paid. `name` and `version` are now optional on the `AuthCaptureExtra` and `AuthorizedPayment` types.
