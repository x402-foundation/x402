---
"@x402/core": patch
---

Prefer exact routes when matching payment-required paths. A request path identical to a registered route without wildcards or parameters now resolves to that route first. This prevents a route whose literal path contains a colon-prefixed fragment (compiled as an Express-style `:param`) from shadowing the exact route of a sibling path. Matching of overlapping wildcard and parameter routes is unchanged and continues to follow registration order.
