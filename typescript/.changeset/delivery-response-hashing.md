---
"@x402/extensions": minor
"@x402/mcp": patch
---

Add opt-in v2 offer-receipt content binding for HTTP responses and MCP results. Version 2 uses EIP-712 domain "2" or JWS and can include a digest of original HTTP request bytes and the settled amount. The MCP wrapper passes the configured resource URL to settlement extensions. Issuance remains v1 by default.
