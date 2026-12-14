---
"@x402/core": patch
"@x402/svm": patch
---

Resolve SVM exact split receiver amounts on the server: each `extra.splits[].amount` now accepts the same inputs as the top-level price (`"$0.05"`, a number, or an `AssetAmount`, run through the registered money parsers) or a percent of the total (`"10%"`, parsed and floored like the settlement override percent). Base-unit strings still pass through unchanged, `payTo` keeps the remainder, and the requirements on the wire are unchanged. `@x402/core` exports `resolvePercentAmount` from `@x402/core/server`.
