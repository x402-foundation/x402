---
"@x402/casper": patch
---

The Casper facilitator's targeted preflight now reads the CEP-3009 `used_nonces` dictionary with its `hex(blake2b(Key || Bytes))` item key. It previously read an `authorization_state` dictionary that CEP-3009 tokens do not have, and treated the resulting "dictionary URef not found" as an unused nonce, so a consumed or canceled authorization passed verify. Only a missing item now counts as unused; a missing dictionary fails the preflight.
