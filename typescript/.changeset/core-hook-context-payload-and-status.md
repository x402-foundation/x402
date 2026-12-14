---
"@x402/core": minor
---

Add optional `paymentPayload` to `PaymentCreationFailureContext` (populated when payload creation fails after `schemeNetworkClient.createPaymentPayload` returns, e.g. during extension enrichment or `afterPaymentCreation` hooks) and optional `status` to `PaymentResponseContext` (populated with the HTTP status code by `x402HTTPClient.processPaymentResult`).
