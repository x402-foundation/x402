---
"@x402/xrpl": patch
---

Fixed the XRPL exact scheme for sellers that omit `extra.areFeesSponsored` or require `payload.invoiceId` or a `SourceTag`. The client and facilitator treat an omitted `areFeesSponsored` as `false`. The client echoes `extra.invoiceId` in the payload and signs `extra.sourceTag` as the transaction `SourceTag`. The facilitator checks `payload.invoiceId` when present and requires the signed `SourceTag` to match when `extra.sourceTag` is set, and the server rejects a malformed `extra.sourceTag`.
