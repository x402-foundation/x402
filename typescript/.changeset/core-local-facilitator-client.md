---
"@x402/core": minor
---

Add `LocalFacilitatorClient` to `@x402/core/server`, a `FacilitatorClient` backed by an in-process `x402Facilitator`, so a resource server can verify and settle payments itself without a hand-written adapter. `x402Facilitator.getSupported()` is now typed as `SupportedResponse`.
