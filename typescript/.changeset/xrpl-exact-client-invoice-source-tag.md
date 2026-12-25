---
"@x402/xrpl": patch
---

Fixed the XRPL exact client for sellers that omit `extra.areFeesSponsored` or require `payload.invoiceId` or a `SourceTag`. An omitted `areFeesSponsored` is treated as `false`, `extra.invoiceId` is echoed in the payload, and `extra.sourceTag` is set on the signed transaction.
