---
"@x402/core": patch
---

Prefer exact and more specific routes when matching payment-required paths. A request path identical to a registered route pattern now resolves to that route before any wildcard or parameter compilation of another route is considered, and wildcard matches are ordered by positional segment ranking rather than registration order: at each position the more constrained kind wins (static, then mixed, then single-segment param, then multi-segment catch-all), a route that ends outranks any continuation while a route ending in `*` counts as a catch-all past its end, equal kinds tiebreak on the longer literal share, and full ties keep registration order. This prevents a route whose literal path contains a colon-prefixed fragment (compiled as an Express-style `:param`) from shadowing the exact route of a sibling path.
