---
"@x402/extensions": patch
---

Bazaar extraction (`extractDiscoveryInfo`, `extractDiscoveryInfoFromExtension`, `validateAndExtract`) now applies the protocol rules of `validateDiscoveryExtensionSpec` before checking `info` against the extension's own `schema`, so a declaration that matches neither HTTP input structure, such as `method: "POST"` without `bodyType` or `method: "GET"` with `bodyType`, is no longer catalogued when its schema admits it. `validateDiscoveryExtensionSpec` now also rejects a body method (POST, PUT, PATCH) without `bodyType`; a declaration with no `method` yet still passes.

This also stops cataloguing resources from servers on `@x402/extensions` before 2.29.0 whose route declares no `bodyType` but is served for POST, PUT or PATCH. Those releases advertise such a route as, for example, `{"type":"http","queryParams":{},"method":"POST"}` and narrow its schema to that method, so it passed the schema check alone. It is catalogued again once the server upgrades to 2.29.0 or later, or declares `bodyType`.
