---
"@x402/extensions": minor
---

Support the optional `jwk` header in offer-receipt JWS (spec §3.3, §4.5 step 4). A `JWSSigner` can set `jwk` to include its public key in the header; output is unchanged when it is not set. `verifyOfferSignatureJWS` and `verifyReceiptSignatureJWS` now reject a header `jwk` that does not match the provided or `kid`-resolved key by RFC 7638 thumbprint. The new `verifyOfferSignatureJWSWithHeaderJwk` and `verifyReceiptSignatureJWSWithHeaderJwk` verify with the header `jwk` without resolving `kid` and return the key's thumbprint, which is what signer authorization must be checked against. A header `jwk` that contains private (`d`) or symmetric (`k`) key material is rejected everywhere.
