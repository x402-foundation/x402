---
"@x402/svm": patch
---

Batch-settlement client: channel discovery only adopts an open channel whose distribution pays the route's `payTo`, so a payer with channels to several payees under one facilitator no longer reuses another payee's channel.
