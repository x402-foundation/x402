---
"@x402/near": patch
---

The NEAR facilitator now rejects `ft_transfer` args that the token contract cannot deserialize: a leading byte order mark, invalid UTF-8, a lone surrogate in a member name, in `receiver_id` or in `memo`, an `ft_transfer` parameter given more than once, and a `memo` that is neither a string nor `null`. Decoding with a default `TextDecoder` and then calling `JSON.parse` accepts all of these, so verify passed such a payment while the transfer could only fail on chain at the relayer's expense.
