---
"@x402/extensions": patch
---

Fix offer/receipt JWS verification outside Node. In browsers, Cloudflare Workers, Deno and Bun, `verifyOfferSignatureJWS` and `verifyReceiptSignatureJWS` rejected valid artifacts for any `did:key`, and for a `did:jwk`, `did:web` or caller-supplied JWK without an `alg` member, with `"alg" argument is required when "jwk.alg" is not present`. Keys are now imported with the algorithm from the JWS header. `extractPublicKeyFromKid` takes that algorithm as an optional second argument; without it, an EC or OKP key takes the algorithm of its curve, and an RSA JWK with no `alg` still needs the argument in those runtimes. ES256K (secp256k1) keys still verify only in Node, because jose's WebCrypto build does not implement ES256K.
