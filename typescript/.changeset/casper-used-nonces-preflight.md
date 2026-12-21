---
'@x402/casper': patch
---

The Casper facilitator's targeted preflight now reads the CEP-3009 `used_nonces` dictionary with its `hex(blake2b(Key || Bytes))` item key. It previously read an `authorization_state` dictionary that CEP-3009 tokens do not have, and treated the resulting "dictionary URef not found" as an unused nonce, so a consumed or canceled authorization passed verify. Only a missing item (RPC code -32003) now counts as unused. A token contract without the `balances` or `used_nonces` named key is rejected as an unsupported asset, as in the Go facilitator, and any other dictionary read failure fails the preflight instead of reading as a zero balance or an unused nonce.
