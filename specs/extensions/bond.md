# Extension: `bond`

## Summary
A server MAY declare a token account from which a seller can fund buyer cover in an on-chain bond program. Clients MUST
NOT trust the declaration. A check of the declaration establishes at most one of two levels:

- `funding_visible`: the declared `seller` controls a token account of `asset` holding at least `maxCover` at the read
  slot. Nothing at this level binds the account to `bondProgram`, and buyers have no claim on it.
- `locked`: the amount is held under `bondProgram`'s control in a way a binding profile the client implements for that
  program recognises (see step 7). Only `locked` describes funds a buyer can claim, and only under that profile's
  conditions.

Clients use the result only to decide whether to ask for an extra confirmation before paying. No result of this
extension may remove any check, limit or confirmation the client applies to every payment. The extension carries no
payment and changes nothing in verify or settle.

## `PaymentRequired`
```json
{
  "extensions": {
    "bond": {
      "info": {
        "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
        "bondProgram": "<program id>",
        "seller": "<authority of the token account>",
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
2. `bondProgram` MUST be in the client's own list of bond programs; otherwise `bond_program_untrusted`. Being on this
   list says nothing about any account (see step 7).
3. Read `bondAccount` at commitment `confirmed` (or the network's equivalent). Failure to read → `bond_read_failed`
   (retryable; MUST be reported apart from the terminal results below). Missing account → `bond_account_missing`.
4. The account MUST be a token account of the network's token program(s) (`bond_not_token_account`), hold `asset`
   (`bond_asset_mismatch`), be initialized and not frozen (`bond_account_state`), and hold a balance ≥ `maxCover`
   (`bond_below_max_cover`). Unless step 7 applies, it MUST also have `seller` as its authority (owner)
   (`bond_owner_mismatch`) and have no delegate and no close authority other than `seller` (`bond_account_state`).
   `bond_account_state` is reported once.
5. The result SHOULD carry the slot/block it was read at.
6. A balance read is not a reservation: the same balance can back concurrent quotes. Clients MUST NOT present a
   `funding_visible` result as cover, insurance or a refund path, or any result as cover reserved for one payment.
   A client MAY treat `funding_visible` the same as no bond when it decides whether to ask for an extra confirmation.
7. Binding. If the client implements a binding profile for `bondProgram`, the profile replaces the authority,
   delegate and close-authority checks of step 4 (a locked account's authority is the program or an address it derives,
   not `seller`). A profile states, for one program: how a bond account is derived from or owned by the program, where
   the program records `seller` and `asset` for it (which MUST equal the declared values), which authorities may move
   the funds, the conditions under which a buyer can claim, and the withdrawal and expiry rules that bound how long the
   funds stay. If the account matches the profile, the level is `locked`; if it does not, the result is
   `bond_binding_unverified`. With no profile for `bondProgram`, a check that passes step 4 is `funding_visible`.
   Profiles are defined outside this document, one per program.

## Error codes
`bond_invalid` (info fails the schema), `bond_network_unsupported`, `bond_program_untrusted`, `bond_read_failed`,
`bond_account_missing`, `bond_not_token_account`, `bond_asset_mismatch`, `bond_owner_mismatch`, `bond_account_state`,
`bond_below_max_cover`, `bond_binding_unverified`.

## Security considerations
- The declaration is untrusted input; every field is checked on chain or against client policy.
- A trusted `bondProgram` id alone proves nothing about an account: any account the seller controls passes steps 1–4.
  Binding is per program (step 7).
- No result removes a check, limit or confirmation applied to every payment; at most it removes an extra confirmation
  the client added for sellers without a bond, and a client MAY require `locked` for that.
- Stale reads: the client records the slot; it SHOULD re-read when the quote is older than its own limit.
- Valuation: only assets the client prices 1:1 (e.g. USDC) get a USD value; others are reported without one.

## Appendix
- Reference implementations (Python, TypeScript, Go, Rust) and shared test vectors, level `funding_visible` only (no
  binding profile yet): https://github.com/agent402-dev/agent402-toolkit/tree/8bb58bb/reference/bond-extension
- Example program: Agent402 Bond v2 on Solana mainnet. In v2 the seller bond moves from the seller's token account into
  a per-deal vault owned by the program when a deal opens, so before a deal there is no `locked` state to check
  (internal review only, not independently audited).
