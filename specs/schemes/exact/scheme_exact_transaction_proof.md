# `exact` Asset Transfer Method: `transaction-proof`

## Summary

`transaction-proof` is a network-agnostic asset transfer method of the [`exact`](./scheme_exact.md) scheme. The client broadcasts an ordinary transfer itself, then presents its transaction identifier under one of three binding modes (`signature`, `commitment`, or `instrument`), optionally bound to the request. The facilitator submits nothing and pays no network fee: it observes the transaction onchain and records it as consumed.

The method belongs to the **client-submitted (payment proof)** family of `scheme_exact.md` and MUST use the `upfront` payment flow. It suits assets and networks without a transfer-with-authorization primitive, including native assets, and does not couple the payment to the payer account's sequential nonce.

The payer commits funds before the resource server is bound to anything. If settlement fails or the server never delivers, the payment stays at `payTo` and this specification defines no return path (unless an `instrument`-mode specification defines one). Clients SHOULD prefer an `authorization` method when a resource offers one, and SHOULD limit `transaction-proof` to resource servers they trust with the amount at stake.

This document defines everything common to all networks. A network adopts the method by defining the items in [Network Bindings](#network-bindings) in its own `scheme_exact_<network>.md`, as [`scheme_exact_evm.md`](./scheme_exact_evm.md#4-assettransfermethod-transaction-proof) does.

## Network Bindings

A network binding MUST define:

| Item | Definition |
|---|---|
| Canonical encodings | The canonical string form of `transactionId`, `payer`, `asset`, `payTo` (and `depositMemo`, if supported), used in binding objects and consumption keys. |
| Supported binding modes | Which subset of `signature`, `commitment`, and `instrument` the network supports. |
| Signature *(if `signature` supported)* | The primitive the payer uses to sign the binding bytes, and how the facilitator verifies it against `payer`. |
| Commitment carrier *(if `commitment` supported)* | How the 32-byte commitment is embedded in the transfer transaction (such as a native memo or calldata suffix), and how the facilitator extracts it. |
| Instrument identifier *(if `instrument` supported)* | Whether single-use `payTo` addresses alone are supported, or also a shared `payTo` paired with a native memo or destination tag (`extra.depositMemo`), and how the memo is extracted from the transaction. |
| Transfer identification | What constitutes a transfer of `asset` to `payTo` (and from `payer` in `signature` mode) within a transaction, whether native assets are supported, and how the debited account (`payer`) is identified for the receipt. |
| Finality | The observable event that makes a transaction final, and the block time used for the proof age. |
| Account requirements | Preconditions on the payer and `payTo` accounts. |

A network binding MUST NOT redefine the payload shapes, the binding objects, the settle ordering, the consumption key format, or the error codes.

## Payment Flow

1. The resource server returns `402` with an `accepts[]` entry carrying `extra.assetTransferMethod: "transaction-proof"`, `extra.paymentFlow: "upfront"`, and optionally `extra.bindingMode` (default `"signature"`).
2. The client validates the entry, including its `bindingMode` and request binding if present, broadcasts a transfer of at least `amount` of `asset` to `payTo` on `network` (including the commitment or `extra.depositMemo` if the mode requires it), and builds the mode's payload.
3. The client retries the request with the `PaymentPayload`.
4. The resource server calls `/settle` with its own `paymentRequirements`. It MUST NOT call `/verify` for this method.
5. The facilitator validates the proof, atomically records the consumption key, and returns the receipt.
6. The resource server executes the request only after `/settle` succeeds.

## `PaymentRequirements`

The method uses the standard fields and defines the `extra` fields below; a network binding MAY define additional `extra` fields:

| Field | Requirement |
|---|---|
| `extra.assetTransferMethod` | MUST be `"transaction-proof"`. |
| `extra.paymentFlow` | MUST be `"upfront"`. |
| `extra.bindingMode` | OPTIONAL, default `"signature"`. MUST be `"signature"`, `"commitment"`, or `"instrument"`, supported by the network binding and advertised by the facilitator. |
| `extra.depositMemo` | CONDITIONAL. Used in `instrument` mode when the network binding supports a native memo or destination tag. |
| `extra.requestBindingProfile`, `extra.requestBindingParams`, `extra.requestHash` | OPTIONAL, all three or none. The request binding, as [Request Hash](#request-hash) defines. |
| `maxTimeoutSeconds` | In `signature` and `commitment` modes, MUST mirror the facilitator's advertised `kinds[].extra["transaction-proof"].maxTimeoutSeconds`. See [Replay and Retention](#replay-and-retention). |

A facilitator advertises `transaction-proof` support on a network in `/supported`, under `kinds[].extra["transaction-proof"]`:

- `bindingModes` (required): non-empty array of supported mode names (such as `["signature"]` or `["signature", "commitment"]`). Resource servers choose `extra.bindingMode` from this list; the client MUST NOT choose or override it.
- `maxTimeoutSeconds` (required when `"signature"` or `"commitment"` is in `bindingModes`): positive integer setting the proof age bound for `network`, sized well above the facilitator's finality latency on that network.

Network bindings MAY define additional fields inside `kinds[].extra["transaction-proof"]`.

```json
{
  "x402Version": 2,
  "scheme": "exact",
  "network": "<network>",
  "extra": {
    "transaction-proof": {
      "bindingModes": ["signature"],
      "maxTimeoutSeconds": 300
    }
  }
}
```

## `PaymentPayload`

The `payload` shape depends on `accepted.extra.bindingMode` (default `"signature"`):

**`signature` mode:**

```json
{
  "transactionId": "<transaction identifier>",
  "payer": "<debited account>",
  "signature": "<payer signature over the binding bytes>"
}
```

**`commitment` mode:**

```json
{
  "transactionId": "<transaction identifier>",
  "secret": "<64 lowercase hex characters>"
}
```

**`instrument` mode:**

```json
{
  "transactionId": "<transaction identifier>"
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `transactionId` | string | All modes | Identifier of the transfer transaction on `accepted.network`, such as its hash, encoded as the network binding defines. |
| `payer` | string | `signature` only | The account the transfer debits. |
| `signature` | string | `signature` only | Signature by `payer` over the signature binding bytes, encoded as the network binding defines. |
| `secret` | string | `commitment` only | Client-chosen 32-byte random secret encoded as 64 lowercase hexadecimal characters (without `0x` prefix). |

The payload carries no type tag: `accepted.extra.assetTransferMethod` and `accepted.extra.bindingMode` select the method and mode, as for other `exact` methods.

## Binding Modes

A transaction identifier is public once broadcast. On its own it proves neither that the presenter paid nor what the payment was for. Every `transaction-proof` requirement MUST use one of the three modes below to authenticate the presenter and bind the transaction to the payment terms and, when the server binds it, to the request.

A value that is public once the transaction is broadcast, such as a plaintext server-issued nonce or memo alone, does not authenticate the presenter and MUST NOT be used as the sole binding in any mode.

### 1. `signature` (Default)

Usable with static `402` responses and a shared `payTo`. The debited account signs the binding bytes after broadcasting, proving both that the presenter controls the debited account and that the payment covers the terms.

The binding object is a JSON object with exactly these members, all strings:

| Member | Value |
|---|---|
| `domain` | `"x402:exact:transaction-proof:1"` |
| `network` | `network`, as a CAIP-2 identifier. |
| `asset` | `asset`, in canonical encoding. |
| `amount` | `amount`, as a decimal string of atomic units. |
| `payTo` | `payTo`, in canonical encoding. |
| `requestHash` | `extra.requestHash`, as 64 lowercase hexadecimal characters, or `""` when the requirements carry no request binding. |
| `transactionId` | `payload.transactionId`, in canonical encoding. |
| `payer` | `payload.payer`, in canonical encoding. |

The binding bytes are `UTF8(JCS(binding))`, using the [JSON Canonicalization Scheme (RFC 8785)](https://www.rfc-editor.org/rfc/rfc8785.html), with no byte-order mark or trailing newline. The payer signs these bytes with the network's signing primitive. `domain` and `network` make a signature unusable for another method, mode, or network.

The client builds the object from the entry it accepted. The facilitator MUST build it from `paymentRequirements`, never from the payment terms or request binding in `accepted`. Both convert values to canonical encodings before serialization, so case or formatting differences on the wire do not change the bytes. `maxTimeoutSeconds` and the other `extra` fields are not bound: they do not change what was paid, or for which request.

### 2. `commitment`

Usable with static `402` responses and a shared `payTo`. Requires only one wallet action (broadcasting the transfer) and works on networks whose accounts cannot produce off-chain signatures.

Before broadcasting, the client generates 32 cryptographically random bytes (`secretBytes`) and builds the commitment binding object, a JSON object with exactly these members, all strings:

| Member | Value |
|---|---|
| `domain` | `"x402:exact:transaction-proof:commit:1"` |
| `network` | `network`, as a CAIP-2 identifier. |
| `asset` | `asset`, in canonical encoding. |
| `amount` | `amount`, as a decimal string of atomic units. |
| `payTo` | `payTo`, in canonical encoding. |
| `requestHash` | `extra.requestHash`, as 64 lowercase hexadecimal characters, or `""` when the requirements carry no request binding. |

The 32-byte commitment is:

```text
commitment = SHA-256(UTF8(JCS(binding)) || secretBytes)
```

where `UTF8(JCS(binding))` uses RFC 8785 with no byte-order mark or trailing newline. The client embeds `commitment` in the transfer transaction using the network binding's commitment carrier, keeps `secretBytes` private until presentation, and submits `secretBytes` hex-encoded as `payload.secret`.

The facilitator MUST build `binding` from `paymentRequirements` (never from `accepted`), decode `payload.secret` to 32 raw bytes, compute `expectedCommitment = SHA-256(UTF8(JCS(binding)) || secretBytes)`, and verify that it equals the 32-byte commitment extracted from the onchain transaction.

### 3. `instrument`

Here, a *challenge* is a `402` response issued for a single request, whereas a *static* `402` is one served unchanged to every request. **A static `402` MUST NOT carry an allocated instrument; each challenge allocates its own.** (A static `402` MAY advertise `instrument` mode with an unresolved `payTo` when the instrument is allocated per request in a later step, such as a quote.) It suits challenges that allocate a single-use deposit instrument, such as deposit-address servers. The binding comes from the challenge, so the sender only broadcasts a plain transfer, which also admits custodial and exchange withdrawals.

Every challenge using `instrument` mode MUST satisfy both of the following:

1. **Single-use onchain instrument.** The challenge allocates a fresh, single-use `payTo` address, or (only where the network binding explicitly supports it) a shared `payTo` paired with a unique native destination tag or memo in `extra.depositMemo`. The instrument MUST NOT be reused across challenges.
2. **Off-chain presenter credential.** Because `payTo` (and any `depositMemo`) becomes public once broadcast, each challenge MUST also carry an unpredictable off-chain credential in `PaymentRequirements.extra`, issued by the facilitator or an issuer the facilitator trusts. The credential:
   - MUST NOT be placed onchain or included in `SettlementResponse` receipts;
   - MUST cryptographically bind the single-use instrument (`network`, `payTo`, and `extra.depositMemo` if present) to the payment terms (`asset`, `amount`, and `extra.requestHash` if present) and an expiry;
   - MUST be verified by the facilitator on `/settle` before accepting the proof.

A specification that uses `instrument` mode MUST specify how the single-use instrument is allocated, the format and verification of its off-chain credential, and how the resource server matches the resolved `accepted.payTo` (and `extra.depositMemo`, and `accepted.amount` if resolved by the challenge) on retry.

### Request Hash

Request binding is optional. Without it, a proof is valid for any request the resource server sells at the same `network`, `asset`, `amount` and `payTo` (in `signature` and `commitment` modes), so a payload that leaks before it is consumed can buy a different operation than the payer intended. With it, the proof buys only the bound request. Resource servers SHOULD bind the request when requests sold at the same terms differ in value to the payer, such as operations on a payer's account.

To bind the request, the resource server sets `extra.requestBindingProfile` (`"http:1"` or `"mcp:1"`), `extra.requestBindingParams` and `extra.requestHash`. The hash is `SHA-256(UTF8(JCS(request)))` as 64 lowercase hexadecimal characters, where `request` is the object of the selected profile. Its `domain` member is `"x402:exact:transaction-proof:"` followed by the profile name, such as `x402:exact:transaction-proof:http:1`. MCP `tools/call` MUST use `mcp:1`, including over an HTTP transport; other HTTP requests use `http:1`. Other transports need their own profile.

**`http:1`.** `extra.requestBindingParams` is `{ "headers": [...] }`. `request` has exactly these members:

| Member | Value |
|---|---|
| `domain` | As above. |
| `method` | The request method, as `@method` in [RFC 9421 §2.2](https://www.rfc-editor.org/rfc/rfc9421.html#section-2.2), case preserved. |
| `url` | The absolute `http` or `https` target URI, as `@target-uri`, with query and without fragment or user information. Percent escapes and query order are preserved. It MUST equal `resource.url` of the `402`. |
| `bodyHash` | SHA-256 of the content bytes after transfer decoding and before content decoding or parsing, as 64 lowercase hex characters. An absent body hashes the empty byte string. |
| `headers` | One `{ "name", "valueHash" }` object per name in `requestBindingParams.headers`, in that order. `valueHash` is SHA-256 of `0x01 \|\| ASCII(value)` for a present header, using the [RFC 9421 §2.1](https://www.rfc-editor.org/rfc/rfc9421.html#section-2.1) field value, and SHA-256 of the single byte `0x00` for an absent one. |

The server chooses the bound headers. The list MUST contain every header that can affect the purchased operation, content interpretation or account selection, as lowercase names in ascending byte order without duplicates, and MUST NOT contain `payment-signature`. An account selected only by a TLS client certificate is not representable and MUST be rejected.

**`mcp:1`.** `extra.requestBindingParams` is `{ "server": "<URI>", "metadata": [...] }`, where `server` identifies the MCP server as an absolute URI without user information or fragment, and `metadata` lists the `params._meta` names that affect the purchased operation or account selection, sorted and without duplicates, excluding `x402/payment` and `progressToken`. `request` has exactly these members:

| Member | Value |
|---|---|
| `domain` | As above. |
| `server` | `requestBindingParams.server`. |
| `method` | `"tools/call"`. |
| `name` | `params.name`, without normalization. |
| `arguments` | `params.arguments` before defaults or transformations, `{}` if omitted. It MUST be an object. |
| `metadata` | One `{ "name", "valueHash" }` object per name in `requestBindingParams.metadata`, in that order. `valueHash` is SHA-256 of `0x01 \|\| UTF8(JCS(value))` for a present member and SHA-256 of the single byte `0x00` for an absent one. |

The JSON-RPC `id`, payment metadata, progress token and transport framing are not bound.

For both profiles, the resource server derives the fields from the actual request and its own configuration, never from `accepted`, `PaymentPayload.resource` or the payload, and recomputes them on every paid retry. It MUST reject requests whose purchased operation, content interpretation or account selection depends on context the profile does not represent. When the requirements carry a request binding, the client MUST check `extra.requestHash` against the request it intends to make, using the server identity it trusts rather than the one in the challenge, before it broadcasts.

## Client

Before broadcasting, the client MUST validate `scheme`, `network`, `asset`, `amount`, `payTo`, `extra.assetTransferMethod`, `extra.paymentFlow`, `extra.bindingMode` (default `"signature"`), and the request binding if present, because the transfer cannot be undone. It MUST skip any entry whose `extra.bindingMode` it does not implement.

- In `signature` mode, the client MUST pay from the account that signs the binding object.
- In `commitment` mode, the client MUST generate a fresh 32-byte cryptographically random `secret` per broadcast, embed the commitment via the network binding's carrier, and retain `secret` until settlement completes.
- In `instrument` mode, the client MUST include `extra.depositMemo` when present and MUST echo `accepted` unchanged (including its off-chain credential) on retry.

After broadcasting, the client SHOULD present the payload once the transaction is included. On `settlement_pending` it SHOULD retry with the same payload until the transaction is final or the presentation window passes (the proof age bound in `signature` and `commitment` modes, or the credential expiry in `instrument` mode), and SHOULD NOT broadcast another payment for the same request while one is pending. `duplicate_settlement` is terminal for that transaction. If the client loses the response after `/settle` returns `success: true`, it can recover that response only if the resource server or facilitator supports the [`payment-identifier`](../../extensions/payment_identifier.md) extension, not by presenting the payload again.

## Resource Server

The resource server:

- MUST select `extra.bindingMode` only from modes supported by the network binding and advertised in its facilitator's `/supported` `kinds[].extra["transaction-proof"].bindingModes`.
- In `signature` and `commitment` modes, MUST set `maxTimeoutSeconds` to the facilitator's advertised `kinds[].extra["transaction-proof"].maxTimeoutSeconds`.
- MUST NOT serve an allocated instrument in a static `402` response.
- When it binds the request, MUST set the request binding `extra` fields from the actual request, as [Request Hash](#request-hash) defines.
- In `signature` mode, MUST use a `payTo` that receives `asset` only through this method, unless its facilitator prevents other methods' settlements to that `payTo` from being accepted here (see [Replay and Retention](#replay-and-retention)). A single-use `payTo` satisfies this automatically.
- MUST call `/settle` with its own `paymentRequirements`, never with `accepted`.
- MUST execute the request only after `/settle` returns `success: true`. On `settlement_pending` it MUST NOT execute the request, and returns the pending response so the client can retry.
- MUST use a single facilitator (or facilitators sharing one consumption store) per `payTo`; if using multiple independent facilitators, assign each its own `payTo` (see [Replay and Retention](#replay-and-retention)).

## Facilitator: `/settle`

The facilitator treats the payload and `accepted` as untrusted. It MUST run these checks in order, and MUST NOT record anything before step 5:

1. **Structure.** `paymentRequirements` and `accepted` both carry `scheme: "exact"`, `extra.assetTransferMethod: "transaction-proof"`, `extra.paymentFlow: "upfront"`, and the same resolved `extra.bindingMode` (default `"signature"` when omitted), which MUST be supported by the network binding and facilitator. `accepted.network` and `accepted.asset` equal those of `paymentRequirements` in canonical encoding; in `signature` and `commitment` modes, `accepted.amount` and `accepted.payTo` MUST also equal those of `paymentRequirements` in canonical encoding. The request binding `extra` fields are all absent or all present and well-formed in `paymentRequirements`, and equal those of `accepted`, including absence. The payload carries the fields required for the resolved `bindingMode` and is well-formed for the network. In `signature` and `commitment` modes, `paymentRequirements.maxTimeoutSeconds` equals the facilitator's advertised `maxTimeoutSeconds`.
2. **Pre-RPC binding check.** Runs before fetching the transaction:
   - **`signature`:** Build the signature binding object from `paymentRequirements` and verify `payload.signature` against `payload.payer`.
   - **`commitment`:** Build the commitment binding object from `paymentRequirements`, decode `payload.secret`, and compute `expectedCommitment = SHA-256(UTF8(JCS(binding)) || secretBytes)`.
   - **`instrument`:** Verify the off-chain credential in `accepted.extra` against `accepted.payTo` (and `accepted.extra.depositMemo` if present), `accepted.amount`, `paymentRequirements`, and its expiry.
3. **Transaction.** The transaction exists on `network` and succeeded. It contains a transfer of `asset` to `payTo` of at least `amount` (using `accepted.payTo`, `accepted.extra.depositMemo` if present, and `accepted.amount` in `instrument` mode), as the network binding identifies it.
   - In `signature` mode, the transfer's debited account MUST equal `payload.payer`.
   - In `commitment` mode, the transaction MUST carry a 32-byte commitment extracted via the network binding's carrier that equals `expectedCommitment`.
   - In `signature` and `commitment` modes, its block time is within the proof age bound.
4. **Finality.** If the transaction is included but not yet final, return `success: false` with `errorReason: "settlement_pending"`, `transaction` set to `payload.transactionId` and `network` set to `network`. Nothing is recorded, so a retry runs again from step 1.
5. **Claim.** Re-check that the proof age bound (`signature` and `commitment`) or credential expiry (`instrument`) still holds and atomically insert the consumption key, failing with `invalid_exact_transaction_proof_expired` or `invalid_exact_transaction_proof_credential` if the window has passed, or `duplicate_settlement` if the key already exists. Enforce the window atomically against the store's clock where supported; otherwise retain keys past the bound as required below.
6. **Respond.** Return the receipt.

The proof is not self-verifying: step 3 depends on reading the network. The claim is the final step and a single atomic insert, so no in-flight state exists and an attempt that terminates abnormally leaves nothing to release. Of two concurrent presentations with the same consumption key, exactly one succeeds.

On success, `transaction` is `payload.transactionId` and `payer` is the debited account (authenticated in `signature` mode; observed onchain in `commitment` and `instrument` modes). An `instrument`-mode specification that defines a further finality stage MAY define `SettlementResponse`'s `network` and `transaction` to identify that stage's settlement:

```json
{
  "success": true,
  "transaction": "<transactionId>",
  "network": "<network>",
  "payer": "<payer>"
}
```

## Replay and Retention

- **Consumption key.** Defined by the binding mode, with `network` as the CAIP-2 identifier and all other values in canonical encoding.
  - **`signature`:** `network + ":" + payload.transactionId + ":" + paymentRequirements.payTo + ":" + payload.payer`. A transaction pays for at most one request per `(payTo, payer)` pair, even if it contains several matching transfers between them. Transfers in the same transaction from different payers (such as bundled smart-account operations) or to different `payTo` accounts do not consume each other.
  - **`commitment`:** `network + ":" + payload.transactionId + ":" + paymentRequirements.payTo`. A transaction pays for at most one request per `payTo`, even if it contains several matching transfers to it.
  - **`instrument`:** `network + ":" + accepted.payTo`, followed by `":" + accepted.extra.depositMemo` when present. The instrument pays for at most one request, however many transactions pay it. A further transfer to a consumed instrument is overpayment (see [Amount](#amount)).
- **Store.** The consumption store MUST be restart-durable and support an atomic insert that fails if the key exists. All instances of a facilitator settling for the same `payTo` MUST share it. Because independent facilitators do not share a store, a resource server MUST assign a separate `payTo` to each independent facilitator. An in-memory store is not compliant: the network has no spent marker for a transaction identifier.
- **Proof age bound.** Applies in `signature` and `commitment` modes: a proof is presentable while `now <= blockTime + maxTimeoutSeconds + skew`, where `blockTime` is the time of the including block, `maxTimeoutSeconds` is the facilitator's advertised proof age bound for `network`, and `skew` is the facilitator's clock-skew allowance, defaulting to 60 seconds. In `instrument` mode, the off-chain credential's expiry bounds presentation instead.
- **Retention.** In `signature` and `commitment` modes, a facilitator configures `maxTimeoutSeconds` well above its finality latency on `network`, advertises it in `/supported`, MUST reject requirements with a different `maxTimeoutSeconds`, and MUST retain each consumed key until at least `blockTime + maxTimeoutSeconds + skew`, plus any margin needed for the step 5 claim-write timeout and clock skew between facilitator instances and the store if step 5 does not enforce the window against the store's clock. In `instrument` mode, a consumed key MUST be retained until at least the expiry of the instrument's off-chain credential plus `skew` (and the same step 5 margin if not enforced against the store's clock). After retention elapses, step 5 rejects every presentation, so dropping the key cannot make the proof presentable again.
- **Other methods.** In `signature` mode, a settlement made by another method, such as `eip3009` or `permit2`, can produce a transfer of `asset` from `payer` to `payTo` that this method's transfer check accepts. A facilitator that settles another method to a `payTo` it also serves under `signature` mode MUST prevent those settlements from being accepted here. It MUST do so either by rejecting transactions submitted by its own dedicated submission accounts with `duplicate_settlement` (retaining any retired submission account in the exclusion list for at least `maxTimeoutSeconds + skew`), or by inserting the consumption key of each settled transfer into the same store when submitting the transaction. Otherwise a payer could pay once by the other method and present the same transaction here for a second request. (`commitment` mode prevents this via the onchain commitment, and `instrument` mode prevents it via the single-use instrument.)

Replay of a proof can only cause duplicate delivery. It cannot move funds, because the facilitator submits nothing.

## Amount

The transfer to `payTo` MUST be at least `amount`. Overpayment is accepted and grants no additional resource or credit. A transfer below `amount` is rejected with `invalid_exact_transaction_proof_insufficient_amount`. In both cases the funds are at `payTo`: this specification defines no return path (unless an `instrument`-mode specification defines one), and clients MUST NOT assume one exists. Any refund is otherwise a separate arrangement with the resource server.

## Finality and Failure

The network binding defines the finality event. The facilitator owns the confirmation-depth policy and applies it in step 4.

A specification that uses `instrument` mode MAY define a further finality stage after step 4, such as crediting by the instrument's operator. Until it is reached, the facilitator returns `settlement_pending` and records nothing. The specification defines that stage's failures and any return path.

If the transaction fails onchain or is dropped before inclusion, no value reached `payTo` and the client MAY pay again with a new transaction. A transaction removed by a reorganization after the resource executed is a loss the facilitator's depth policy accepts.

## Error Codes

Facilitators MUST use these `errorReason` values. Network bindings reuse them and MUST NOT define network-prefixed equivalents.

| Code | Meaning |
|---|---|
| `invalid_exact_transaction_proof_payload` | A payload field is missing, unexpected for the binding mode, or malformed for the network. |
| `invalid_exact_transaction_proof_payment_flow` | `extra.paymentFlow` is missing or not `upfront`. |
| `invalid_exact_transaction_proof_binding_mode` | `extra.bindingMode` is unknown, unsupported by the network or facilitator, or differs between `paymentRequirements` and `accepted`. |
| `invalid_exact_transaction_proof_requirements_mismatch` | `accepted.network`, `asset`, or (in `signature` and `commitment` modes) `amount` or `payTo` differs from `paymentRequirements`. |
| `invalid_exact_transaction_proof_request_binding` | Only some of the request binding fields are present in `paymentRequirements`, one is malformed, or the profile is unsupported. |
| `invalid_exact_transaction_proof_request_mismatch` | `accepted.extra.requestHash`, `requestBindingProfile` or `requestBindingParams` differs from `paymentRequirements`, or is present in only one of them. |
| `invalid_exact_transaction_proof_max_timeout` | In `signature` and `commitment` modes, `maxTimeoutSeconds` does not match the facilitator's advertised `maxTimeoutSeconds`. |
| `invalid_exact_transaction_proof_signature` | In `signature` mode, `signature` does not verify for `payer` over the binding bytes. This includes a signature made over a different request hash. |
| `invalid_exact_transaction_proof_commitment` | In `commitment` mode, the transaction carries no commitment, or its commitment does not match `SHA-256(UTF8(JCS(binding)) \|\| secretBytes)`. |
| `invalid_exact_transaction_proof_credential` | In `instrument` mode, the off-chain credential is missing, expired, invalid, or does not bind the instrument and terms. |
| `invalid_exact_transaction_proof_transaction_not_found` | The transaction is unknown on `network`. The client MAY retry. |
| `invalid_exact_transaction_proof_transaction_failed` | The transaction failed onchain. |
| `invalid_exact_transaction_proof_transfer_mismatch` | The transaction contains no matching transfer of `asset` to `payTo` (from `payer` in `signature` mode, or with `depositMemo` in `instrument` mode). |
| `invalid_exact_transaction_proof_insufficient_amount` | The transfer to `payTo` is below `amount`. |
| `invalid_exact_transaction_proof_expired` | In `signature` and `commitment` modes, the block time is outside the proof age bound. |
| `duplicate_settlement` | The consumption key exists, the insert lost a concurrent race, or the transaction was submitted by the facilitator for another method. |
| `settlement_pending` | The transaction is included but not yet final (core §9). |

## Security Considerations

- **Payer pays first.** The client commits funds before the resource server is bound. A failure after a successful transfer, such as a store outage or a server that never calls `/settle`, leaves the client charged without the resource.
- **Presenter authentication.** Without presenter authentication, any observer of the network could claim a payment or call `/settle` first to lock out the real payer. All three binding modes prevent this: `signature` requires a signature from the debited account, `commitment` requires the off-chain preimage `secret` of the onchain hash commitment, and `instrument` requires an off-chain credential bound to a single-use instrument. A plaintext onchain nonce or memo alone does not suffice.
- **`payer` semantics across modes.** In `signature` mode, `payer` is cryptographically authenticated as controlling the debited account. In `commitment` and `instrument` modes, `payer` in `SettlementResponse` identifies the debited account observed onchain for reconciliation, not that the presenter holds its signing key.
- **Bearer payload.** Until consumed or expired, a complete payload (including `secret` in `commitment` mode, or `accepted`'s off-chain credential in `instrument` mode) is valid in anyone's hands, for its bound request or, without request binding, for any request at the same terms. Clients MUST send it only to the resource server, over a confidential, server-authenticated transport (such as HTTPS).
- **Custodial senders.** Exchange and custodial withdrawals cannot produce `signature` proofs or embed arbitrary `commitment` hashes, so only `instrument` mode can serve them, and only when the challenge allocates the single-use `payTo` (or a shared `payTo` with a native `depositMemo` where the network supports it) and its off-chain credential.
- **Shared `payTo`.** Under `signature` mode, a payer could present any other transfer it made to `payTo` within the proof age bound, including one already settled by another x402 method. The dedicated `payTo` rule in [Resource Server](#resource-server) and the other-methods rule in [Replay and Retention](#replay-and-retention) close this.
- **Reorganizations.** A transaction below a sufficient depth can be reverted after the resource executed. The depth policy is the facilitator's risk choice.
- **Facilitator exposure.** The facilitator signs and pays nothing. Its costs are signature or credential checks, RPC reads, and store writes. Facilitators SHOULD rate-limit presentations that fail at steps 2 and 3.

## References

- [`scheme_exact.md`](./scheme_exact.md): asset transfer method families
- [`scheme_exact_lnbtc.md`](./scheme_exact_lnbtc.md): client-submitted method with the same consumption store rules
- [x402 specification v2](../../x402-specification-v2.md)
- [JSON Canonicalization Scheme (RFC 8785)](https://www.rfc-editor.org/rfc/rfc8785.html)
- [CAIP-2](https://chainagnostic.org/CAIPs/caip-2)

## Version History

| Version | Date       | Changes                                  | Authors   |
| ------- | ---------- | ---------------------------------------- | --------- |
| v1.0    | 2026-12-01 | `transaction-proof` asset transfer method | @phdargen @alftom @IkerAlus |
| v0.1    | 2026-01-21 | Draft TXID payment payload ([#1004](https://github.com/x402-foundation/x402/pull/1004)) | @alftom   |
