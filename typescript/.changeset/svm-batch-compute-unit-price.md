---
"@x402/svm": minor
---

**Breaking:** SVM batch-settlement facilitator `BatchSvmFacilitatorConfig.computeUnitPriceMicroLamports` sets the compute-unit price of the claim, settle, seal, refund, and rent-cleanup transactions the facilitator builds itself, as the upto facilitator does: the total priority fee on version 1 and `SetComputeUnitPrice` on version 0. `createRentCleanupManager` inherits it, and `BatchSvmRentCleanupManagerConfig` accepts it. `0` omits the price; unset keeps `DEFAULT_COMPUTE_UNIT_PRICE_MICROLAMPORTS`. `BatchSvmScheme` and `UptoSvmScheme` now throw at construction when the compute-unit price (checked as the default when unset) exceeds `maxPriorityFeeMicroLamports` (or the 5,000,000 spec ceiling when it is unset), so an existing config with `maxPriorityFeeMicroLamports: 0` and no price now throws unless `computeUnitPriceMicroLamports` is also `0`. Unchanged on the wire.
