# Scheme: `split` on `EVM`

## Summary

This is the EVM binding of [`split`](./scheme_split.md). The client signs one ERC-3009
`ReceiveWithAuthorization` to a forwarder contract. The authorization nonce is a commitment to the
split, and the forwarder pays the merchant and the fee recipient in the transaction that collects
the payment.

The binding has two asset transfer methods, both ERC-3009 `ReceiveWithAuthorization`, which
differ in how the signature reaches the token. It defines what a forwarder must do
([Forwarder invariants](#invariants)) and names a reference implementation. It does not
require any particular forwarder.

A client that does not implement `split` does not recognize the scheme and skips the requirement.
It signs nothing, so no authorization exists that could move its funds.

## PaymentRequirements

```jsonc
{
  "scheme": "split",
  "network": "eip155:8453",
  "amount": "5010000",                                      // total the client pays
  "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "payTo": "0x2222222222222222222222222222222222222222",   // merchant; receives 5000000
  "maxTimeoutSeconds": 3600,
  "extra": {
    "name": "USD Coin",
    "version": "2",
    "feeRecipient": "0x3333333333333333333333333333333333333333",
    "feeAmount": "10000",
    "assetTransferMethod": "eip3009",
    "forwarder": "0x4444444444444444444444444444444444444444",
    "intentSalt": "0x0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20"
  }
}
```

| Field | Required | Type | Meaning |
|---|---|---|---|
| `amount` | Yes | uint256 decimal string | Total the client authorizes: the merchant's amount plus the fee |
| `payTo` | Yes | address | The merchant. Is paid at least `amount − extra.feeAmount` |
| `asset` | Yes | address | The ERC-3009 token. Passed to `settle` and covered by the commitment |
| `maxTimeoutSeconds` | Yes | number | Maximum time allowed for payment completion |
| `extra.name`, `extra.version` | Yes | string | The token's EIP-712 domain parameters |
| `extra.feeRecipient` | Yes | address | Recipient of the fee. The zero address means whoever submits the settlement |
| `extra.feeAmount` | Yes | uint256 decimal string | The fee. `feeRecipient` is paid at most this amount. MAY be `"0"`. MUST be less than `amount` |
| `extra.assetTransferMethod` | Yes | `"eip3009"` \| `"eip3009-bytes"` | Forwarder and token entry point the facilitator MUST use ([Asset transfer methods](#asset-transfer-methods)) |
| `extra.forwarder` | Yes | address | The forwarder the client signs to and the facilitator settles through |
| `extra.intentSalt` | Yes | bytes32 hex string | The resource server's reference for the purchase. Covered by the commitment ([Intent salt](#intent-salt)) |

`extra.name` and `extra.version` are untrusted server input. Clients and facilitators SHOULD
validate token metadata onchain or against an operator-configured asset record.

A client MUST NOT sign an authorization unless `extra.forwarder` is a forwarder it trusts. A
requirement naming an address is not a reason to trust it.

A client MUST refuse a requirement in which `payTo` or `asset` is the zero address, or in which
`extra.feeAmount` equals or exceeds `amount`.

A zero `extra.feeRecipient` means the fee is paid to whoever submits the settlement. A client MAY
refuse such a requirement.

Before signing, a client SHOULD show the fee recipient and fee amount with the total, and SHOULD
show a zero fee recipient as whoever settles the payment.

### Intent salt

`extra.intentSalt` is set by the resource server, and the client signs with it as given. It is the
resource server's reference for what the payment buys. This scheme gives it no meaning, and every
`bytes32` value is valid. A resource server MAY derive it from an order, a quote or the request,
for example as a MAC under a key of its own, so that it can recognise its own salts later.

A resource server SHOULD issue a fresh intent salt for each purchase. Two payments that agree in
the salt and in every other commitment input have the same nonce, and only one of them can settle.

A client that has its own record of what it is paying for, such as an invoice or an order it
placed, SHOULD check that `extra.intentSalt` is the one it expects before signing, and refuse the
requirement if it is not.

A resource server that binds payments to requests MUST check, before it serves a request, that the
intent salt in `accepted` is one it issued for that request.

## Asset transfer methods

Both methods sign the same `ReceiveWithAuthorization` typed-data message and carry the result as
one hex `payload.signature`. They differ only in how the facilitator passes that signature to the
token through the forwarder.

#### `eip3009`

- `payload.signature` MUST be 65 bytes: `r` (32 bytes), `s` (32 bytes), then `v` (1 byte).
- The facilitator MUST pass those three values, unchanged, to the forwarder's `v, r, s` overload.
  Which values the token accepts is the token's decision.
- This method targets tokens that implement the standard ERC-3009 `v, r, s`
  `receiveWithAuthorization` entry point.
- A contract wallet that cannot produce a signature recoverable to `authorization.from` cannot use
  this method.

#### `eip3009-bytes`

- `payload.signature` is opaque non-empty bytes; no length is implied.
- The facilitator MUST pass it unchanged to the forwarder's `bytes signature` overload.
- This method targets tokens that implement the bytes-signature ERC-3009 extension and define how
  EOAs and contract wallets are validated, such as Circle `FiatTokenV2_2` deployments using
  `SignatureChecker`.

The facilitator MUST select the overload from `assetTransferMethod`, then verify that its
configured policy permits that method for `asset`. It MUST NOT infer the overload from signature
length: an ERC-1271 signature may itself be 65 bytes.

A resource server chooses a method the facilitator supports for the asset
([`/supported`](#supported)). It MAY offer both, as separate entries in `accepts` with their own
totals. A client then pays through the entry it can sign: a key can use either, and a contract
wallet needs `eip3009-bytes`.

## Payment payload

```jsonc
{
  "x402Version": 2,
  "accepted": { "scheme": "split", "...": "..." },
  "payload": {
    "signature": "0x...",
    "authorization": {
      "from": "0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7",
      "to": "0x4444444444444444444444444444444444444444",   // the forwarder
      "value": "5010000",
      "validAfter": "1700000000",
      "validBefore": "1700003600",
      "nonce": "0x5a19b4dded9ac5e9458684a0120a0f2f1a33d248526ad44ca33b8773b9d20984"
    }
  }
}
```

`authorization` has the fields of `exact`'s ERC-3009 authorization. The intent salt reaches the
commitment through the requirements, echoed in `accepted.extra.intentSalt`, and not through the
payload.

### Commitment

The nonce MUST be the EIP-712 hash of a `Split` message under the domain below. The type and the
domain are part of this scheme, and every forwarder uses them:

```
EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)
Split(address asset,address from,address payTo,uint256 amount,address feeRecipient,uint256 feeAmount,uint256 validAfter,uint256 validBefore,bytes32 intentSalt)
```

| Domain field | Value |
|---|---|
| `name` | `"ERC3009ForwarderSplit"` |
| `version` | `"1"` |
| `chainId` | The chain ID of the CAIP-2 `network` |
| `verifyingContract` | `extra.forwarder`, equal to `authorization.to` |

| `Split` field | Source |
|---|---|
| `asset`, `payTo`, `amount` | `PaymentRequirements` |
| `feeRecipient`, `feeAmount`, `intentSalt` | `PaymentRequirements.extra` |
| `from`, `validAfter`, `validBefore` | `payload.authorization` |

The requirements fix what is bought and the payer fixes who pays and when.

The field names are those of the wire format. `amount` is the total, and the merchant's share is
`amount − feeAmount`. The forwarder's own address is in the domain, which is what tells one
forwarder's commitments from another's.

`Split` is also the forwarder's struct ([Settlement](#settlement)). Every field is a static type,
so `hashStruct(split)` is `keccak256(abi.encode(SPLIT_TYPEHASH, split))`, and the nonce is
`keccak256("\x19\x01" ‖ domainSeparator ‖ hashStruct(split))`.

The nonce is derived, never trusted. A client MUST compute it itself from the values it intends to
pay, and MUST NOT sign a nonce supplied by another party or returned by a call. Every verifier and
the forwarder MUST recompute it. The values in the two examples above, with their placeholder
forwarder address, produce the nonce shown.

## Verification

A facilitator MUST reject the payment unless every condition below holds. It SHOULD check the
rules that need neither the clock nor the chain (1 to 3 and 5 to 10) first and in this order, and
report the first one that fails.

1. `PaymentRequirements.scheme` and `accepted.scheme` are both `split`; `accepted.network` and
   `accepted.asset` equal those of the requirements; the network is `eip155:<chainId>`.
2. The payload has `signature` and an `authorization` carrying `from`, `to`, `value`, `validAfter`,
   `validBefore` and `nonce`.
3. `extra` carries `name`, `version`, `feeRecipient`, `feeAmount`, `forwarder`, `intentSalt` and
   an `assetTransferMethod` this facilitator supports for `asset`. `extra.forwarder` is a forwarder
   this facilitator supports.
4. The forwarder has, on this chain, the runtime code this facilitator expects for it.
5. `authorization.to` equals `extra.forwarder`.
6. `payTo`, `from` and `asset` are non-zero; `asset` has code.
7. `feeAmount < amount`, and `authorization.value == amount`.
8. `extra.intentSalt` is a `bytes32` value.
9. The commitment recomputed per [Commitment](#commitment) equals `authorization.nonce`.
10. For `eip3009`, the signature is 65 bytes. For `eip3009-bytes`, the signature is non-empty.
11. `validAfter < now < validBefore`, with enough time left to submit settlement, and the validity
    window meets the `PaymentRequirements`. As in `exact`, an upper bound on `validBefore` is the
    facilitator's policy.
12. `authorizationState(from, nonce)` is unused and the payer's balance covers `value`.
13. This facilitator is willing to settle a payment with this `feeRecipient` and `feeAmount` (see
    below).
14. The facilitator successfully simulates the exact forwarder overload with the exact settlement
    arguments.

Rule 14 is mandatory for both methods, and it is the authoritative check of the signature: the
token decides which signatures it accepts. For `eip3009-bytes` that includes the token's
contract-wallet behaviour, which a generic offchain check cannot reproduce. A facilitator MAY also
check an `eip3009` signature offchain, against the token's EIP-712 domain and the
`ReceiveWithAuthorization` type, to reject a bad one sooner.

A forwarder accepts any `feeRecipient` and any `feeAmount`, including zero. Whether a payment is
worth submitting is therefore the submitter's own policy. A facilitator MAY decline a payment whose
fee recipient or fee amount it does not accept, at `/verify` or at settlement, and reports
`invalid_split_evm_fee_not_accepted`. Accepting a payment at `/verify` does not oblige it to
settle.

The facilitator builds the commitment from the resource server's `PaymentRequirements`, so the
intent salt it checks is the resource server's. It does not interpret the salt.

Rule 12 applies even when a [settled payment](#settled-payments) exists for the nonce: a payment
that has already settled is not verified again. Because the nonce commits to the intent salt, a
used nonce for a salt the resource server issued for one purchase means that purchase's
authorization has been used: it has settled, or the payer has cancelled it or spent the nonce on
another authorization. A resource server can take `invalid_split_evm_authorization_used` from
`/verify` as that answer; `/settle` tells settlement from cancellation and identifies the
transaction.

Verification MUST NOT mutate chain state. Settlement MUST repeat all state-sensitive verification,
because an authorization can be used, cancelled, expire, or lose sufficient balance after
`/verify`. At settlement, a used nonce is handled as in [Settled payments](#settled-payments),
even when the payment now fails another rule, such as an expired window.

## Settlement

A conformant forwarder exposes both `settle` overloads. Each takes the terms of the payment as one
struct:

```solidity
interface IERC3009ForwarderSplit {
    struct Split {
        address asset;
        address from;
        address payTo;
        uint256 amount;
        address feeRecipient;
        uint256 feeAmount;
        uint256 validAfter;
        uint256 validBefore;
        bytes32 intentSalt;
    }

    function settle(Split calldata split, uint8 v, bytes32 r, bytes32 s) external;

    function settle(Split calldata split, bytes calldata signature) external;

    event Settled(
        bytes32 indexed nonce,
        address indexed payTo,
        address indexed feeRecipient,
        address asset,
        address from,
        uint256 amount,
        uint256 feeAmount
    );
}
```

The ERC-165 identifier of this interface is `0xb9f7e022`, the XOR of the two `settle` selectors.
Any contract can report it, so a verifier MUST NOT take it as evidence that an address is a
conformant forwarder.

In `Settled`, `feeRecipient` is the address the fee was paid to and `feeAmount` the fee paid. The
fee recipient is the caller of `settle` when `split.feeRecipient` was the zero address. `nonce` is
indexed so that a settlement can be found by its commitment alone. The commitment already binds the
asset, the chain and the forwarder, so `asset` is not indexed.

An implementation MAY expose other functions. The reference forwarder has a public `computeNonce`
that returns the [commitment](#commitment) for the given inputs on the chain and forwarder it is
called on. It is not part of the interface.

The facilitator calls the overload selected by `assetTransferMethod`.

### Settled payments

A payment is settled when the chain holds a `Settled` log emitted by `extra.forwarder` with the
payment's nonce, whose amounts satisfy [invariant 4](#invariants), whoever submitted the
transaction. A conformant forwarder emits at most one such log for a nonce
([invariant 7](#invariants)).

ERC-3009 nonces are shared by every authorization function of the token and by
`cancelAuthorization`, so a used nonce, or an `AuthorizationUsed` event, does not show that the
payment was made. An unused nonce shows that it was not.

The facilitator MUST find that log before reporting successful settlement. When the nonce is used
at settlement, before broadcasting or because the facilitator's own transaction reverted, the
facilitator MUST look for the log. If it finds one, it reports successful settlement of that log.
If it finds none in the blocks it searches, it reports `invalid_split_evm_authorization_used`. If
it cannot complete the lookup, it reports `invalid_split_evm_settlement_unknown`. A successful
`SettleResponse` carries, in `transaction`, the hash of the transaction that emitted the log.

Settlement is idempotent. Every request to settle a payment whose `Settled` log the facilitator
finds gets the same successful response, which identifies the same log, whoever submitted the
transaction and however many times it is asked.

If the transaction is broadcast but its confirmation cannot be established, the facilitator MAY
return `settlement_pending` with the transaction hash. When the same payment is then settled again,
it SHOULD reconcile against the transaction it already broadcast instead of verifying and
broadcasting a second time.

## Forwarder

A forwarder is any contract that provides the interface in [Settlement](#settlement) and satisfies
the invariants below. A requirement names one by its address, in `extra.forwarder`.

### Invariants

These are requirements on the behaviour of `settle`. They say nothing about how a forwarder is
built. A conformant forwarder:

1. MUST provide both `settle` overloads given in [Settlement](#settlement), and MUST implement
   ERC-165, reporting support for `0x01ffc9a7` and for the forwarder interface identifier.
2. MUST compute the nonce as given in [Commitment](#commitment), from the arguments of `settle`,
   the chain and its own address.
3. MUST collect the payment only by calling the token's `receiveWithAuthorization`, in the form
   matching the `settle` overload, with itself as `to`, the computed nonce, and `value` equal to
   `amount`.
4. On success, MUST have paid out exactly `amount`, at most `feeAmount` of it to the fee
   recipient and the rest to `payTo`. It MUST emit `Settled` with that recipient, `amount` and the
   fee paid. The fee recipient is `feeRecipient`, or the caller of `settle` when `feeRecipient` is
   the zero address. If the check in invariant 7, the collection or either transfer fails, the
   whole call MUST revert.
5. MUST NOT reject a payment for a zero `feeAmount`, a zero `feeRecipient`, any value of
   `intentSalt`, or a `payTo` that is also the fee recipient. It MUST NOT make a transfer of a
   zero amount.
6. MUST NOT have an upgrade mechanism, a setting or a privileged caller that can change how the
   nonce is computed, how much is collected, which addresses are paid, or the least `payTo` is
   paid.
7. MUST revert, before collecting, when the token's `authorizationState(from, nonce)` reports the
   authorization as used or cancelled.

Invariant 7 makes a `Settled` log mean that the payment was collected. Some ERC-3009 tokens return
without reverting when `receiveWithAuthorization` is given an authorization that was already used
or cancelled. A forwarder that did not check would then pay out of any balance of the token it
held, and emit `Settled` again for a nonce that already has one.

Invariant 4 makes `feeAmount` a ceiling, and so the merchant's share, `amount − feeAmount`, a
floor: a forwarder may pass some or all of the fee to the merchant. The payer is charged exactly
`amount` either way (invariant 3). The reference implementation pays exactly the committed
amounts.

Fee-on-transfer and rebasing tokens are out of scope, because the arithmetic assumes the amount
received equals the amount authorized.

### Reference implementation

The reference implementation is proposed as the canonical forwarder.

| Item | Value |
|---|---|
| Address | To be determined |
| Runtime code hash | To be determined |
| Source | [mai-lam-labs/x402-payto-split](https://github.com/mai-lam-labs/x402-payto-split) |

The examples in this document use the placeholder address
`0x4444444444444444444444444444444444444444`.

It is deployed through the Arachnid deterministic deployment proxy
(`0x4e59b44847b379578588920cA78FbF26c0B4956C`) from bytecode without compiler metadata, so anyone
can deploy it on a compatible chain that carries the proxy, at the same address on each. It can be
used on a chain only where its exact runtime code exists at that address.

Anyone may call its `settle`. It has no owner and no upgrade path, pays exactly the committed
amounts, and refuses a call to `settle` made from inside another.

## `/supported`

A facilitator that supports the scheme MUST list it in the `kinds` array of its `/supported`
response. One entry of that array:

```json
{
  "x402Version": 2,
  "scheme": "split",
  "network": "eip155:8453",
  "extra": {
    "forwarder": "0x4444444444444444444444444444444444444444",
    "feeRecipient": "0x3333333333333333333333333333333333333333",
    "assets": {
      "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913": {
        "eip3009": { "flatFee": "10000", "bps": 0 },
        "eip3009-bytes": { "flatFee": "25000", "bps": 0 }
      }
    }
  }
}
```

`extra.forwarder` and `extra.assets` are required; an entry without them is malformed.

- `extra.forwarder` is the forwarder the facilitator settles through. A facilitator MUST NOT
  advertise the kind unless that address holds that forwarder's expected runtime code on this
  network. A resource server using this kind MUST copy it into its requirements.
- `extra.feeRecipient` is where the facilitator wants its fee paid on this network: an address, or
  the zero address for whoever submits the settlement. Absent means the zero address. A resource
  server chooses the fee recipient of its requirements. One that wants this facilitator to settle
  would normally use this value.
- `extra.assets` lists the tokens the facilitator settles and, for each, the asset transfer
  methods it accepts with a suggested fee schedule for each method. Keys are token addresses,
  compared without regard to case, and no two keys may be the same address. An asset or a method
  that is not
  listed is not supported, and a resource server using this kind MUST NOT issue a requirement for
  one.

### Suggested fee schedule

| Field | Type | Meaning |
|---|---|---|
| `flatFee` | uint256 decimal string | A fixed fee, in base units of the asset. Absent means `"0"` |
| `bps` | non-negative integer | A fee in hundredths of a percent of the price. Absent means `0` |
| `minFee` | uint256 decimal string | The least the fee can be, in base units of the asset. Absent means `"0"` |
| `maxFee` | uint256 decimal string | The most the suggested fee can be, in base units of the asset. Absent means no limit |

The price is the amount `payTo` is to receive. The suggested fee is

```
min(maxFee, max(minFee, flatFee + ceil(price × bps / 10000)))
```

computed in exact integer arithmetic, where `ceil` rounds a fraction of a base unit up. A resource
server that follows it sets `extra.feeAmount` to that fee and `amount` to the price plus the fee.

The schedule is a suggestion, not a commitment. It tells a resource server what the facilitator
expects to accept, so that the server can name a fee without asking the facilitator and without
reading the chain. The facilitator still decides at `/verify` and at settlement
([Verification](#verification), rule 13).

A resource server SHOULD refresh `/supported` regularly and MAY fetch it when it issues a
requirement.

## Error Codes

The scheme uses the standard x402 error codes plus the following.

| Error code | Meaning |
|---|---|
| `invalid_split_evm_scheme` | The scheme is not `split` |
| `invalid_split_evm_network_mismatch` | The payload's network or asset does not match the requirements |
| `invalid_split_evm_payload_format` | The payload lacks `signature` or an authorization field, or one is not of its type |
| `invalid_split_evm_extra` | `extra` lacks a required field or has a malformed one, `amount` is malformed, or `feeAmount` equals or exceeds `amount` |
| `invalid_split_evm_forwarder` | `extra.forwarder` is not a forwarder this facilitator supports, or its runtime code is not the expected code |
| `invalid_split_evm_recipient_mismatch` | `authorization.to` is not the forwarder |
| `invalid_split_evm_recipients` | `payTo` or `asset` is not an address, or `payTo`, `from` or `asset` fails verification rule 6 |
| `invalid_split_evm_amount_mismatch` | `authorization.value` does not equal `amount` |
| `invalid_split_evm_intent_salt` | `extra.intentSalt` is not a `bytes32` value |
| `invalid_split_evm_nonce_mismatch` | The recomputed commitment does not equal `authorization.nonce` |
| `invalid_split_evm_valid_after` | The authorization is not yet valid |
| `invalid_split_evm_valid_before` | The authorization has expired, leaves too little time to settle, or is valid for longer than this facilitator accepts |
| `invalid_split_evm_signature` | The signature is invalid for the selected method |
| `invalid_split_evm_unsupported_asset_transfer_method` | The asset, or the method for that asset, is not one this facilitator supports |
| `invalid_split_evm_fee_not_accepted` | The fee recipient or fee amount is not acceptable to this facilitator |
| `invalid_split_evm_authorization_used` | The authorization nonce is already used or cancelled and, at settlement, no matching `Settled` log was found |
| `invalid_split_evm_settlement_unknown` | At settlement, the facilitator could not complete the lookup for a matching `Settled` log |
| `invalid_split_evm_simulation_failed` | Simulation of the settlement call reverted |
| `invalid_split_evm_transaction_reverted` | The settlement transaction reverted and no matching `Settled` log was found, or it succeeded without one |

`insufficient_funds`, `invalid_network` and `settlement_pending` keep their standard names.

## Security Considerations

- **Authorization scope.** The payer signs a nonce binding the total, the fee, the merchant, the
  fee recipient, which may be whoever submits the settlement, and the resource server's intent
  salt. Only the forwarder can execute the authorization, and neither the facilitator nor the
  resource server can move the payer's funds other than as the payer signed.
- **Replay.** ERC-3009 nonces are single-use per `(from, nonce)`, and a conformant forwarder emits
  at most one `Settled` log for a nonce, so a payment settles at most once and every request to
  settle it gets the same answer. The commitment's EIP-712 domain includes the chain and the
  forwarder, so a signature is not valid on another chain or through another forwarder.
- **Request binding.** Until it settles, a payment pays for any request it is presented with, at
  any resource server that accepts its terms. A resource server binds it to one request by issuing
  a fresh intent salt for that request and checking the salt before serving
  ([Intent salt](#intent-salt)). A client that checks the salt against its own record of the
  purchase cannot be made to pay for a different one by a requirement altered in transit.
- **Duplicate delivery.** Settlement reports a settled payment as settled to every request, so it
  does not stop one payment being served twice. A resource server SHOULD claim each payment's nonce
  atomically, across every process that accepts payments for its `payTo`, before it executes the
  resource, and hold the claim until the settlement is confirmed. Where it issues one intent salt
  per purchase and reuses it when the client asks again, it can claim the salt instead, which also
  stops a second payment the client signed for the same purchase. What it does with a later
  presentation of the same payment, such as refusing it or returning the stored result, is its own
  policy.
- **Public payments.** Once a settlement is broadcast, the whole payment payload can be rebuilt from
  the transaction and the requirements. A resource server that returns a result again for a
  re-presented payment SHOULD therefore require something that is not on chain, such as the
  client's [`payment-identifier`](../../extensions/payment_identifier.md) `id`. It MAY commit to
  that `id` in the intent salt. For example, the client sends the same `id` with its first request
  in an
  [`Idempotency-Key`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)
  header, and the resource server sets the intent salt to a hash of the `id`, the method and the
  resource. The intent salt MUST NOT be the `id` itself, because the salt becomes public. Making
  the `id` hard to guess is the client's concern, as the extension's recommendation of a UUID v4
  reflects.
- **Named fee recipients.** If a resource server issues a second requirement for the same purchase
  with a different fee recipient, for example to settle through another facilitator, and gives it
  the same intent salt, the client signs a second payment and both can settle. The resource server
  reconciles them by the intent salt.
- **Settlement atomicity.** The payer's transfer and both legs happen in one call. If either leg
  fails, the whole transaction reverts and the authorization stays unused.
- **Forwarder trust.** The authorization lets the contract at `extra.forwarder` take the whole
  amount. Only a conformant forwarder is bound to divide it as the commitment says.
- **Token trust.** A malicious or incompatible token can misreport transfers, charge transfer fees
  or use unexpected signature semantics. Which assets a facilitator supports is its own policy.
- **Open settlement.** Where anyone may call `settle`, anyone who obtains a payload may settle it,
  before the resource is served if they choose. With a zero `feeRecipient` they are also paid the
  fee. The facilitator then reports the payment as settled by their transaction, and the payer's
  funds still go only where the payer's signature says.

## Version History

| Version | Date       | Changes       | Authors |
| ------- | ---------- | ------------- | ------- |
| v1.0    | 2026-11-29 | Initial draft | @HarryR |
| v1.1    | 2026-12-06 | Intent salt set by the resource server; idempotent settlement; forwarder invariant 7; `Settled` indexes the nonce | @HarryR |
