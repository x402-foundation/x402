# Scheme: `upto` on `Stellar`

## Versions supported

- ❌ `v1`
- ✅ `v2`

## Supported Networks

This spec uses [CAIP-2](https://namespaces.chainagnostic.org/stellar/caip2) identifiers:

- `stellar:pubnet` — Stellar mainnet
- `stellar:testnet` — Stellar testnet

## Summary

The `upto` scheme on Stellar lets a client authorize a **maximum amount** of a [SEP-41] token (including every Stellar Asset Contract) and settles the **actual amount**, from `0` up to that maximum, after the resource has been served. The facilitator sponsors every fee and never holds the client's funds. Muxed (`M…`) recipients are not supported.

A Soroban authorization binds a call's exact arguments, so a signed `token.transfer` (as in [`exact`](../exact/scheme_exact_stellar.md)) fixes the amount, and a bare `approve` binds no recipient and is reusable. Instead, the client signs `settle(terms)` on a small, immutable settlement contract, with one nested `approve` that only that contract can use. The terms name the recipient, token, maximum, validity window and the **receiver authorizer**, the resource server's own key or the facilitator's, which authorizes the amount; the contract enforces the rest.

Example use cases: LLM tokens up to a cap, metered bandwidth or compute, tool calls priced by their input.

## Roles

- **Client (payer):** a `G…` account or `C…` contract account; signs the terms.
- **Resource server:** paid at `payTo` (`G…` or `C…`); sets the amount after serving.
- **Facilitator:** transaction-source accounts and an optional fee-bump sponsor; verifies, submits and pays fees.
- **Receiver authorizer (F):** the address in `extra.receiverAuthorizer`, signed by the client as `terms.facilitator`; the only one that can authorize the amount ([modes](#receiver-authorizer-modes)).
- **Settlement contract (`C_UPTO`):** one canonical deployment per network; enforces the cap and window and moves the funds.

## Receiver authorizer modes

| Mode                      | `extra.receiverAuthorizer`                        | Who authorizes the amount                                                                            |
| ------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Self-managed**          | The resource server's own key                     | The resource server: it signs an entry for the exact amount, sent as `payload.receiverAuthorization` |
| **Facilitator-delegated** | The key the facilitator announces in `/supported` | The facilitator, at the authenticated request of the resource server                                 |

- **Self-managed:** a facilitator can only submit an amount the resource server signed, so the server can use any facilitator that relays this mode and can change it while authorizations are open. The key is a `G…` account that exists on the ledger; it pays nothing and MAY equal `payTo`.
- **Facilitator-delegated:** for resource servers that do not want to hold a signing key. In exchange, the server trusts the facilitator to settle the amount it asked for, and its open authorizations are bound to that facilitator. The facilitator MUST settle, a zero amount included, only at the request of the resource server for `payTo`, for example a caller it has authenticated and registered for that `payTo`. A facilitator that cannot authenticate callers this way MUST NOT announce a `receiverAuthorizer`.
- If `extra.receiverAuthorizer` is a key this facilitator announces or still settles for, the payment is facilitator-delegated. A key it announced before and no longer settles for, or any other address of its own, MUST be refused at `/verify`. Any other key is self-managed. A facilitator that does not relay self-managed payments MUST refuse them at `/verify`, before the resource is served.

## Account requirements

- **Client:** a `G…` payer's account exists. The payer holds at least the maximum of `asset`, with an authorized trustline where the asset needs one. It needs no XLM for fees.
- **Resource server:** `payTo` can receive `asset`: an existing account and an authorized trustline where the asset needs them. In self-managed mode the receiver authorizer's account exists.
- **Facilitator:** funded transaction-source accounts, and a live settlement contract.

## Core properties

How the [`upto` core properties](./scheme_upto.md#core-properties-must) are enforced:

1. **Single use:** the host consumes the client's nonce; a replay fails with `Error(Auth, ExistingValue)`.
2. **Time bound:** `signatureExpirationLedger` (host), `terms.valid_after_ledger` and `terms.expiration_ledger` (contract), and the `approve` expiring at the same ledger. `validAfter` and `deadline` are ledger sequences, the unit Soroban uses for signature and allowance expiry, so the wall-clock end varies slightly with the ledger close time.
3. **Recipient binding:** `terms.recipient` is signed; the contract pays only it.
4. **Maximum:** `terms.max_amount` is signed; the contract refuses larger and negative amounts, and the signed `approve` caps what it can pull.
5. **Phase-dependent `amount`:** `/verify` simulates the maximum; `/settle` settles `requirements.amount` after checking the signed terms against the accepted maximum.

The contract calls `terms.facilitator.require_auth()` over `(payer, terms, amount)`, whichever party holds that key; it is the counterpart of `witness.facilitator` in [`scheme_upto_evm.md`](./scheme_upto_evm.md).

## Settlement contract

The contract is immutable and stateless: no admin, no upgrade path, no storage, no constructor. Its source is [`contracts/stellar/upto`](https://github.com/tolgayayci/x402/tree/75d419ef19e2604329d35f2ea18b8145dea5b40e/contracts/stellar/upto), built reproducibly ([appendix](#reproducible-build)).

```rust
#[contracttype]
pub struct UptoTerms {            // on the wire: an ScMap with exactly these keys, in this order
    pub expiration_ledger: u32,   // last ledger (inclusive) at which the terms can be settled
    pub facilitator: Address,     // the receiver authorizer, extra.receiverAuthorizer
    pub max_amount: i128,         // the maximum, in atomic units of `token`; positive
    pub recipient: Address,       // payTo (G… or C…)
    pub token: Address,           // SEP-41 token contract, the requirements' asset
    pub valid_after_ledger: u32,  // first ledger (inclusive) at which the terms can be settled
}

fn settle(env: Env, payer: Address, terms: UptoTerms, amount: i128) -> Result<i128, UptoError>;
fn version(env: Env) -> u32; // 1
```

`settle` does, in this order, rolling back everything (the payer's nonce included) on any failure:

1. Refuses `max_amount ≤ 0` (`#1 InvalidMaxAmount`), `amount < 0` (`#2 NegativeAmount`), `amount > max_amount` (`#3 AmountExceedsMax`), a ledger before `valid_after_ledger` (`#4 NotYetValid`) or after `expiration_ledger` (`#5 Expired`), and `recipient` equal to the contract (`#6 InvalidRecipient`).
2. `payer.require_auth_for_args((terms,))`: the client's signed root.
3. `terms.facilitator.require_auth()`: the receiver authorizer, over `(payer, terms, amount)`.
4. If `amount > 0`: `token.approve(payer, C_UPTO, max_amount, expiration_ledger)` (the client's signed child), then `token.transfer_from(C_UPTO, payer, recipient, amount)`. A zero amount makes no token calls.
5. Emits `upto_settled` (topics `["upto_settled", payer, recipient]`, data `{amount, facilitator, max_amount, token}`) and returns `amount`. The event carries no payment ID: a payment is identified by its transaction hash, or by the payer and the nonce of its authorization entry.

A Stellar Asset Contract uses the same numbers for its own errors, so implementations MUST attribute an `Error(Contract, #n)` by the contract that raised it ([contract errors](#contract-errors)).

### Deployments

The address derives from the deployer and the salt `sha256("x402-upto-stellar/v1.1")` (`379714072c27ad068d175a4e64017065e569fb9fd33b9c7c8b59428741f7330b`); any contract change is a new salt, address and SDK constant. Both networks run the same WASM; the addresses differ because the deployers do.

| Network           | Contract                                                   | WASM sha256                                                        | Record                                                                                                                                                    |
| ----------------- | ---------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stellar:testnet` | `CBTVKCHLSGQ3WSV3NKSU6FZR4FZMC6ENMDMXUS5XQ66HYVUUHYE3TU7U` | `cc2d2fefe77d1a470abe88be8563679a9d40f49c127683947784c0cb2d0ca797` | [`deployments/testnet.json`](https://github.com/tolgayayci/x402/blob/75d419ef19e2604329d35f2ea18b8145dea5b40e/contracts/stellar/deployments/testnet.json) |
| `stellar:pubnet`  | `CAHZA4BYDJFQLNYX43LVPKN676IDELNIKP7BOYF2CT7MR2OG2BAZZHT4` | `cc2d2fefe77d1a470abe88be8563679a9d40f49c127683947784c0cb2d0ca797` | [`deployments/pubnet.json`](https://github.com/tolgayayci/x402/blob/75d419ef19e2604329d35f2ea18b8145dea5b40e/contracts/stellar/deployments/pubnet.json)   |

The deployer has no power over a deployment. Address and WASM hash are per-network constants of each implementation, not negotiated in `extra`: a client MUST NOT sign for a contract named at runtime.

## Protocol Flow

The core `authorization` flow ([x402 v2 §6.1](../../x402-specification-v2.md)) with a single asset transfer method, so `extra` carries neither `assetTransferMethod` nor `paymentFlow`:

1. The resource server answers `402`; `amount` is the maximum and `extra` comes from the facilitator's `/supported` kind, with the server's own key as `receiverAuthorizer` in self-managed mode.
2. The client reads the latest ledger, computes the expiration ledger `E`, signs the entry and resends the request with the `PaymentPayload`.
3. `/verify` (`amount` = maximum): the facilitator runs the [rules](#facilitator-verification-rules-must) and simulates `settle(payer, terms, max)`, writing nothing.
4. After serving, the resource server calls `/settle` with the same payload and the actual `amount`. In self-managed mode it adds `payload.receiverAuthorization`, signed for that amount.
5. The facilitator re-runs every rule for that amount, submits the settlement and returns the `SettlementResponse`, `amount` always set.

## `/supported`

One kind per network. `receiverAuthorizer` is present only when the facilitator offers facilitator-delegated mode; without it, the resource server uses its own key. An announced key SHOULD also be listed under the network's `signers`.

```json
{
  "x402Version": 2,
  "scheme": "upto",
  "network": "stellar:testnet",
  "extra": {
    "areFeesSponsored": true,
    "receiverAuthorizer": "GAUTHORITY…"
  }
}
```

## `PaymentRequirements`

```json
{
  "scheme": "upto",
  "network": "stellar:testnet",
  "amount": "1000000",
  "asset": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "payTo": "GBHEGW3KWOY2OFH767EDALFGCUTBOEVBDQMCKU4APMDLQNBW5QV3W3KO",
  "maxTimeoutSeconds": 60,
  "extra": {
    "areFeesSponsored": true,
    "receiverAuthorizer": "GAUTHORITY…"
  }
}
```

- `amount`: phase-dependent, as in [`scheme_upto.md`](./scheme_upto.md#5-phase-dependent-amount-semantics-in-paymentrequirements); an integer string of atomic units. The maximum MUST be positive.
- `asset`: the SEP-41 token contract (`C…`). `payTo`: a `G…` or `C…` address.
- `maxTimeoutSeconds`: how long the authorization stays settleable. `/settle` re-runs [rule 7](#7-the-expiration-window), so resource servers SHOULD set it to at least the handler's worst-case time plus about three ledgers (15 seconds).
- `extra.areFeesSponsored` MUST be `true`; `extra.receiverAuthorizer` (required) is the receiver authorizer: a `G…` address in self-managed mode, a `G…` or `C…` address in facilitator-delegated mode.

## `PaymentPayload` `payload` field

```json
{
  "authorization": "AAAAAQAAAAAAAAAA…",
  "signerAuthorizations": ["AAAAAQAAAAAAAAAB…"]
}
```

- `authorization` (required): base64 XDR of the client's signed `SorobanAuthorizationEntry` for `settle(terms)`.
- `signerAuthorizations` (optional, at most 4): base64 XDR entries of delegated signers that a contract-account payer requires ([Smart accounts](#smart-accounts)).
- `receiverAuthorization` (self-managed mode, `/settle` only): base64 XDR of the receiver authorizer's signed entry. The resource server adds it; the client never does.

The payload is an entry, not `exact`'s `{ transaction }`: the amount is unknown when the client pays.

```text
credentials   ADDRESS or ADDRESS_V2 (CAP-71): address = payer, nonce = random i64,
              signatureExpirationLedger = E, signature
rootInvocation
  C_UPTO.settle(terms)                                          terms = { E, F, max, payTo, asset, valid_after }
  └── asset.approve(payer, C_UPTO, max: i128, E: u32)           exactly one child, no grandchildren
```

`E = latestLedger + ceil(maxTimeoutSeconds / estimatedLedgerSeconds)`; implementations SHOULD use the current network estimate and fall back to `5`. `terms.expiration_ledger` MUST equal `signatureExpirationLedger`.

The resource server's `receiverAuthorization` needs no simulation, since every argument is known:

```text
credentials   ADDRESS or ADDRESS_V2: address = extra.receiverAuthorizer, nonce = random i64,
              signatureExpirationLedger ≤ E, signature
rootInvocation
  C_UPTO.settle(payer, terms, amount)                           no children
```

**Full `PaymentPayload`:**

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/llm/generate",
    "description": "LLM text generation",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "upto",
    "network": "stellar:testnet",
    "amount": "1000000",
    "asset": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    "payTo": "GBHEGW3KWOY2OFH767EDALFGCUTBOEVBDQMCKU4APMDLQNBW5QV3W3KO",
    "maxTimeoutSeconds": 60,
    "extra": {
      "areFeesSponsored": true,
      "receiverAuthorizer": "GAUTHORITY…"
    }
  },
  "payload": {
    "authorization": "AAAAAQAAAAAAAAAA…"
  }
}
```

### Client (MUST)

Before signing, a client MUST check that the scheme is `upto`, the network is a supported Stellar network, `amount` is a positive integer within `i128`, `asset` is a `C…` address, `payTo` and `extra.receiverAuthorizer` are valid `G…` or `C…` addresses other than the payer, and `extra.areFeesSponsored` is `true`. It signs for the network's canonical contract (or one its own configuration names), never one from the requirements, with a nonce from a cryptographically secure random source.

Every argument of the entry is known, so a client SHOULD build it without simulation. A client that signs a tree returned by a simulation MUST first compare it with the tree above and refuse any difference: the RPC is not trusted, and could return, for example, a `token.transfer` of the client's balance.

`valid_after_ledger` SHOULD be a random ledger number in `[0, latestLedger]`, so that two open payments to the same resource server have different terms.

A client SHOULD refuse a `maxTimeoutSeconds` above a bound of its own, since the authorization can be settled for any amount up to the maximum until `E`. Clients MAY accept only `G…` receiver authorizers.

### Resource server (MUST)

- It announces only a `receiverAuthorizer` it can sign with, or the one its own facilitator currently announces in `/supported`.
- In self-managed mode it checks the client's terms against its own requirements and signs `receiverAuthorization` for the network's canonical contract, with one amount per authorization. It never signs two different amounts for one authorization.
- `receiverAuthorization` covers the payer, the terms and the amount, not the client's nonce. A self-managed resource server therefore refuses a payment whose payer and terms equal those of another payment it is still serving.
- It SHOULD refuse an authorization it is already serving, before doing the work: `/verify` cannot see other requests, and only one `/settle` succeeds.

## Facilitator Verification Rules (MUST)

`/verify` and `/settle` both run every rule below, in order, for the phase amount: the maximum at `/verify`, `requirements.amount` at `/settle`. `/settle` MUST NOT assume a prior `/verify`, and `/verify` MUST NOT write anything.

### 1. Protocol

- `x402Version` is `2`; `payload.accepted.scheme` and `requirements.scheme` are `"upto"`; `payload.accepted.network` equals `requirements.network`; the facilitator serves that network.

### 2. Requirements

- `asset` is a `C…` address accepted by the facilitator's asset policy, if any.
- `payTo` is a `G…` or `C…` address other than a facilitator address, `C_UPTO` and `asset`. An `M…` address is refused.
- `maxTimeoutSeconds` is a positive integer within the facilitator's limit. A facilitator SHOULD refuse values too short to pass rule 7, with `invalid_upto_stellar_requirements_timeout_out_of_range`.
- `extra.areFeesSponsored` is `true` and `extra.receiverAuthorizer` is one this facilitator settles for or, if it relays self-managed payments, a `G…` address that is not its own ([modes](#receiver-authorizer-modes)).
- `payload.accepted` agrees with the requirements on `network`, `asset`, `payTo`, `maxTimeoutSeconds` and every key of `requirements.extra`.
- `payload.accepted.amount` (the maximum) is a positive integer within `i128`. At `/verify`, `requirements.amount` equals it; at `/settle`, `0 ≤ requirements.amount ≤` it, and a larger amount is `invalid_upto_stellar_payload_settlement_exceeds_amount`.

### 3. The entry

- `payload.authorization` decodes to exactly one canonical `SorobanAuthorizationEntry`. Implementations SHOULD bound its size.
- Its credentials are `sorobanCredentialsAddress` or `sorobanCredentialsAddressV2` of a `G…` or `C…` address, the payer, and carry a signature (not `void`, not an empty vector).

### 4. The root invocation

- The root calls `C_UPTO.settle` with exactly one argument that decodes to the six-key `UptoTerms` map with exactly the types above and re-encodes canonically to the same bytes.

### 5. The terms

- `terms.recipient == payTo`, `terms.token == asset`, `terms.facilitator == extra.receiverAuthorizer`, `terms.max_amount == payload.accepted.amount`, `terms.expiration_ledger == signatureExpirationLedger`, and `terms.valid_after_ledger ≤ currentLedger + 1`.

### 6. The tree

- The root has exactly one sub-invocation, XDR-equal to `asset.approve(payer, C_UPTO, max_amount, expiration_ledger)`, which has none.

### 7. The expiration window

- `currentLedger + margin ≤ E ≤ currentLedger + ceil(maxTimeoutSeconds / closeSeconds) + 2`, where `closeSeconds` is the smaller of 5 seconds and the network's current ledger close time, and `margin ≥ 1` leaves room for inclusion. An `E` below the current ledger is `invalid_upto_stellar_signature_expired`.
- The contract does not cap `E`. This rule is what bounds the rent a payer can make the facilitator pay for the nonce and allowance entries, so it is required.

### 8. The payer

- The payer is not a facilitator address, not the receiver authorizer, not `payTo` and not `C_UPTO`.

### 9. Signer authorizations

- `signerAuthorizations` is absent or at most 4 distinct entries, only for a `C…` payer. Each is signed, has address credentials of an address other than the payer and the facilitator's, has root `payer.__check_auth(…)` without sub-invocations, and has a `signatureExpirationLedger` between `currentLedger + margin` and `E`.

### 10. Receiver authorization

- Self-managed: `receiverAuthorization` is absent at `/verify`. At `/settle`, a zero amount included, it decodes to exactly one signed entry with `sorobanCredentialsAddress` or `sorobanCredentialsAddressV2` credentials of `extra.receiverAuthorizer`. Its root is XDR-equal to `C_UPTO.settle(payer, terms, requirements.amount)` without sub-invocations, and its `signatureExpirationLedger` is between `currentLedger + margin` and `E`.
- Facilitator-delegated: `receiverAuthorization` is always absent. `/settle` MUST be refused unless the caller is authenticated as the resource server for `payTo`, and `/verify` MUST be refused when no resource server is registered for `payTo`.

### 11. Simulation

- The facilitator simulates the [settlement transaction](#the-settlement-transaction) for the phase amount in **enforcing** mode, and the simulation MUST succeed. It MUST NOT rely on recording mode, which checks neither signatures nor nonces.
- At a self-managed `/verify` there is no receiver authorization yet. The facilitator makes `extra.receiverAuthorizer` the operation source of the simulated transaction and uses a `SOURCE_ACCOUNT` entry for `C_UPTO.settle(payer, terms, max)` in place of `receiverAuthorization`. This checks the payer's signature or `__check_auth`, its nonce and its balance. The transaction is never signed or submitted. The facilitator MUST also check that the receiver authorizer's account exists, which this simulation does not show.
- Failures are reported under the code of the [contract that raised them](#contract-errors), and authentication and nonce failures under the address the host names: the payer's as `…_invalid_signature`, `…_smart_account_rejected` or `…_nonce_already_used`, the receiver authorizer's as `…_invalid_receiver_authorization`. A failed signature MUST NOT be reported as an expiry.
- If archived entries need restoring, the facilitator MUST refuse rather than pay for it.

### 12. Fee

- The sponsor's maximum charge, `minResourceFee + inclusionFee` plus one more `inclusionFee` for a fee bump, MUST NOT exceed the facilitator's ceiling, which MAY be exposed as `maxTransactionFeeStroops`. Smart-account payers and first payments through a contract token cost several times more than a plain payment, so operators SHOULD size the ceiling for the payers and tokens they serve.
- At a self-managed `/verify` the facilitator SHOULD leave headroom for the receiver authorization's signature and nonce, so that `/settle` does not exceed the ceiling.

### 13. 🚨 Events and custody

In the successful simulation:

- There is exactly one balance-changing event (`transfer`, `mint`, `burn` or `clawback`) when `amount > 0`, and none when `amount == 0`: a `transfer` from `asset`, from the payer to `payTo`, of exactly `amount`, in the Stellar Asset Contract's shape `[transfer, from, to, asset]` or SEP-41's `[transfer, from, to]`, with data an `i128` or a map holding `amount`. An asset's issuer can be neither payer nor `payTo`, since its payments emit `mint` or `burn`.
- For a token that is not a Stellar Asset Contract, the facilitator SHOULD also check that the balances of the payer and `payTo` change by exactly `amount`.
- No balance-changing event involves a facilitator address.
- There is exactly one `upto_settled` event from `C_UPTO` whose payer, recipient, token, facilitator, amount and maximum match. Other events are allowed.

## Settlement

At `/settle`, the facilitator checks the client's terms against `payload.accepted.amount`, the signed maximum (rules 2 and 5), and settles `requirements.amount`, never the other way round.

### The settlement transaction

```text
FeeBumpTransaction (optional)   fee source: the facilitator's sponsor
  Transaction                   source: a facilitator account (its sequence number)
                                fee: minResourceFee + inclusion fee (≥ 100 stroops)
                                ledgerBounds.maxLedger = 1 + the lowest expiration of the attached entries (exclusive)
                                sorobanData from the settle-time simulation
    InvokeHostFunction          operation source: F (facilitator-delegated) or a facilitator account
      C_UPTO.settle(payer, terms, amount)
      auth: [ payload.authorization, ...payload.signerAuthorizations,
              facilitator-delegated: { credentials: SOURCE_ACCOUNT, root: C_UPTO.settle(payer, terms, amount), no children }
              self-managed: payload.receiverAuthorization ]
```

- Facilitator-delegated: the receiver authorizer authorizes as the operation source (`SOURCE_ACCOUNT` entry, no nonce write); the transaction is signed by its source and, when different, the receiver authorizer. A facilitator MAY instead use a `C…` key with an address-credential entry.
- Self-managed: the facilitator attaches the resource server's entry and signs only as its own transaction and operation source.
- The client's and the resource server's entries are submitted unchanged; fee and resource data come from the settle-time simulation.
- A facilitator expecting concurrent settlements SHOULD keep several source accounts; on `txBAD_SEQ`, which moves nothing, it MAY rebuild and resubmit after checking that the earlier transaction did not land.
- The facilitator computes the hash, submits and polls until `SUCCESS` or `FAILED`. When confirmation cannot be established, including when `sendTransaction` fails without an answer, it returns `settlement_pending` with the hash.
- A facilitator MUST NOT report a submitted settlement as failed or expired while it could have landed; a rebroadcast refused as too late proves nothing. Anyone can re-wrap the signed inner transaction in a fee bump, and in self-managed mode anyone who sees both signed entries can submit them. Before it reports a settlement it has broadcast as failed, the facilitator SHOULD therefore look for a successful `upto_settled` transaction that carries the same client entry, and report that one. A consumed payer nonce alone does not prove payment.

### Zero settlement

A `/settle` for `amount = 0` is submitted on-chain like any other: it consumes the client's nonce, emits `upto_settled` with amount `0`, moves nothing, leaves no allowance and returns a transaction hash. The authorization can then not be settled again through any facilitator, and no facilitator has to keep a record of it. A facilitator MUST NOT report a zero settlement it has not submitted.

A resource server that charges nothing MAY instead not call `/settle`. The authorization then stays unconsumed until `E`, and still only the receiver authorizer can settle it.

### Duplicate settlement

The payer's nonce, consumed on-chain, is the authoritative replay check, so a facilitator needs no durable store for it. To avoid paying for a doomed duplicate, it MUST track `(network, payer, nonce)` from just before broadcast until the outcome is known or `E` has passed, and MUST reject another `/settle` for a tracked authorization with `duplicate_settlement`. A success is returned at most once, never from a stored result.

- The entry is created atomically, after every rule has passed. A request refused before broadcast MUST NOT create or change it.
- When the transaction is proven `FAILED` on-chain, the nonce was rolled back and the entry MAY be released.
- When the outcome is unknown, the facilitator returns `settlement_pending` with the hash. A later `/settle` MAY resolve the outcome of that transaction but MUST NOT broadcast another.
- A `/settle` that finds the nonce already consumed, for example after a restart or at another facilitator, is refused with `invalid_upto_stellar_payload_nonce_already_used` (rule 11), never answered as a success. The error message SHOULD name the transaction that settled the authorization, if known.

### `SettlementResponse`

```json
{
  "success": true,
  "transaction": "2b6d365a944acf85f0306f15fc80c2249629e9a30c3c99bf0731f001504f8f5b",
  "network": "stellar:testnet",
  "payer": "GALUL4US36TAOCHX3QY54TZBRRXTLCOUG3SV5XR5IIHKQDKEXESKMMOD",
  "amount": "10000"
}
```

`transaction` is the submitted hash (the fee bump's, if any). `amount` is always present and may be `"0"`.

## Error codes

The x402 v2 codes ([§9](../../x402-specification-v2.md)) apply: `invalid_x402_version`, `unsupported_scheme`, `invalid_network`, `insufficient_funds`, `settlement_pending`, `unexpected_verify_error` and `unexpected_settle_error`. A tracked duplicate is `duplicate_settlement`. The scheme adds:

| Code                                                                  | Rule   | When                                                                                                                    |
| --------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------- |
| `invalid_upto_stellar_requirements_fees_not_sponsored`                | 2      | `areFeesSponsored` is not `true`                                                                                        |
| `invalid_upto_stellar_requirements_receiver_authorizer_not_supported` | 2      | the key is retired, or self-managed payments are not relayed                                                            |
| `invalid_upto_stellar_requirements_invalid_pay_to`                    | 2      | `payTo` is not an allowed address                                                                                       |
| `invalid_upto_stellar_requirements_invalid_amount`                    | 2      | an amount is not a valid integer, or the maximum is not positive                                                        |
| `invalid_upto_stellar_requirements_asset_not_accepted`                | 2      | the facilitator's asset policy refuses `asset`                                                                          |
| `invalid_upto_stellar_requirements_timeout_out_of_range`              | 2      | `maxTimeoutSeconds` is outside the facilitator's limits                                                                 |
| `invalid_upto_stellar_payload_accepted_mismatch`                      | 2      | `accepted` differs from the requirements                                                                                |
| `invalid_upto_stellar_payload_settlement_exceeds_amount`              | 2      | the amount to settle exceeds the signed maximum                                                                         |
| `invalid_upto_stellar_payload_unsupported_recipient`                  | 2      | `payTo` is a muxed (`M…`) address                                                                                       |
| `invalid_upto_stellar_payload_malformed`                              | 3      | `authorization` is not one canonical entry                                                                              |
| `invalid_upto_stellar_payload_too_large`                              | 3      | `authorization` exceeds the size bound                                                                                  |
| `invalid_upto_stellar_payload_unsupported_credential_type`            | 3      | the credentials are of another type                                                                                     |
| `invalid_upto_stellar_payload_missing_payer_signature`                | 3      | the payer's signature is empty                                                                                          |
| `invalid_upto_stellar_payload_wrong_contract`                         | 4      | the root contract is not `C_UPTO`                                                                                       |
| `invalid_upto_stellar_payload_wrong_function`                         | 4      | the root function is not `settle`                                                                                       |
| `invalid_upto_stellar_payload_invalid_terms`                          | 4      | the argument is not canonical `UptoTerms`                                                                               |
| `invalid_upto_stellar_payload_wrong_recipient`                        | 5      | `terms.recipient` differs from `payTo`                                                                                  |
| `invalid_upto_stellar_payload_wrong_asset`                            | 5      | `terms.token` differs from `asset`                                                                                      |
| `invalid_upto_stellar_payload_wrong_amount`                           | 5      | `terms.max_amount` differs from the maximum                                                                             |
| `invalid_upto_stellar_payload_receiver_authorizer_mismatch`           | 5      | `terms.facilitator` differs from `extra.receiverAuthorizer`                                                             |
| `invalid_upto_stellar_payload_expiration_mismatch`                    | 5      | `terms.expiration_ledger` differs from the signature's expiration                                                       |
| `invalid_upto_stellar_payload_not_yet_valid`                          | 5      | the terms are not valid yet                                                                                             |
| `invalid_upto_stellar_payload_invalid_authorization_tree`             | 6      | the `approve` child is missing or different                                                                             |
| `invalid_upto_stellar_signature_expired`                              | 7      | `E` has passed                                                                                                          |
| `invalid_upto_stellar_signature_expiration_too_soon`                  | 7      | `E` leaves no room for inclusion                                                                                        |
| `invalid_upto_stellar_signature_expiration_too_far`                   | 7      | `E` is past the allowed window                                                                                          |
| `invalid_upto_stellar_payload_facilitator_is_payer`                   | 8      | the payer is a facilitator address or the receiver authorizer                                                           |
| `invalid_upto_stellar_payload_self_payment`                           | 8      | the payer is `payTo`                                                                                                    |
| `invalid_upto_stellar_payload_invalid_signer_authorization`           | 9      | a `signerAuthorizations` entry is not allowed                                                                           |
| `invalid_upto_stellar_payload_invalid_receiver_authorization`         | 10, 11 | `receiverAuthorization` is missing, unexpected, not the exact call or not validly signed, or its account does not exist |
| `invalid_upto_stellar_unauthenticated_caller`                         | 10     | facilitator-delegated: the caller is not the resource server for `payTo`, or none is registered                         |
| `invalid_upto_stellar_payload_simulation_failed`                      | 11     | the simulation failed for another reason                                                                                |
| `invalid_upto_stellar_payload_nonce_already_used`                     | 11     | the payer's nonce is consumed                                                                                           |
| `invalid_upto_stellar_payload_invalid_signature`                      | 11     | a `G…` payer's signature is invalid                                                                                     |
| `invalid_upto_stellar_payload_smart_account_rejected`                 | 11     | a `C…` payer, its verifier or its policy refused                                                                        |
| `invalid_upto_stellar_payload_payer_trustline_missing`                | 11     | the payer has no trustline                                                                                              |
| `invalid_upto_stellar_payload_recipient_trustline_missing`            | 11     | `payTo` has no trustline                                                                                                |
| `invalid_upto_stellar_payload_trustline_not_authorized`               | 11     | a trustline is not authorized                                                                                           |
| `invalid_upto_stellar_payload_account_missing`                        | 11     | an account does not exist                                                                                               |
| `invalid_upto_stellar_payload_archived_state`                         | 11     | an entry other than the contract's needs restoring                                                                      |
| `invalid_upto_stellar_settlement_contract_archived`                   | 11     | `C_UPTO`'s instance or code is archived                                                                                 |
| `invalid_upto_stellar_payload_fee_exceeds_maximum`                    | 12     | the fee exceeds the ceiling                                                                                             |
| `invalid_upto_stellar_payload_unexpected_balance_change`              | 13     | balances change other than from the payer to `payTo`                                                                    |
| `invalid_upto_stellar_payload_settlement_event_mismatch`              | 13     | `upto_settled` is missing or different                                                                                  |
| `settle_upto_stellar_transaction_signing_failed`                      | –      | retryable: nothing was sent                                                                                             |
| `settle_upto_stellar_transaction_submission_failed`                   | –      | retryable: the network refused the transaction                                                                          |
| `settle_upto_stellar_transaction_failed`                              | –      | the transaction failed on-chain                                                                                         |
| `settle_upto_stellar_transaction_expired`                             | –      | the transaction can no longer land                                                                                      |

## Smart accounts

A `C…` payer's `__check_auth` sees two contexts, `C_UPTO.settle(terms)` and `asset.approve(payer, C_UPTO, max, E)`, neither carrying the settled amount, so a budget enforced there reserves the full maximum, even for a zero settlement.

- The client signs in the account's own format through a caller-supplied entry signer; delegated signers travel in `signerAuthorizations` (rule 9).
- A spending-limit policy has to budget the `approve` amount (`args[2]`); one that only knows `transfer` refuses the payment.
- A policy that restricts payees MUST read `terms.recipient` from the `settle` context; `approve` names only `C_UPTO`.
- A session or agent key SHOULD be allowed only on rules carrying such a policy; with the budget on `approve` and none on `C_UPTO.settle`, the amount is counted once.
- `ADDRESS_WITH_DELEGATES` credentials are refused, as in [`exact`](../exact/scheme_exact_stellar.md). `signerAuthorizations` serves accounts whose `__check_auth` calls `require_auth` on another address, which needs an entry of its own.

## Security considerations

1. **What the receiver authorizer can do.** Choose `amount ∈ [0, max]`, or not settle. It cannot change the recipient or token, exceed the maximum, settle twice, move other accounts' funds, or replay the entry on another contract or network (the network ID is signed, and contract addresses differ per network). In self-managed mode a facilitator can only submit an amount the resource server signed for that payer and those terms, or not settle; different terms for each open payment tie the amount to one payment.
2. **Custody.** Funds move only by `transfer_from(C_UPTO, payer, payTo, amount)` inside the settlement, and rule 13 checks that no facilitator account changes balance. The contract holds nothing.
3. **Residual allowance.** At most `max − amount` stays approved until `E`. Only `C_UPTO` can spend it, and only after a new client signature whose `approve` overwrites it.
4. **Fee sponsorship.** The facilitator pays only for transactions it builds, under a ceiling, and never restores archived state inside a payment. It still pays for settlements that fail when applied and for zero settlements, at no cost to the client. Limits per payer or per `payTo` can be bypassed with new addresses, so a facilitator that serves unauthenticated callers MUST also enforce an aggregate fee budget.
5. **Contract TTL.** The contract does not extend its own TTL. Anyone can extend its instance and code with `ExtendFootprintTTL`, and facilitators that offer `upto` SHOULD do so well before they expire. If either is archived, `/verify` fails before the resource is served, and anyone can restore it at the same address.
6. **Rotating the receiver authorizer.** Open authorizations are bound to the key: its holder SHOULD keep an old key until they have expired, and a facilitator also until resource servers, which often read `/supported` once at startup, have refreshed. A stolen key can settle open authorizations up to their maximums, only to the signed `payTo`; it SHOULD hold no funds beyond its minimum reserve.
7. **Who names the amount.** The first settlement fixes the amount, so a `/settle` open to anyone would let whoever holds the payload settle any amount in `[0, max]` first. That is why facilitator-delegated mode requires an authenticated caller and self-managed mode a signed amount. Payloads SHOULD still travel only from client to resource server, encrypted and kept out of logs.
8. **Payment after service.** Verification locks nothing: until settlement, the client can move its funds or consume the authorization elsewhere. The risk covers one request; a short `maxTimeoutSeconds` and prompt settlement keep it small. `/verify` does check that the payer, a contract account included, really signed.
9. **Events are as trustworthy as the token.** A token that does not implement SEP-41 faithfully can return without moving funds and emit any events, so anyone counting payments from them (rule 13 included) trusts the token; the payer's other assets are not at risk. Facilitators SHOULD settle only allowlisted assets on pubnet.

## Appendix

### Contract errors

| Raised by | Error                                                      | Code                                                                                                                           |
| --------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `C_UPTO`  | `#1` `InvalidMaxAmount`                                    | `invalid_upto_stellar_payload_invalid_terms`                                                                                   |
| `C_UPTO`  | `#2` `NegativeAmount`                                      | `invalid_upto_stellar_requirements_invalid_amount`                                                                             |
| `C_UPTO`  | `#3` `AmountExceedsMax`                                    | `invalid_upto_stellar_payload_settlement_exceeds_amount`                                                                       |
| `C_UPTO`  | `#4` `NotYetValid`                                         | `invalid_upto_stellar_payload_not_yet_valid`                                                                                   |
| `C_UPTO`  | `#5` `Expired`                                             | `invalid_upto_stellar_signature_expired`, unless account authentication failed (below)                                         |
| `C_UPTO`  | `#6` `InvalidRecipient`                                    | `invalid_upto_stellar_requirements_invalid_pay_to`                                                                             |
| `asset`   | `#6` (Stellar Asset Contract `AccountMissingError`)        | `invalid_upto_stellar_payload_account_missing`                                                                                 |
| `asset`   | `#10` (Stellar Asset Contract `BalanceError`)              | `insufficient_funds`                                                                                                           |
| `asset`   | `#11` (Stellar Asset Contract `BalanceDeauthorizedError`)  | `invalid_upto_stellar_payload_trustline_not_authorized`                                                                        |
| `asset`   | `#13` (Stellar Asset Contract `TrustlineMissingError`)     | `invalid_upto_stellar_payload_recipient_trustline_missing` when the error names `payTo`, otherwise `…_payer_trustline_missing` |
| `asset`   | `#100` (OpenZeppelin fungible token `InsufficientBalance`) | `insufficient_funds`                                                                                                           |
| `asset`   | any other error                                            | `invalid_upto_stellar_payload_simulation_failed`                                                                               |

An implementation MAY apply the token rows to any SEP-41 token. An invalid `G…` signature can also surface as `Error(Contract, #5)` in `C_UPTO`'s frame, always followed by `Error(Auth, InvalidAction)`: it is a signature failure, not `Expired`.

### Reproducible build

The [contract source](https://github.com/tolgayayci/x402/tree/75d419ef19e2604329d35f2ea18b8145dea5b40e/contracts/stellar/upto) and its [README](https://github.com/tolgayayci/x402/blob/75d419ef19e2604329d35f2ea18b8145dea5b40e/contracts/stellar/README.md) reproduce the WASM hash in the [deployments](#deployments) table.

[SEP-41]: https://stellar.org/protocol/sep-41
