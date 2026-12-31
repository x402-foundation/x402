---
"@x402/core": minor
"@x402/evm": minor
"@x402/svm": minor
"@x402/express": minor
"@x402/fetch": minor
---

Add metered x402 HTTP streaming support across `@x402/core`, `@x402/evm`, `@x402/svm`, `@x402/express`, and `@x402/fetch`. Adds `SchemeNetworkServer.supportsSettlementOverrides` (enabled on `BatchSettlementEvmScheme`, server-signed `BatchSvmScheme`, `UptoEvmScheme`, and `UptoSvmScheme`), transport-agnostic `PaymentStreamController` and `StreamRegistry` (`InMemoryStreamRegistry` + `StreamPubSubAdapter`), shared HTTP/SSE framing and client runner (`createSSEStreamHeaders`, `formatSSEEvent`, `parseSSEStream`, `isStreamingPaymentRequired`, `x402HTTPClient.consumePaymentStream`), `RouteConfig.stream` with automatic `extra.stream` open-offer injection and pre-verify/pre-settle `PAYMENT-STREAM: v1` opt-in enforcement (`streaming_not_supported`), `x402HTTPResourceServer.tryHandleStreamRefill`, `x402Client.resolveMoneyAmount`, Express `getPaymentStream(res)` and non-buffering SSE middleware support, and `wrapFetchWithPaymentStream`. Fully additive and backwards-compatible on the wire: non-streaming routes and single-payment `text/event-stream` routes without `RouteConfig.stream` are unchanged.
