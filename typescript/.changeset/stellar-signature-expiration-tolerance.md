---
"@x402/stellar": patch
---

The facilitator's `ExactStellarScheme` accepts an optional `signatureExpirationLedgerTolerance`: how many ledgers an auth entry's signature expiration may exceed the maximum allowed ledger by, to absorb skew between the client's and the facilitator's RPC nodes. The default stays 2, so behavior is unchanged unless it is set. The constructor throws if the value is not a non-negative integer.
