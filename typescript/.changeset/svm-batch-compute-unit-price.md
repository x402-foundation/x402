---
"@x402/svm": minor
---

SVM batch-settlement facilitator `BatchSvmFacilitatorConfig.computeUnitPriceMicroLamports` sets the compute-unit price of the claim, settle, seal, refund, and rent-cleanup transactions the facilitator builds itself, as the upto facilitator does: the total priority fee on version 1 and `SetComputeUnitPrice` on version 0. `createRentCleanupManager` inherits it, and `BatchSvmRentCleanupManagerConfig` accepts it. `0` omits the price. Unset keeps `DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS` and does not throw when that default is above `maxPriorityFeeMicroLamports`. An explicit price must be a safe integer in `[0, ceiling]`. The ceiling is `maxPriorityFeeMicroLamports` when that is set and below 5,000,000, and 5,000,000 otherwise. A set `maxPriorityFeeMicroLamports` must be a safe integer >= 0. Unchanged on the wire.
