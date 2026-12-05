# Extension: `bond`

## Summary
A server MAY declare that a seller-owned token account (a bond) holds at least `maxCover` of an asset that can be paid
out to buyers under the rules of an on-chain program. Clients MUST NOT trust the declaration: they read the account
on chain and use the result only to decide whether to ask for an extra confirmation before paying. A verified bond MUST
NOT remove any check, limit or confirmation the client applies to every payment. The extension carries no payment and
changes nothing in verify or settle.

## `PaymentRequired`
```json
{
  "extensions": {
    "bond": {
      "info": {
        "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        "bondProgram": "<program id>",
        "seller": "<bond account owner>",
        "bondAccount": "<token account>",
        "asset": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "maxCover": "5000000"
      },
      "schema": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
        "properties": { "network": {"type":"string"}, "bondProgram": {"type":"string"}, "seller": {"type":"string"},
          "bondAccount": {"type":"string"}, "asset": {"type":"string"}, "maxCover": {"type":"string","pattern":"^[1-9][0-9]{0,19}$"} },
        "required": ["network","bondProgram","seller","bondAccount","asset","maxCover"] }
    }
  }
}
```
The client does not echo `bond` in `PaymentPayload`.

## Client verification
1. `network` MUST be a CAIP-2 id the client can read; otherwise `bond_network_unsupported`.
2. `bondProgram` MUST be in the client's own list of bond programs; otherwise `bond_program_untrusted`.
3. Read `bondAccount` at commitment `confirmed` (or the network's equivalent). Failure to read → `bond_read_failed`
   (retryable; MUST be reported apart from the terminal results below). Missing account → `bond_account_missing`.
4. The account MUST be a token account of the network's token program(s) (`bond_not_token_account`), hold `asset`
   (`bond_asset_mismatch`), be owned by `seller` (`bond_owner_mismatch`), not be frozen/closed (`bond_account_state`),
   and hold a balance ≥ `maxCover` (`bond_below_max_cover`).
5. The result SHOULD carry the slot/block it was read at.
6. A balance read is not a reservation: the same balance can back concurrent quotes. Clients MUST NOT present a verified
   bond as cover reserved for one payment. Reservation, if any, is defined by the bond program, not by this extension.

## Error codes
`bond_invalid` (info fails the schema), `bond_network_unsupported`, `bond_program_untrusted`, `bond_read_failed`,
`bond_account_missing`, `bond_not_token_account`, `bond_asset_mismatch`, `bond_owner_mismatch`, `bond_account_state`,
`bond_below_max_cover`.

## Security considerations
- Declaration is untrusted input; every field is checked on chain or against client policy.
- A verified bond can only remove an extra confirmation the client added for unbonded sellers.
- Stale reads: the client records the slot; it SHOULD re-read when the quote is older than its own limit.
- Valuation: only assets the client prices 1:1 (e.g. USDC) get a USD value; others are reported without one.

## Appendix
- Reference implementations (Python, TypeScript, Go, Rust) and shared test vectors: https://github.com/agent402-dev/agent402-toolkit/tree/e7df0f0/reference/bond-extension
- Example program: Agent402 Bond v2 on Solana mainnet (internal review only, not independently audited).
