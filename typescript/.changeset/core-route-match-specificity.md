---
"@x402/core": patch
---

Prefer exact and more specific routes when matching payment-required paths. A request path identical to a registered route pattern now resolves to that route before any wildcard or parameter compilation of another route is considered, and wildcard matches are ordered by specificity (fewer wildcards, then longer literal prefix) rather than registration order. This prevents a route whose literal path contains a colon-prefixed fragment (compiled as an Express-style `:param`) from shadowing the exact route of a sibling path.
