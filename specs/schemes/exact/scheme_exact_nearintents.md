# `exact` Scheme for NEAR Intents

## Summary

The `exact` payment scheme for NEAR Intents uses the [NEAR Intents 1Click Swap API](https://docs.near-intents.org/integration/distribution-channels/1click-api/about-1click-api) as the settlement backend. A client pays a source asset on any [supported origin network](https://docs.near-intents.org/resources/chain-support). The resource server (merchant) receives an exact amount of a destination asset on any supported destination network. The NEAR Intents solver network executes the cross-chain swap in between.

The client pays with a plain transfer to a single-use deposit address and presents the transaction: the asset transfer method is [`transaction-proof`](./scheme_exact_transaction_proof.md) in `instrument` mode, with the `upfront` payment flow. 1Click then delivers to the merchant: the asset delivery method is `near-intents`. This specification defines what `instrument` mode leaves to it: the quote that allocates the deposit address, the deposit address's off-chain credential (`operationToken`), and delivery as a further finality stage. Origin networks are limited to those whose `transaction-proof` network binding supports `instrument` mode.

---

## Protocol Flow

```
┌────────┐          ┌───────────────┐          ┌────────────────┐       ┌──────────────┐
│ Client │          │Resource Server│          │  Facilitator   │       │ 1Click Swap  │
│(Buyer) │          │  (Merchant)   │          │(x402 + 1Click) │       │     API      │
└───┬────┘          └──────┬────────┘          └───────┬────────┘       └──────┬───────┘
    │                      │                           │                       │
    │  1. GET /resource    │                           │                       │
    │─────────────────────>│                           │                       │
    │                      │                           │                       │
    │  2. 402 Payment      │                           │                       │
    │     Required         │                           │                       │
    │  PAYMENT-REQUIRED:   │                           │                       │
    │  unquoted entries,   │                           │                       │
    │  one per origin      │                           │                       │
    │<─────────────────────│                           │                       │
    │                      │                           │                       │
    │  3. GET /resource    │                           │                       │
    │  PAYMENT-SIGNATURE:  │                           │                       │
    │  {type: quote,       │                           │                       │
    │   refundTo}          │                           │                       │
    │─────────────────────>│                           │                       │
    │                      │                           │                       │
    │                      │  4. POST /settle          │                       │
    │                      │──────────────────────────>│                       │
    │                      │                           │  5. POST /v0/quote    │
    │                      │                           │     (dry: false)      │
    │                      │                           │──────────────────────>│
    │                      │                           │  depositAddress,      │
    │                      │                           │  amountIn             │
    │                      │                           │<──────────────────────│
    │                      │                           │                       │
    │                      │  SettlementResponse:      │                       │
    │                      │  requirements_unresolved  │                       │
    │                      │  (quote, operationToken)  │                       │
    │                      │<──────────────────────────│                       │
    │                      │                           │                       │
    │  6. 402 Payment      │                           │                       │
    │     Required         │                           │                       │
    │  PAYMENT-REQUIRED:   │                           │                       │
    │  quoted entry        │                           │                       │
    │<─────────────────────│                           │                       │
    │                      │                           │                       │
    │  7. Client sends     │                           │                       │
    │     deposit TX on    │                           │                       │
    │     origin chain     │                           │                       │
    │     to payTo address │                           │                       │
    │  ════════════════════╪═══════════════════════════╪══(on-chain TX)════════│
    │                      │                           │                       │
    │  8. GET /resource    │                           │                       │
    │  PAYMENT-SIGNATURE:  │                           │                       │
    │  {transactionId}     │                           │                       │
    │─────────────────────>│                           │                       │
    │                      │                           │                       │
    │                      │  9. POST /settle          │                       │
    │                      │──────────────────────────>│                       │
    │                      │                           │ 10. POST              │
    │                      │                           │   /v0/deposit/submit  │
    │                      │                           │──────────────────────>│
    │                      │                           │      OK               │
    │                      │                           │<──────────────────────│
    │                      │                           │                       │
    │                      │                           │ 11. Poll GET          │
    │                      │                           │   /v0/status          │
    │                      │                           │──────────────────────>│
    │                      │                           │  SUCCESS, or refund   │
    │                      │                           │  to refundTo          │
    │                      │                           │<──────────────────────│
    │                      │                           │                       │
    │                      │  SettlementResponse       │                       │
    │                      │<──────────────────────────│                       │
    │                      │                           │                       │
    │                      │ 12. Execute route handler │                       │
    │                      │                           │                       │
    │  13. 200 OK          │                           │                       │
    │  + resource body     │                           │                       │
    │  + PAYMENT-RESPONSE  │                           │                       │
    │<─────────────────────│                           │                       │
```

### Step-by-step

1. **Client → Resource Server**: `GET /resource` without payment headers.
2. **Resource Server → Client**: `402 Payment Required` with one unquoted entry per origin in `PAYMENT-REQUIRED`. See [PaymentRequirements](#paymentrequirements-for-exact).
3. **Client → Resource Server**: retries with `PAYMENT-SIGNATURE` carrying a `quote` payload for the chosen entry.
4. **Resource Server → Facilitator `/settle`**: the facilitator mints the quote and returns it with `requirements_unresolved`. See [Quote](#quote-settle).
5. **Facilitator → 1Click API**: one `POST /v0/quote` (`dry: false`, `swapType: EXACT_OUTPUT`). It yields a single-use `depositAddress`, `amountIn` and `minAmountIn`.
6. **Resource Server → Client**: a second `402` with the quoted entry in `PAYMENT-REQUIRED`. A `quote` payload never unlocks the resource.
7. **Client deposits**: one transfer of at least `amount` of `asset` to `payTo` on `network` (with `extra.depositMemo` where required), early enough to confirm before `extra.refundDeadline`.
8. **Client → Resource Server**: retries with `PAYMENT-SIGNATURE` carrying the transfer payload: `accepted` is the quoted entry and the payload carries the deposit `transactionId`.
9. **Resource Server → Facilitator `/settle`**: called before the route handler. See [Settlement](#settlement-settle).
10. **Facilitator → 1Click API**: `POST /v0/deposit/submit` to accelerate detection (optional).
11. **Facilitator polls `GET /v0/status`** until the merchant is paid (`SUCCESS`) or the payment has failed.
12. **Resource Server** executes the route handler only after a successful `SettlementResponse`, once per operation.
13. **Resource Server → Client**: `200 OK` with the resource and `PAYMENT-RESPONSE`.

---

## PaymentRequirements for `exact`

Each origin has an **unquoted** entry, in the first 402, and a **quoted** entry, in the second 402. The first 402 MAY be static: it advertises `instrument` mode with `payTo` unresolved. The second 402 is the challenge that allocates the instrument (see [`transaction-proof`](./scheme_exact_transaction_proof.md#3-instrument)).

First `PaymentRequired`:

```jsonc
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Cross-chain premium market data access",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:42161",               // ORIGIN network: where the client pays
      "amount": "1005000",                     // indicative, e.g. from a cached dry quote
      "asset": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", // origin asset (USDC on Arbitrum)
      "payTo": "x402:unresolved",              // resolved by the quote
      "maxTimeoutSeconds": 300,                // deposit window to request
      "extra": {
        "assetTransferMethod": "transaction-proof",
        "bindingMode": "instrument",
        "assetDeliveryMethod": "near-intents",
        "paymentFlow": "upfront",
        "destination": {
          "network": "eip155:8453",
          "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC on Base
          "amount": "1000000",                 // exact amount the merchant receives
          "recipient": "0xMerchantOnBase"
        }
      }
    }
    // ... one entry per offered origin
  ]
}
```

Second `PaymentRequired`: the same `resource`, with the quoted entry in place of its unquoted entry. Other entries MAY remain; clients identify the quoted entry by `extra.operationToken`:

```jsonc
{
  "scheme": "exact",
  "network": "eip155:42161",
  "amount": "1005000",                     // quote.amountIn: the amount to deposit
  "asset": "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  "payTo": "0x76b4c56085ED136a8744D52bE956396624a730E8", // 1Click deposit address
  "maxTimeoutSeconds": 300,                // unchanged
  "extra": {
    "assetTransferMethod": "transaction-proof",
    "bindingMode": "instrument",
    "assetDeliveryMethod": "near-intents",
    "paymentFlow": "upfront",
    "destination": { /* unchanged */ },
    "refundDeadline": "2026-09-23T10:10:00Z", // deposit cutoff, see Timing
    "operationToken": "k1.1790244600.Da1hrEbt50TdIbfZb5EhYU9CnB120jf-cs0d189lrvQ"
  }
}
```

### Mapping to Standard x402 Fields

| x402 Field | Unquoted entry | Quoted entry |
|---|---|---|
| `scheme` | Always `"exact"`. | Always `"exact"`. |
| `network` | CAIP-2 of the **origin** network: where the client pays and where the proof is anchored. | Unchanged. |
| `amount` | Indicative amount of `asset` to deposit, in base units, e.g., from a cached `dry: true` quote. Not binding: the quote resolves it. | `quote.amountIn`: the amount the client MUST deposit, in base units of `asset`. Includes the slippage buffer and fees. |
| `asset` | The origin asset, in the identifier used by that network's own x402 scheme. Otherwise it is the network's canonical identifier. | Unchanged. |
| `payTo` | `"x402:unresolved"`: resolved by the quote. It is not an address on any network, so the entry cannot be paid. | `quote.depositAddress`: the single-use deposit address. With `network` and `depositMemo`, the instrument. |
| `maxTimeoutSeconds` | Deposit window the facilitator requests from 1Click. | Unchanged. The deposit cutoff is `extra.refundDeadline`. See [Timing](#timing). |

### Extra Field Descriptions

| Field | Type | Required | Description |
|---|---|---|---|
| `assetTransferMethod` | string | Yes | Always `"transaction-proof"`. See [`transaction-proof`](./scheme_exact_transaction_proof.md). |
| `bindingMode` | string | Yes | Always `"instrument"`: the deposit address is the single-use instrument, and `operationToken` is its off-chain credential. |
| `assetDeliveryMethod` | string | Yes | Always `"near-intents"`: 1Click delivers `destination` to the merchant. See [Delivery Method](#delivery-method). |
| `paymentFlow` | string | Yes | Always `"upfront"`. |
| `destination.network` | string | Yes | CAIP-2 of the network the merchant receives on. |
| `destination.asset` | string | Yes | Asset the merchant receives, in the identifier used by that network's own x402 scheme. |
| `destination.amount` | string | Yes | Exact amount the merchant receives, in base units. |
| `destination.recipient` | string | Yes | Merchant address on `destination.network`. |
| `operationToken` | string | Quoted entry | The instrument's off-chain credential, issued by the facilitator. Authorizes redemption of this quote. See [Operation Token](#operation-token). |
| `refundDeadline` | string | Quoted entry | ISO 8601 time. The refund deadline the facilitator sent in the quote request: a deposit not swapped by then is refunded. See [Timing](#timing). |
| `depositMemo` | string | Conditional | Quoted entry only, when 1Click requires a memo for the origin network (e.g., Stellar) and its `transaction-proof` binding supports one. Part of the instrument. |

### Delivery Method

With `assetDeliveryMethod: "near-intents"`, 1Click delivers `extra.destination` to the merchant after the client's transfer:

- **Capability**: clients MUST skip `accepts[]` entries whose `assetDeliveryMethod` they do not implement. A facilitator advertises `near-intents` delivery from an origin network in `/supported`, under `kinds[].extra["near-intents"]`, and `"instrument"` in `kinds[].extra["transaction-proof"].bindingModes`.
- **Finality**: delivery to the merchant (`SUCCESS`) is a further finality stage after the origin transaction is final. A facilitator MUST NOT settle on origin finality alone. See [Settlement](#settlement-settle).
- **Pending**: before delivery or a terminal failure, settlement returns `settlement_pending`, with the deposit `transactionId` as `transaction`. See [Settlement](#settlement-settle).
- **Return path**: on a terminal failure, 1Click refunds `refundTo` or holds the deposit. See [Refunds](#refunds).
- **Receipts**: on success, `network`, `transaction` and `amount` identify the client's deposit on the origin network, as in other `transaction-proof` receipts. Delivery details are in `extra`.

A `/supported` `kinds[]` entry for an origin network:

```json
{
  "x402Version": 2,
  "scheme": "exact",
  "network": "eip155:42161",
  "extra": {
    "transaction-proof": { "bindingModes": ["instrument"] },
    "near-intents": {
      "slippageTolerance": { "min": 10, "max": 300, "default": 50 }
    }
  }
}
```

---

## PaymentPayload `payload` Field

There are two payloads. The quote payload has `payload.type: "quote"`. The transfer payload is the `transaction-proof` payload for `instrument` mode and has no type tag. Both MUST carry `resource`.

### Quote payload

`accepted` is the unquoted entry.

```jsonc
{
  "x402Version": 2,
  "resource": { "url": "https://api.example.com/premium-data" },
  "accepted": { /* unquoted entry */ },
  "payload": {
    "type": "quote",
    "refundTo": "0x2527D02599Ba641c19Fea793Cd0f9A6e8457c317",
    "slippageTolerance": 50                // optional, basis points
  }
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `payload.type` | string | Yes | Always `"quote"`. |
| `payload.refundTo` | string | Yes | Client address on `accepted.network`. It receives every refund and the unused slippage buffer. MUST be valid on that network. |
| `payload.slippageTolerance` | number | No | In basis points. See [Slippage](#slippage). |

### Transfer payload

`accepted` is the quoted entry, as received in the second 402. It carries the instrument the client paid (`payTo`, `extra.depositMemo`), the quoted `amount` and the `extra.operationToken`, which proves the presenter received this quote.

```jsonc
{
  "x402Version": 2,
  "resource": { "url": "https://api.example.com/premium-data" },
  "accepted": { /* quoted entry */ },
  "payload": {
    "transactionId": "0x9bcff372aee89b648c922b850573b22387c31d693079f5e37cd255814e2d615a"
  }
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `payload.transactionId` | string | Yes | The client's deposit transaction on `accepted.network`, encoded as the network binding defines. |

---

## Resource Server Behavior

- Reject a payload whose `resource.url` is not the resource advertised for this request.
- `quote` payloads MUST be rate-limited per client (e.g., by authentication or IP): each one allocates a live deposit address.
- Call `/settle` for both payloads, with `paymentRequirements` set to the server's own unquoted near-intents entry for `accepted.network` and `accepted.asset`, never with `accepted`. `/verify` is not used. Destination terms MUST come from the server's own configuration.
- The unquoted `amount` MAY change between responses. Do not reject a payload because the echoed value differs from the current one.
- On a `quote` payload, `/settle` returns `requirements_unresolved`. Return a second 402 whose quoted entry is the server's unquoted entry with the quote from `SettlementResponse.extra` applied: `depositAddress` becomes `payTo`, `amountIn` becomes `amount`, and `refundDeadline` and `operationToken` (plus `depositMemo` where present) go into `extra`. All other fields stay as they are, including `maxTimeoutSeconds` and any request binding fields. This response is not a receipt: do not return it in `PAYMENT-RESPONSE`, and do not execute the route handler.
- Keep no record of quoted operations. The token binds the quoted `payTo`, `depositMemo` and `amount` to the resource and the destination terms, and the facilitator verifies it at settlement. This is how the server matches the resolved values on retry: a quoted entry minted for another resource or other terms fails. A server that changes its destination terms SHOULD keep settling with the previous terms, when `accepted.extra.destination` equals them, until the tokens issued under them expire.
- On a transfer payload, call `/settle` before the route handler, and execute the handler only after `success: true`. The facilitator's claim allows one success per instrument, so the server needs no executed marker of its own. On `settlement_pending`, return the pending receipt without executing the handler.

---

## Facilitator Behavior

`/settle` handles both payloads. A payload with `type: "quote"` mints a quote. Any other payload is a `transaction-proof` payload.

### Quote (`/settle`)

`/settle` with a `quote` payload mints a quote. It allocates a deposit address and moves no funds.

1. **Structure**: `paymentRequirements` and `accepted` both carry `scheme: "exact"`, `extra.assetTransferMethod: "transaction-proof"`, `extra.bindingMode: "instrument"`, `extra.assetDeliveryMethod: "near-intents"` and `extra.paymentFlow: "upfront"`, and the same `network`, `asset` and request binding fields, if any. `payload.type` is `quote`, `resource.url` is present, and `payload.refundTo` is a valid address on `accepted.network`. Otherwise the facilitator returns `invalid_exact_near_intents_quote_request`.
2. **Rate limit**: facilitators MUST rate-limit quote payloads per resource server. Each quote payload mints a new quote: a facilitator MUST NOT return an issued `operationToken` to another request.
3. **Quote**: `POST {apiBaseUrl}/v0/quote`, with origin and destination mapped to 1Click identifiers via `GET /v0/tokens`:
   - `dry: false`, `swapType: EXACT_OUTPUT`, `depositType: ORIGIN_CHAIN`, `depositMode: MEMO` for origin networks that require a memo (otherwise `SIMPLE`).
   - `amount` = `destination.amount`, `recipient` = `destination.recipient`, `recipientType: DESTINATION_CHAIN`.
   - `refundTo` = `payload.refundTo`, `refundType: ORIGIN_CHAIN`.
   - `slippageTolerance` per [Slippage](#slippage). `appFees` and `referral` per [Fees](#fees).
   - `deadline` = now + `paymentRequirements.maxTimeoutSeconds`. This is the refund deadline.

   Destination terms come from `paymentRequirements`. Only `refundTo` and `slippageTolerance` come from the payload.
4. **Respond**: `success: false` with `errorReason: "requirements_unresolved"`, and the quote and a new `operationToken` in `extra`. The payment has not started: the result is not terminal and is not a receipt.

```jsonc
{
  "success": false,
  "errorReason": "requirements_unresolved",
  "network": "eip155:42161",
  "transaction": "",
  "extra": {
    "depositAddress": "0x76b4c56085ED136a8744D52bE956396624a730E8",
    "amountIn": "1005000",
    "refundDeadline": "2026-09-23T10:10:00Z",   // the deadline sent in the quote request
    "operationToken": "k1.1790244600.Da1hrEbt50TdIbfZb5EhYU9CnB120jf-cs0d189lrvQ"
    // + depositMemo where the origin network requires one
  }
}
```

If 1Click returns no quote, the facilitator returns `success: false` with `invalid_exact_near_intents_quote_unavailable` and `transaction: ""`.

### Operation Token

`operationToken` is the off-chain credential of `instrument` mode. It is `<keyId>.<expiry>.<mac>`:

| Part | Description |
|---|---|
| `keyId` | Identifies the facilitator key. |
| `expiry` | Unix time in seconds: the refund deadline plus a grace window of at least 24 hours. |
| `mac` | Unpadded base64url of `HMAC-SHA256(key, UTF8(JCS(binding)))`, using the [JSON Canonicalization Scheme (RFC 8785)](https://www.rfc-editor.org/rfc/rfc8785.html). |

`binding` is a JSON object with exactly these members:

| Member | Value |
|---|---|
| `domain` | `"x402:exact:near-intents:operation-token:1"` |
| `network` | The quoted entry's `network`. |
| `payTo` | The quoted entry's `payTo`: the deposit address. |
| `depositMemo` | The quoted entry's `extra.depositMemo`, or `""`. |
| `asset` | The quoted entry's `asset`. |
| `amount` | The quoted entry's `amount`. |
| `requestHash` | `extra.requestHash`, or `""` when the requirements carry no request binding. |
| `resource` | `resource.url`. |
| `destination` | `paymentRequirements.extra.destination`, as an object. |
| `expiry` | `expiry`, as a decimal string. |

- `network`, `payTo`, `depositMemo` and `asset` use the canonical encodings of the origin network's `transaction-proof` binding.
- At settlement the facilitator verifies the token. It rejects it with `invalid_exact_transaction_proof_credential` unless:
  - `keyId` is known;
  - `now <= expiry`, checked again at the claim;
  - `mac` equals, in a constant-time comparison, the HMAC of `binding` built from `accepted.payTo`, `accepted.extra.depositMemo`, `accepted.amount`, `resource.url`, the token's `expiry` and, for the other members, `paymentRequirements`.
- The token needs no storage.
- A facilitator MUST keep a key while any token issued with it is unexpired.
- Only the issuing facilitator, or one that shares its keys and consumption store, can redeem a token.
- The token is opaque to clients and resource servers. It is transmitted only in the quote response, the quoted entry and the transfer payload's `accepted`. It MUST NOT appear on chain or in receipts.

### Settlement (`/settle`)

A transfer payload settles as [`transaction-proof`](./scheme_exact_transaction_proof.md#facilitator-settle) defines for `instrument` mode, inside `/settle` and before the resource executes, with these additions:

- **Structure** (step 1): `paymentRequirements.extra.assetDeliveryMethod` and `accepted.extra.assetDeliveryMethod` are both `near-intents`, and `resource.url` is present.
- **Credential** (step 2): the credential is `accepted.extra.operationToken`, verified as in [Operation Token](#operation-token).
- **Delivery**: a further finality stage between finality on the origin network (step 4) and the claim (step 5), below.

The consumption key is the instrument's: `<network>:<payTo>[:<depositMemo>]`, taken from `accepted`. It identifies the operation: one quote and its payment.

**Delivery stage.** The facilitator optionally notifies 1Click (`POST /v0/deposit/submit`), then reads `GET /v0/status?depositAddress=<accepted.payTo>[&depositMemo=<accepted.extra.depositMemo>]`:

- The `recipient`, destination asset and `amount` of `quoteResponse.quoteRequest` MUST match `paymentRequirements.extra.destination`, mapped as at quote time. Otherwise the facilitator returns `invalid_exact_near_intents_quote_mismatch`.
- `KNOWN_DEPOSIT_TX`, `PENDING_DEPOSIT`, `PROCESSING` and `INCOMPLETE_DEPOSIT` are not final: the facilitator returns `settlement_pending`.
- `REFUNDED`, `FAILED` and `KYT_BLOCKED` are terminal failures: the facilitator returns `invalid_exact_near_intents_payment_failed`, with the status in `extra.status` (see [Refunds](#refunds)).
- `SUCCESS` means the merchant received `destination.amount`. A later refund of unused value does not change that. The facilitator goes on to the claim.

Nothing is recorded before the claim. A pending or failed settlement leaves no state, and a later presentation runs again from step 1. The claim checks `now <= expiry` again, then atomically inserts the consumption key. If the key exists, the facilitator returns `duplicate_settlement`. Of two concurrent presentations, exactly one succeeds.

**Not yet final:** `settlement_pending` carries `transaction` = `payload.transactionId` and `network` = `accepted.network`. A facilitator MAY poll within one `/settle` call, up to its settlement window, before returning it. The client retries with the same quoted entry until the token's `expiry`, and MUST NOT fund a new quote while this operation is pending.

**On success** — `network`, `transaction` and `amount` identify the client's deposit on the origin network. `extra` describes the delivery, with `destinationTxHash` when 1Click reports one:
```jsonc
{
  "success": true,
  "network": "eip155:42161",
  "transaction": "<payload.transactionId>",
  "payer": "<account debited on the origin network>",
  "amount": "1005000",                     // accepted.amount
  "extra": {
    "destinationNetwork": "eip155:8453",
    "destinationTxHash": "<delivery tx hash on the destination network>",
    "destinationAmount": "1000000"         // destination.amount
  }
}
```

**On failure** — nothing was delivered. `extra.status` is the terminal status (see [Refunds](#refunds)):
```jsonc
{
  "success": false,
  "errorReason": "invalid_exact_near_intents_payment_failed",
  "network": "eip155:42161",
  "transaction": "",
  "extra": {
    "status": "REFUNDED",
    "refundTo": "0x2527D02599Ba641c19Fea793Cd0f9A6e8457c317"
  }
}
```

**Not yet final**:
```jsonc
{
  "success": false,
  "errorReason": "settlement_pending",
  "network": "eip155:42161",
  "transaction": "<payload.transactionId>",
  "extra": { "status": "PROCESSING" }
}
```

Returned in `PAYMENT-RESPONSE`. Under `upfront` the receipt is returned even when the route handler fails. Receipts MUST NOT include the `operationToken`.

### Refunds

1Click returns funds directly to the client's `refundTo` on the origin network (`refundType: ORIGIN_CHAIN`). No facilitator holds client funds or forwards refunds.

- `REFUNDED`: the deposit was returned, net of 1Click's `refundFee`.
- `FAILED`: neither the delivery nor the refund completed. The deposit is not returned automatically.
- `KYT_BLOCKED`: the deposit was blocked by compliance screening and is held. It is not returned automatically.
- A deposit after the refund deadline is refunded, not swapped.
- Any value the swap does not consume returns to `refundTo`, including the unused slippage buffer. See [Amount Validation](#amount-validation).

### Retention

The facilitator stores only the consumption key of each redeemed instrument, inserted at the claim. It keeps each key as long as [`transaction-proof`](./scheme_exact_transaction_proof.md#replay-and-retention) requires for `instrument` mode, with the token's `expiry` as the credential's expiry. After that, step 2 and the claim both reject the token, so a dropped key cannot be replayed.

---

## Additional Considerations

### Replay Prevention

- An instrument pays for one request. A later presentation, with any transaction that pays it, receives `duplicate_settlement`. This means the instrument was already redeemed, not that the payment failed. A client can recover a lost response only if the resource server or facilitator supports the [`payment-identifier`](../../extensions/payment_identifier.md) extension.
- The token binds the instrument, the quoted amount, the resource, the destination terms and an expiry. A deposit cannot be redeemed at another resource or merchant, or after `expiry`.
- The token is a bearer credential: whoever holds it can redeem the operation. It is only returned to the request that minted the quote, so an observer of the origin network cannot redeem a deposit.

### Amount Validation

The client sends `amount` (`quote.amountIn`) in one transaction. It includes the slippage buffer and fees. A transfer below `amount` is rejected with `invalid_exact_transaction_proof_insufficient_amount`, even when 1Click still executes the swap. A deposit below `quote.minAmountIn` is refunded at the refund deadline. Any value the swap does not use, including the unused buffer and any overpayment, returns to `refundTo`. The merchant receives exactly `destination.amount` in every executed case.

### Slippage

Slippage is the client's choice. With `EXACT_OUTPUT` the merchant always receives `destination.amount`, and the unused buffer returns to `refundTo`. The tolerance only trades how much the client sends up front against the chance of a failed swap.

The facilitator publishes its permitted range and default in `/supported`, as `kinds[].extra["near-intents"].slippageTolerance` (`min`, `max` and `default`, in basis points). It clamps the client's `slippageTolerance` into the range, and applies the default when the value is omitted.

### Fees

`appFees` and `referral` are 1Click quote parameters. The facilitator sets them from its own configuration at quote time. 1Click takes `appFees` from the input, so they are included in `amountIn` and visible to the client in the quoted `amount`.

### Timing

- The refund deadline is the `deadline` the facilitator sends in the quote request. 1Click refunds a deposit it has not swapped by then.
- The quoted entry carries the refund deadline as `extra.refundDeadline` and keeps `maxTimeoutSeconds` unchanged. The client MUST deposit early enough for the deposit to confirm on the origin network before `refundDeadline`.
- The `deadline` in 1Click's quote response is a later time, when the deposit address becomes inactive and funds may be lost. It MUST NOT be used for `refundDeadline` or `maxTimeoutSeconds`.
- `maxTimeoutSeconds` SHOULD be calibrated per origin network (minutes for EVM and Solana origins, substantially longer for Bitcoin).
- The token's `expiry` bounds presentation, as `transaction-proof` defines for `instrument` mode. It is at least 24 hours after the refund deadline, to cover delivery and `settlement_pending` retries.

### Client Obligations

- Apply your spending limits to the quoted `amount` before depositing. The unquoted `amount` is indicative.
- Persist the quoted entry before depositing and the `transactionId` after. Loss of its `operationToken` leaves a delivered payment unredeemable.
- Present the same quoted entry on every retry, with a deposit transaction of the operation; a replacement transaction is allowed. MUST NOT fund a new quote while an operation is pending.
- Use a `refundTo` you control on the origin network.

### Deposit Address Authenticity

- The facilitator MUST only serve deposit addresses obtained from authenticated 1Click calls, and SHOULD verify the quote `signature`.
- No interdiction point exists after a deposit lands. Merchant and resource screening is possible before the quote. Payer screening is not, since the payer is unknown until the deposit exists.
- Clients paying first bear the risk of a malicious resource server, as with any payment gateway.

---

## Error Codes

The transfer leg uses the [`transaction-proof` error codes](./scheme_exact_transaction_proof.md#error-codes). In particular, an invalid or expired `operationToken` is `invalid_exact_transaction_proof_credential`, and a redeemed instrument is `duplicate_settlement`. Not-yet-final settlements use the core `settlement_pending` error reason (section 9 of the core specification). A minted quote uses `requirements_unresolved`, which is also not terminal. Scheme-specific codes:

| Code | Description |
|---|---|
| `invalid_exact_near_intents_quote_request` | A `quote` payload fails the structure check: the methods, `network`, `asset` or request binding fields differ between `accepted` and `paymentRequirements`, `resource.url` is missing, or `refundTo` is not a valid address on `accepted.network`. |
| `invalid_exact_near_intents_quote_unavailable` | 1Click returned no quote for the requested entry. |
| `invalid_exact_near_intents_quote_mismatch` | 1Click's `quoteRequest` does not match the server's destination terms. |
| `invalid_exact_near_intents_payment_failed` | No delivery. `extra.status` tells whether the deposit was returned (see [Refunds](#refunds)). |

---

## References
- [`scheme_exact.md`](./scheme_exact.md)
- [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md)
- [x402 specification v2](../../x402-specification-v2.md)
- [1Click API Reference](https://docs.near-intents.org/api-reference/oneclick/request-a-swap-quote)
- [1Click Swap Types](https://docs.near-intents.org/integration/distribution-channels/1click-api/swap-types)
- [NEAR Intents Supported Chains](https://docs.near-intents.org/resources/chain-support)

## Appendix

### 1Click API Endpoint Mapping

| x402 Operation | 1Click API Endpoint | When Called |
|---|---|---|
| Indicative amount | `POST /v0/quote` (`dry: true`) | Cached across requests |
| Quote | `POST /v0/quote` (`dry: false`) | `/settle`, once per `quote` payload |
| Asset mapping | `GET /v0/tokens` | Resolve (`network`, `asset`) to a 1Click `assetId` |
| Deposit notification | `POST /v0/deposit/submit` | `/settle`, optional |
| Status | `GET /v0/status` | `/settle` |

### Trust Model

| Relationship | Trust Required | Comparable To |
|---|---|---|
| Client → deposit address | The backend delivers to the merchant or refunds the client's `refundTo` | Paying a payment processor |
| Resource server → Facilitator | Standard x402 trust model | Other `exact` methods |

Settlement is not trustless. Between deposit and delivery the funds are held by the settlement backend, which enforces the deposit-address-to-recipient binding.
