# Scheme: `exact` on `Cosmos`

## Summary

The `exact` scheme on Cosmos SDK chains transfers a specific amount of a
bank denom from the payer to the resource server with a `cosmos.bank.v1beta1.MsgSend`.
As on Sui, the payer forms and signs a complete transaction. The
facilitator can't change it, so funds can only go to `PaymentRequirements.payTo`.
The facilitator checks the transaction and broadcasts it, and holds no key.

It applies to any chain built on the Cosmos SDK (v0.47 or later), whatever
account key type the chain accepts (secp256k1, ed25519, eth_secp256k1,
ML-DSA, ...). The asset can be the chain's native denom or a token that
arrived over IBC (`ibc/<hash>`), such as USDC from Noble.

This is a **facilitator-submitted** method in the sense of
[`scheme_exact.md`](./scheme_exact.md): the client signs a complete
transaction and does not submit it; the facilitator relays it during
settle. The payer funds the fee. The replay primitive is the payer
account's sequence, shared with that account's other transactions. The
validity window is `timeout_height` when the client sets it, otherwise
unbounded until the payer's next transaction. Duplicate submission is
indistinguishable at the network interface, so exclusive consumption
uses the shared claim in Settlement.

## Network

`network` is the CAIP-2 identifier in the `cosmos` namespace:
`cosmos:<chain-id>`, e.g. `cosmos:cosmoshub-4`, `cosmos:osmosis-1`,
`cosmos:aether-1`.

## PaymentRequirements

- `asset`: a bank denom (`uatom`, `ibc/498A0751C798A0D9A389AA3691123DADA57DAA4FE165D5C75894505B876BA6E4`).
- `amount`: an integer in that denom's base units.
- `payTo`: a bech32 account address on the chain.
- `extra` (optional): `symbol` and `decimals` for display. A facilitator's
  `/supported` kind may state `feeDenom` and `feePayer: "payer"`.
- `extra.settlementId`: set by the resource server in the settle request
  only, never in the `PaymentRequired` response (Settlement, "The claim").
- `extra.splits`: not implemented by this binding. A facilitator MUST reject
  requirements carrying a non-empty `splits` array, and does not advertise
  splits in `/supported`.

```json
{
  "scheme": "exact",
  "network": "cosmos:aether-1",
  "amount": "250000",
  "asset": "uaeth",
  "payTo": "aether1e6r6g8mat6aqax9l29wwmrfhp52hjzrpwevqqq9tcj0lm8egdhjs9q44xl",
  "maxTimeoutSeconds": 60,
  "extra": { "symbol": "AETH", "decimals": 6 }
}
```

## Protocol Sequencing

1. The client requests the resource and receives a payment required response with `PaymentRequirements`.
2. The client looks up its account number and next sequence (`cosmos.auth.v1beta1.Query/AccountInfo`).
3. The client builds and signs (`SIGN_MODE_DIRECT`) a transaction with one
   `MsgSend` of exactly `amount` of `asset` to `payTo`, paying its own fee.
4. The client sends the request again with the `PaymentPayload`.
5. The resource server sends it to the facilitator to verify (or straight to settle).
6. The facilitator verifies it (below).
7. The resource server requests settlement: the facilitator broadcasts the transaction and waits
   for it to be included in a block.
8. Once settlement succeeds, the resource server returns the response with the `SettlementResponse`.

The resource server may do the work before or after settling, as on Sui,
but it returns the response only after settlement succeeds. This document
is transport-agnostic: how each message travels is defined by the
transport specs.

## PaymentPayload `payload` Field

- `transaction`: the signed transaction, a protobuf `cosmos.tx.v1beta1.TxRaw`, base64 encoded.

```json
{
  "x402Version": 2,
  "resource": { "url": "https://api.example.com/weather", "mimeType": "application/json" },
  "accepted": {
    "scheme": "exact",
    "network": "cosmos:aether-1",
    "amount": "250000",
    "asset": "uaeth",
    "payTo": "aether1e6r6g8mat6aqax9l29wwmrfhp52hjzrpwevqqq9tcj0lm8egdhjs9q44xl",
    "maxTimeoutSeconds": 60,
    "extra": {}
  },
  "payload": { "transaction": "CpMBCpABChwvY29zbW9zLmJhbmsudjFiZXRhMS5Nc2dTZW5k..." }
}
```

The signature is inside `TxRaw.signatures`, so `payload` has no separate field for it.

## Verification

The facilitator refuses the payment, with the reason in brackets, unless all of these hold:

1. `x402Version` is 2, the scheme is `exact`, and `network` is this facilitator's chain
   (`invalid_x402_version`, `unsupported_scheme`, `invalid_network`).
2. `paymentPayload.accepted` has the same `amount`, `asset` and `payTo` as
   the server's `paymentRequirements`
   (`invalid_exact_cosmos_payload_accepted_mismatch`).
   Neither carries a non-empty `extra.splits` (`invalid_payment_requirements`).
3. `payload.transaction` decodes as a `TxRaw` the chain's own decoder
   accepts, no larger than a set limit (16 KiB is enough for a single
   send) (`invalid_payload`, `invalid_exact_cosmos_payload_transaction`).
4. The body holds exactly one message and no extension options. The message
   is a `MsgSend` to `payTo` whose `amount` is exactly `amount` of `asset`
   and nothing else (`..._message`, `..._recipient_mismatch`, `..._amount_mismatch`).
5. There is exactly one signer, in `SIGN_MODE_DIRECT`. Its public key is a
   type the chain accepts, and it is the key that signs for the message's
   `from_address`: the key stored on that account
   (`cosmos.auth.v1beta1.Query/AccountInfo`, `pub_key`), or, if the account
   has no key stored yet, a key whose address is `from_address`
   (`..._signer`). On a chain where an account's key never changes, the
   stored key's address is always the account's, so this is the same as
   checking the address. A chain that lets an account change its key (Aether
   does) keeps the address and stores the new key: checking only the
   address would accept the retired key, which the chain then refuses, and
   refuse the new one, which the chain accepts.
6. The fee has no `granter`, and its `payer` is empty or the signer (`..._fee`).
7. `timeout_height`, if set, is above the latest block (`..._expired`).
8. The signer info's sequence is at least the account's current sequence
   (`..._sequence`), so a transaction already included is refused. A later
   sequence is allowed for a payer whose earlier transactions wait in the
   mempool: the simulation in step 10 runs on the node's check state,
   which counts them, and refuses a real gap.
9. The signature verifies over
   `SignDoc{body_bytes, auth_info_bytes, chain_id, account_number}`, using
   the account number from the chain (`..._signature`). The facilitator
   must check this itself, because a node skips signature verification
   when it simulates.
10. Simulation (`cosmos.tx.v1beta1.Service/Simulate`) succeeds. A failure
    for balance is `insufficient_funds`.
11. The gas the simulation used is no more than the transaction's gas
    limit (`..._gas`). Simulation runs without a gas limit. A transaction
    short of gas would be included, charge its fee and transfer nothing.

The fee amount is the payer's concern. A node refuses a fee below its
minimum gas price at broadcast, which is reported as `..._fee`.

## Settlement

A payment is consumed at most once: across every instance that can settle
it, at most one settlement of a given transaction succeeds. The chain does
not provide this. Its sequence check lets the transaction be included only
once, but a `CheckTx` code of 0 only says the node that answered had not
seen it, and once it is included any number of callers polling `GetTx` see
code 0. Two settlements of the same payload, broadcast through two nodes,
would each succeed. Exclusivity comes from a claim the settling parties
share.

### The claim

The settling party is the facilitator, or a resource server that settles
in process. Before it broadcasts, it MUST atomically create a claim on the
key `(network, transaction hash)` in a claim store, where the transaction
hash is the uppercase hex SHA-256 of the `TxRaw` bytes. The claim store
MUST be:

- **shared** by every instance that can settle a payment to the same
  `payTo` on the same `network`, whichever facilitator, process or host
  it runs on;
- **atomic**: of two concurrent attempts to create the same key, exactly
  one succeeds (a unique key, compare-and-set, or a single writer);
- **durable**: a claim, and every change to its state, is stored before
  the step that depends on it (the broadcast, the response), and survives
  a restart.

The claim is bound to the settlement it was made for. It records:

- the **settlement id**, an opaque string of at most 64 bytes chosen by
  the resource server for this paid request and reused on every retry of
  it. A resource server that settles through a facilitator passes it as
  `paymentRequirements.extra.settlementId` in the settle request. A
  facilitator MUST refuse a settle request without one
  (`invalid_payment_requirements`).
- the **intent**: the SHA-256 of the `paymentRequirements` being settled,
  in canonical JSON (RFC 8785).
- the **state**: `pending` (claimed, outcome unknown), `settled` (included
  with code 0), or `failed` (cannot be included).

Keying by the transaction hash is enough. Success requires that exact
transaction to be included, and the chain includes at most one
transaction per account sequence, so any re-encoding of the same payment
that hashes differently can't also succeed.

### Settling

1. Look the key up in the claim store.
   - **No claim:** verify the payment (Verification), then create the
     claim with the request's settlement id and intent, in state
     `pending`. If another attempt created it first, go back to 1.
     Otherwise continue at 3.
   - **The claim exists with a different settlement id or intent:** go to 2.
   - **The claim exists with the same settlement id and intent** (the
     original caller retrying): reconcile it (4) and return its outcome.
     It is not verified again: once the transaction is included,
     verification refuses it (step 8), and the claim's outcome is what
     counts.
2. Fail with `invalid_exact_cosmos_settlement_claimed`, naming no
   `transaction`. This holds in every state, `pending` included: an
   unknown outcome is never handed to a new claimant.
3. Broadcast the transaction (`BroadcastTx`, sync mode). A non-zero
   `CheckTx` code other than "already in the mempool or cache" means the
   transaction was refused: mark the claim `failed` and fail. "Already
   known" is not a failure here: it can be this claim's own earlier
   broadcast. Go to 4.
4. **Reconcile:** poll `GetTx` by hash.
   - **Included with code 0:** mark the claim `settled`.
   - **Included with another code:** mark it `failed`.
   - **Not found** (asked of a node that indexes transactions): it can
     still be included only while the payer's account sequence is not
     past the transaction's and its `timeout_height`, if set, is not
     reached. While it can, rebroadcast
     the same bytes and keep polling. Once it can't, mark the claim
     `failed`.
   - **`maxTimeoutSeconds` passes first:** the claim stays `pending`, and
     the settlement fails with `invalid_transaction_state`. A retry with
     the same settlement id reconciles it again; no other settlement id
     ever can.
5. Respond. Success, with `transaction` set to the hash, only for a claim
   in state `settled`, and only to its own settlement id.

A resource server serves the resource only on a successful
`SettleResponse` for its own settlement id. Its own retry, after a timeout
or a crash, is the same settle request again, with the same settlement id
and requirements. A resource server that must recover across its own
restarts stores the settlement id with the request before it settles.

### Routing

A resource server MUST send every settlement for a given `(network,
payTo)` to instances that share one claim store. It MUST NOT settle the
same `payTo` through facilitators that don't share a claim store, nor fall
back from one to another. A facilitator that runs more than one instance
for a `payTo` MUST share the claim store between them, or run one. Two
resource servers paid to the same `payTo` (the same payee and price on
different routes) are covered by the same rule: their settlements share
one claim store, so a payment for one can't also settle the other.

### Conformance

An implementation demonstrates, with two settling instances sharing one
claim store and broadcasting through two different RPC nodes:

1. **Concurrent callers:** the same payment settled concurrently on both
   instances under two settlement ids. Exactly one succeeds; the other
   fails with `invalid_exact_cosmos_settlement_claimed` and names no
   transaction, before and after inclusion.
2. **One caller, two instances:** the same settlement id on both
   instances concurrently. Both return the same outcome, and only the
   claim's outcome.
3. **Crash and retry:** an instance stops after creating the claim and
   before recording the outcome, once before the broadcast and once after
   inclusion. After a restart, a retry with the original settlement id
   returns the chain's outcome (success iff the transaction was included
   with code 0), and a different settlement id is refused throughout.
4. **Durability:** a settled claim is still settled after every instance
   restarts, and the payment can't be settled again.

The reference implementation's claim-store tests cover these cases; see
the Appendix.

## Appendix

### Sponsored fees

The payer pays the fee in this version. A chain with `x/feegrant` allows
sponsorship: the facilitator's `/supported` kind could name a fee granter
in `extra.feeGranter`, and the client would set `fee.granter` to it.
Verification would then allow that granter. Left for a later version.

### Relation to `upto`

The `x/authz` `SendAuthorization` (a capped, expiring allowance that
another account can draw on, limited to an allow list of recipients) maps
naturally onto `upto`. It is a separate spec.

### Reference implementation

A keyless Go facilitator, client, and resource server for this scheme live
in [`whoyoujoshin/aether`](https://github.com/whoyoujoshin/aether). Aether
mainnet is live as `cosmos:aether-1`; accounts use ML-DSA-44 keys. The
retired public testnet `cosmos:aether-testnet-1` is not a deployment
target.

- Facilitator (Go, holds no key): [`x402/`](https://github.com/whoyoujoshin/aether/tree/main/x402)
  and [`cmd/facilitator`](https://github.com/whoyoujoshin/aether/tree/main/cmd/facilitator).
  Settlement claims use a durable claim store
  ([`x402/claims.go`](https://github.com/whoyoujoshin/aether/blob/main/x402/claims.go)):
  `FileClaims` is shared and restart-durable for processes that open the
  same directory on one host; `MemoryClaims` is process-local. Operators
  run their own facilitator. There is no public facilitator deployed on
  `cosmos:aether-1`.
- Client (TypeScript, an `@x402/core` scheme):
  [`ExactAetherScheme`](https://github.com/whoyoujoshin/aether/blob/main/clients/ts/src/x402.ts)
  in `aether-chain-client/x402`.
- Resource server (Go): [`paywall/`](https://github.com/whoyoujoshin/aether/tree/main/paywall)
  and [`cmd/paywall`](https://github.com/whoyoujoshin/aether/tree/main/cmd/paywall).
  Paywalls on `cosmos:aether-1` settle `exact` in process. Durable claims
  use `--settlement-claims`; without it, claims stay in memory.
- Claim-store conformance tests:
  [`x402/claims_test.go`](https://github.com/whoyoujoshin/aether/blob/main/x402/claims_test.go)
  (`go test -race -count=1 ./x402/`). The suite uses a simulated node and
  covers concurrent callers, one caller on two instances, crash and retry
  before broadcast and after inclusion, and durability across restart.
