---
"@x402/svm": minor
---

SVM clients take a compute-unit price. `ClientSvmConfig.computeUnitPriceMicroLamports` sets it on exact payments and upto channel opens, and `BatchSvmClientConfig` uses the same option for `open` and `top_up` (`request_close` carries no price). `registerExactSvmScheme` forwards that price, along with `rpcUrl` and `transactionVersions`, and `buildBatchTopUpPayload` accepts the same price. Unset keeps 1 microlamport per compute unit. `0` pays no priority fee. An exact version-0 payment still includes `SetComputeUnitPrice(0)`; an upto open and a batch open or top_up omit it.
