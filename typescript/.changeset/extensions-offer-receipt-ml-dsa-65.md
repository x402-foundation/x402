---
"@x402/extensions": minor
---

Add ML-DSA-65 (post-quantum) JWS signing and verification for offers and receipts (spec §3.3.1): AKP JWK handling, an ML-DSA-65 signer that plugs into `createJWS`, did:web key resolution, and verification that requires the header `kid` to resolve to the signer's key. The new `verifyOfferMlDsa65WithHeaderJwk` / `verifyReceiptMlDsa65WithHeaderJwk` variants verify with the header `jwk` without resolving `kid` and return the key's RFC 7638 thumbprint (computed for AKP keys per RFC 9964 §6). Verification also rejects non-canonical base64url signature segments, and `createJWS` now rejects AKP JWKs carrying `priv` material like other private key material. AKP JWK `pub` values must likewise be canonical base64url: padded or standard-alphabet spellings are rejected, and the RFC 9964 thumbprint is computed over the canonical re-encoding of the key bytes, so one key always has exactly one thumbprint.
