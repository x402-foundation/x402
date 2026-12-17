---
"@x402/core": minor
---

Add optional `paymentPayload` to `PaymentCreationFailureContext` (populated when payload creation fails after `schemeNetworkClient.createPaymentPayload` returns, e.g. during extension enrichment or `afterPaymentCreation` hooks) and optional `delivered` to `PaymentResponseContext` (populated as `status >= 200 && status < 300` by `x402HTTPClient.processPaymentResult`).
