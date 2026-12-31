---
"@x402/extensions": patch
---

Bazaar extraction (`extractDiscoveryInfo`, `extractDiscoveryInfoFromExtension`, `validateAndExtract`) now applies the protocol rules of `validateDiscoveryExtensionSpec` before checking `info` against the extension's own `schema`, so a declaration that matches neither HTTP input structure, such as `method: "POST"` without `bodyType` or `method: "GET"` with `bodyType`, is no longer catalogued when its schema admits it. `validateDiscoveryExtensionSpec` now also rejects a body method (POST, PUT, PATCH) without `bodyType`; a declaration with no `method` yet still passes.
