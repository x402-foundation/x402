---
"@x402/extensions": patch
---

Cached compiled JSON Schema validators. `validateDiscoveryExtension` (also run by `extractDiscoveryInfo` and `validateAndExtract`), `validatePaymentIdentifier` and `validateErc20ApprovalGasSponsoringInfo` built a new Ajv instance and compiled the schema on every call, costing milliseconds of blocking CPU per call. A schema with the same JSON text now reuses its compiled validator, from a least-recently-used cache bounded to 256 entries and to a total size that counts each schema's JSON text, its number of JSON values, its regular expressions and the code Ajv generated for it. Validation results and error messages are unchanged.
