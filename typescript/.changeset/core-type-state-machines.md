---
"@x402/core": minor
"@x402/extensions": minor
"@x402/mcp": minor
"@x402/axios": minor
"@x402/express": minor
"@x402/fastify": minor
"@x402/fetch": minor
"@x402/hono": minor
"@x402/next": minor
"@x402/aptos": minor
"@x402/avm": minor
"@x402/canton": minor
"@x402/cardano": minor
"@x402/casper": minor
"@x402/concordium": minor
"@x402/evm": minor
"@x402/hedera": minor
"@x402/keeta": minor
"@x402/near": minor
"@x402/stellar": minor
"@x402/svm": minor
"@x402/tvm": minor
"@x402/xrpl": minor
---

`@x402/core` now encodes its implicit state machines in the type system, and the downstream packages are updated to match.

Breaking type changes:

- `PaymentRequirements`, `PaymentRequired` and `PaymentPayload` are now the `V1 | V2` unions, discriminated on `x402Version`. The V2 shapes are exported as `PaymentRequirementsV2`, `PaymentRequiredV2` and `PaymentPayloadV2`. Code that reads V2-only fields such as `amount` must switch to the `V2` names or narrow on `x402Version`.
- `VerifyResponse` is `VerifySuccessResponse | VerifyFailureResponse` (discriminated on `isValid`), and `SettleResponse` is `SettleSuccessResponse | SettleFailureResponse` (discriminated on `success`). Error fields exist only on the failure branches.
- `PaymentResponseContext` is discriminated on `outcome`, and `HTTPResourceResponse` on `paymentStatus`.
- `x402ResourceServer` and `x402HTTPResourceServer` carry an initialization typestate. `initialize()` returns `InitializedResourceServer` / `InitializedHTTPResourceServer`, and `buildPaymentRequirements`, `verifyPayment`, `settlePayment`, `processHTTPRequest` and `processSettlement` require an initialized server. `prepareHttpServer(..., false)` requires an already-initialized server.
- V1 schemes implement the new `SchemeNetworkClientV1` and `SchemeNetworkFacilitatorV1`, so V1 and V2 payloads and requirements can no longer be mixed in `x402Client` and `x402Facilitator`.
- `x402Facilitator.register` and `registerV1` take a `NetworkInput`: one network, or a non-empty tuple of networks.
- `HTTPProcessResult` gains a `payment-handled` variant for skipped-handler 200 responses, and hook return directives are mutually exclusive.

Behavior fix: a failed re-`initialize()` no longer leaves the resource server with partially swapped facilitator state.
