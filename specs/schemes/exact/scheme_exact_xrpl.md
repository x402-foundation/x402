# Exact Payment Scheme for XRP Ledger (XRPL) (`exact`)

This document specifies the `exact` payment scheme for the x402 protocol v2 on the XRP Ledger.

This scheme facilitates payments of a specific amount of XRP or an issued currency (IOU) on the XRP Ledger using a payer-signed `Payment` transaction.

## Scheme Name

`exact`

## Payment Model

| Aspect                    | Description                                                                  |
| ------------------------- | ---------------------------------------------------------------------------- |
| **Payment authorization** | The payer signs a standard XRPL `Payment` transaction                        |
| **Settlement**            | The facilitator submits the signed transaction to XRPL                       |
| **Fee payer**             | The payer pays the XRPL transaction fee embedded in the signed transaction   |

XRPL charges the transaction fee to the transaction `Account`. This exact scheme therefore does not support facilitator-sponsored network fees for the signed `Payment` transaction. Supporting fee sponsorship would require a different payment model, not only a facilitator implementation change.

`PaymentRequirements.extra.areFeesSponsored` MUST be present and MUST be `false`.

## Asset Transfer Methods

An XRPL `Payment` can be sequenced by the payer account's normal `Sequence` number or by a pre-created XRPL Ticket (`TicketSequence`). This scheme supports both, selected via `extra.assetTransferMethod`:

| AssetTransferMethod  | Use Case                                                            | Recommendation                                               | Usage Semantics                                  |
| :------------------- | :------------------------------------------------------------------ | :----------------------------------------------------------- | :------------------------------------------------ |
| **`sequence`**       | Micropayments, low-balance wallets, resources that settle promptly | **Default** (no ticket reserve, no preflight transaction)    | One pending payment per payer account            |
| **`ticketSequence`** | Long-running resource handlers, concurrent pending payments        | **Strictest settlement safety** (requires ticket inventory)  | Multiple concurrent pending payments per account |

If no `assetTransferMethod` is specified in `PaymentRequired.extra`, clients SHOULD default to `"sequence"`. Payment payloads that use a non-default transfer method MUST echo the selected `assetTransferMethod` in `accepted.extra`. If `PaymentRequired.extra.assetTransferMethod` is present, the client MUST use the specified method. A resource server MAY offer both methods by listing multiple entries in `accepts` that differ only in `extra.assetTransferMethod`.

### Tradeoffs

`"sequence"` uses the payer account's normal, strictly ordered sequence number:

- No preflight transaction and no reserve: the payer only needs balance for the payment and the network fee, which suits low-balance micropayment wallets.
- The payer account is effectively serialized until the payment settles or expires: consuming the same sequence with any other transaction between `/verify` and `/settle` permanently invalidates the payment (`tefPAST_SEQ`) after the resource handler has already run.
- Facilitator sequence checks at `/verify` and `/settle` and client-side sequence locking reduce this race but do not eliminate it. This is a cooperative mitigation, not a protocol-level reservation.

`"ticketSequence"` uses an XRPL Ticket created ahead of time by the payer:

- The ticket reserves the payment's sequencing slot at the protocol level, so the payment cannot be invalidated by other account activity between `/verify` and `/settle`, and multiple payments can be pending concurrently (one ticket each).
- If no ticket is available, the client must first submit a `TicketCreate` transaction, adding one network fee and one transaction round trip before the payment request.
- Each outstanding ticket locks owner reserve (currently `0.2 XRP` on mainnet, subject to validator fee voting) until it is used or deleted. For a `0.01 XRP` payment this is roughly 20x the payment amount in temporarily locked liquidity, and an account can hold at most 250 outstanding tickets.

### Choosing a Method

- Resource servers that settle promptly after verification (for example, a fast database lookup) MAY accept `"sequence"` and MAY additionally offer `"ticketSequence"` for clients that want concurrent pending requests.
- Resource servers with long-running handlers SHOULD require `"ticketSequence"`, or accept `"sequence"` only if they explicitly accept the risk that settlement fails after the resource handler has run.

## Network Identifier (CAIP-2)

x402 v2 requires CAIP-2 network identifiers. For XRPL, the format is:

```text
xrpl:{network_id}
```

Where `network_id` is the XRPL numeric NetworkID (`uint32`).

Common XRPL network identifiers:

| Network | Identifier |
| ------- | ---------- |
| Mainnet | `xrpl:0`   |
| Testnet | `xrpl:1`   |
| Devnet  | `xrpl:2`   |

> [!WARNING]
> For standard XRPL networks where `networkId <= 1024`, XRPL protocol rules require omitting the signed `NetworkID` field. Wallets SHOULD use separate XRPL accounts for mainnet, testnet, and devnet x402 payments. If the same account has funds and a compatible account sequence or ticket state on multiple standard networks, a malicious or misconfigured facilitator could replay a transaction signed for one network on another.

## Protocol Flow

The protocol flow for `exact` on XRPL is client-driven.

1. **Client** makes a request to a **Resource Server**.
2. **Resource Server** responds with a payment required signal containing `PaymentRequired` in the `PAYMENT-REQUIRED` header (base64-encoded JSON).
3. **Client** creates a `Payment` transaction to the resource server's XRPL address for the specified amount, sequenced according to the selected [asset transfer method](#asset-transfer-methods).
4. **Client** signs the transaction with their wallet, producing a fully signed transaction blob.
5. **Client** encodes the signed transaction as a hex string.
6. **Client** sends a new request to the resource server with the `PAYMENT-SIGNATURE` header containing the base64-encoded `PaymentPayload`.
7. **Resource Server** forwards the `PaymentPayload` and `PaymentRequirements` to a **Facilitator Server's** `/verify` endpoint.
8. **Facilitator** decodes the `signedTxBlob`, deserializes the proposed transaction, and validates it against the expected payment parameters.
9. **Facilitator** returns a `VerifyResponse` to the **Resource Server**.
10. **Resource Server**, upon successful verification, forwards the payload to the facilitator's `/settle` endpoint.
11. **Facilitator Server** re-runs verification and submits the signed transaction to the XRPL network identified by `paymentRequirements.network`.
12. Upon successful validated settlement, the **Facilitator Server** responds with a `SettlementResponse` to the **Resource Server**.
13. **Resource Server** grants the **Client** access to the resource via the `PAYMENT-RESPONSE` header.

## x402 v2 Headers

| Direction                   | Header              | Content                                 |
| --------------------------- | ------------------- | --------------------------------------- |
| Server -> Client (challenge) | `PAYMENT-REQUIRED`  | Base64-encoded JSON `PaymentRequired`   |
| Client -> Server (payment)   | `PAYMENT-SIGNATURE` | Base64-encoded JSON `PaymentPayload`    |
| Server -> Client (result)    | `PAYMENT-RESPONSE`  | Base64-encoded JSON settlement response |

Legacy header names (`X-PAYMENT`, `X-PAYMENT-RESPONSE`) are deprecated and SHOULD NOT be used for new integrations.

## `PaymentRequirements` for `exact`

The resource server advertises payment requirements in the `accepts` array.

### XRP (Native) Example

```json
{
  "scheme": "exact",
  "network": "xrpl:0",
  "asset": "XRP",
  "payTo": "rN7n3473SaZBCG4dFL83w7a1RXtXtbk2D9",
  "amount": "1000000",
  "maxTimeoutSeconds": 600,
  "extra": {
    "areFeesSponsored": false,
    "assetTransferMethod": "sequence",
    "invoiceId": "INV-2025-001"
  }
}
```

### IOU (Issued Currency) Example

```json
{
  "scheme": "exact",
  "network": "xrpl:0",
  "asset": "524C555344000000000000000000000000000000",
  "payTo": "rN7n3473SaZBCG4dFL83w7a1RXtXtbk2D9",
  "amount": "10.5",
  "maxTimeoutSeconds": 600,
  "extra": {
    "areFeesSponsored": false,
    "assetTransferMethod": "ticketSequence",
    "issuer": "rMwjYedjc7qqtKYVLiAccJSmCwih4LnE2q",
    "invoiceId": "INV-2025-002"
  }
}
```

### Field Definitions

| Field                    | Type    | Required | Description                                      |
| ------------------------ | ------- | -------- | ------------------------------------------------ |
| `scheme`                 | string  | Yes      | Must be `"exact"`                                |
| `network`                | string  | Yes      | CAIP-2 identifier (for example, `"xrpl:0"`)      |
| `asset`                  | string  | Yes      | `"XRP"` for native XRP, or currency code for IOU |
| `payTo`                  | string  | Yes      | XRPL classic address receiving the payment       |
| `amount`                 | string  | Yes      | XRP drops string or IOU issued-currency value    |
| `maxTimeoutSeconds`      | integer | Yes      | Maximum validity window for payment attempt      |
| `extra.areFeesSponsored` | boolean | Yes      | Must be `false` for XRPL exact payments          |
| `extra.assetTransferMethod` | string | No     | `"sequence"` (default) or `"ticketSequence"`     |
| `extra.invoiceId`        | string  | No       | Unique invoice identifier for binding            |
| `extra.destinationTag`   | integer | No       | DestinationTag for hosted accounts               |
| `extra.issuer`           | string  | IOU only | Classic address of the IOU issuer                |

`extra.destinationTag` applies to both native XRP and IOU payments. It is used when the receiver is a hosted account or otherwise requires a destination tag for attribution.

`extra.areFeesSponsored` is always `false` because this scheme uses payer-signed XRPL `Payment` transactions whose fee is paid by the payer account.

`extra.assetTransferMethod` selects how the signed transaction is sequenced. See [Asset Transfer Methods](#asset-transfer-methods) for negotiation rules and tradeoffs.

No `extra.decimals` field is defined for XRPL exact payments. Implementations MUST NOT derive the signed transfer amount from server-provided decimal precision metadata.

### Asset Field Values

| Asset Type  | Format            | Example                                      |
| ----------- | ----------------- | -------------------------------------------- |
| Native XRP  | `"XRP"`           | `"XRP"`                                      |
| 3-char IOU  | 3-character code  | `"USD"`                                      |
| 160-bit IOU | 40 hex characters | `"524C555344000000000000000000000000000000"` |

## Amount Formatting

### XRP (Native)

For native XRP, `PaymentRequirements.amount` is a string containing integer drops. One XRP equals 1,000,000 drops.

| Human Amount | `amount` Value |
| ------------ | -------------- |
| 1 XRP        | `"1000000"`    |
| 0.1 XRP      | `"100000"`     |
| 0.000001 XRP | `"1"`          |

### IOU (Issued Currency)

For XRPL issued currencies, `PaymentRequirements.amount` is the exact XRPL issued-currency `value` string to be encoded in the destination amount object.

XRPL issued currencies are identified by `(currency, issuer)` and the ledger `Payment` amount uses a decimal `value` string. XRPL does not define a universal token-decimals field for arbitrary issued currencies, so this scheme does not accept server-declared decimal precision.

| Human Amount | `amount` Value | XRPL destination amount `value` |
| ------------ | -------------- | ------------------------------- |
| 10.50 USD    | `"10.5"`       | `"10.5"`                        |
| 0.01 RLUSD   | `"0.01"`       | `"0.01"`                        |

The facilitator MUST compare IOU amounts using exact decimal arithmetic suitable for XRPL issued-currency values, not binary floating point.

## `PaymentPayload` for `exact`

The `PAYMENT-SIGNATURE` header contains a base64-encoded `PaymentPayload`.

### XRP Example

```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "exact",
    "network": "xrpl:0",
    "asset": "XRP",
    "payTo": "rN7n3473SaZBCG4dFL83w7a1RXtXtbk2D9",
    "amount": "1000000",
    "maxTimeoutSeconds": 600,
    "extra": {
      "areFeesSponsored": false,
      "assetTransferMethod": "sequence",
      "invoiceId": "INV-2025-001"
    }
  },
  "payload": {
    "signedTxBlob": "120000228000000024000000036840000000000000C732103AB40A0490F9B7ED8DF29D246BF2D6269820A0EE7742ACDD457BEA7C7D0931EDB74473045022100..."
  }
}
```

The XRP example uses `assetTransferMethod="sequence"`, so the signed blob carries the payer account's current `Sequence`.

### IOU Example

```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "exact",
    "network": "xrpl:0",
    "asset": "524C555344000000000000000000000000000000",
    "payTo": "rN7n3473SaZBCG4dFL83w7a1RXtXtbk2D9",
    "amount": "10.5",
    "maxTimeoutSeconds": 600,
    "extra": {
      "areFeesSponsored": false,
      "assetTransferMethod": "ticketSequence",
      "issuer": "rMwjYedjc7qqtKYVLiAccJSmCwih4LnE2q",
      "invoiceId": "INV-2025-002"
    }
  },
  "payload": {
    "signedTxBlob": "1200002280000000240000000020290000C3516840000000000000C732103AB40A0490F9B7ED8DF29D246BF2D6269820A0EE7742ACDD457BEA7C7D0931EDB74473045022100..."
  }
}
```

The IOU example uses `assetTransferMethod="ticketSequence"`, so the signed blob carries `Sequence = 0` and a `TicketSequence`.

### Payload Fields

| Field          | Type   | Required | Description                              |
| -------------- | ------ | -------- | ---------------------------------------- |
| `signedTxBlob` | string | Yes      | Hex-encoded signed XRPL transaction blob |

## Facilitator Verification Rules (MUST)

A facilitator verifying an `exact`-scheme XRPL payment MUST enforce all of the following checks.

### 1. Envelope Checks (x402 v2)

The facilitator MUST reject if:

- `paymentPayload.x402Version != 2`
- `paymentPayload.accepted.scheme != "exact"`
- `paymentPayload.accepted.network` is unsupported
- `paymentPayload.accepted` does not match `paymentRequirements` on `scheme`, `network`, `asset`, `payTo`, `amount`, or `maxTimeoutSeconds`
- Required `extra` keys are missing or mismatched:
  - `areFeesSponsored=false`
  - `assetTransferMethod` when present in `paymentRequirements.extra` (the payload MUST NOT select a different method; when the requirement omits it, `accepted.extra.assetTransferMethod` MAY declare the selected method, see section 7)
  - `issuer` for IOU payments
  - `invoiceId` when invoice binding is required
  - `destinationTag` when destination tag binding is required

### 2. Transaction Decoding

- Decode `signedTxBlob` (hex) into bytes.
- Decode bytes using the XRPL binary codec to obtain `tx_json`.
- If decoding fails, verification MUST fail.

### 3. Transaction Type

- `tx_json.TransactionType` MUST equal `"Payment"`.

### 4. Destination Validation

- `tx_json.Destination` MUST equal `paymentRequirements.payTo`.
- If `paymentRequirements.extra.destinationTag` is present, `tx_json.DestinationTag` MUST be present and equal.

### 5. Network Binding

Let `networkId` be the integer parsed from `paymentRequirements.network` (for example, `"xrpl:1"` -> `1`).

| Condition           | Requirement                                |
| ------------------- | ------------------------------------------ |
| `networkId <= 1024` | `tx_json.NetworkID` MUST be omitted        |
| `networkId > 1024`  | `tx_json.NetworkID` MUST equal `networkId` |

For XRPL mainnet, testnet, devnet, and other standard networks with `networkId <= 1024`, `NetworkID` is omitted by XRPL protocol rules. This omission is a transaction-format requirement, not a standalone cryptographic replay guarantee between standard XRPL networks.

For `networkId <= 1024`, the facilitator MUST submit the transaction only to the XRPL network identified by `paymentRequirements.network`. For custom XRPL networks with `networkId > 1024`, the signed `NetworkID` field provides explicit network binding.

Clients and wallets SHOULD use different XRPL accounts for mainnet, testnet, devnet, and other standard networks. If one account has funds and a compatible account sequence or ticket state on more than one standard network, a malicious or misconfigured facilitator could replay a transaction intended for one standard network on another standard network where the signed `NetworkID` field is also omitted.

### 6. Amount Validation

XRPL API v2 uses `DeliverMax`; API v1 uses `Amount`. The facilitator MUST determine the destination amount field:

- If `tx_json.DeliverMax` is present, use it.
- Else use `tx_json.Amount`.
- If neither is present, reject.
- If both are present, reject.

#### XRP Amount Rules

If `paymentRequirements.asset == "XRP"`:

- Destination amount field MUST be a string of digits representing drops.
- `int(destinationAmount) == int(paymentRequirements.amount)`.
- `tx_json.SendMax` MUST be omitted.
- `tx_json.Paths` MUST be omitted.
- `tx_json.DeliverMin` MUST be omitted.

#### IOU Amount Rules

If `paymentRequirements.asset != "XRP"`:

- Destination amount field MUST be an issued-currency object:
  ```json
  { "currency": "...", "issuer": "...", "value": "..." }
  ```
- `currency` MUST match `paymentRequirements.asset` (3-char or 160-bit hex).
- `issuer` MUST match `paymentRequirements.extra.issuer`.
- `value` MUST equal `paymentRequirements.amount` using exact decimal arithmetic suitable for XRPL issued-currency values.

##### SendMax Policy (Required for IOU)

To prevent cross-currency behaviors while allowing issuer transfer fees:

- `tx_json.SendMax` MUST be present.
- `SendMax` MUST be the same issued currency (same `currency` and `issuer`).
- `Decimal(SendMax.value) >= Decimal(destinationAmount.value)`.

The facilitator MUST reject if:

- `Paths` is present.
- `DeliverMin` is present.
- `Flags` includes `tfPartialPayment` (`0x00020000`).

### 7. Expiry and Account Sequencing

- `tx_json.LastLedgerSequence` MUST be present.
- `LastLedgerSequence` MUST be no later than the facilitator's policy-derived maximum for `paymentRequirements.maxTimeoutSeconds`.

Determine the selected asset transfer method:

- If `paymentPayload.accepted.extra.assetTransferMethod` is present, it is the selected method.
- Else if `paymentRequirements.extra.assetTransferMethod` is present, it is the selected method.
- Else the selected method is `"sequence"`.

The facilitator MUST reject if the selected method is not `"sequence"` or `"ticketSequence"`, or if `paymentRequirements.extra.assetTransferMethod` is present and the selected method differs from it.

If the selected method is `"sequence"`:

- `tx_json.TicketSequence` MUST be absent.
- `tx_json.Sequence` MUST equal the current `Sequence` of `tx_json.Account` on the target network at verification time.
- Because `/settle` re-runs verification, a sequence consumed between `/verify` and `/settle` is detected before submission; the signed transaction is then permanently invalid and settlement MUST fail.

If the selected method is `"ticketSequence"`:

- `tx_json.Sequence` MUST be `0`.
- `tx_json.TicketSequence` MUST refer to an available ticket for `tx_json.Account`.

Recommended `LastLedgerSequence` policy:

- Convert `maxTimeoutSeconds` to ledgers: `maxLedgerDelta = ceil(maxTimeoutSeconds / 5) + 2`.
- Require: `LastLedgerSequence <= currentValidatedLedgerIndex + maxLedgerDelta`.

Client requirements per method:

- `"sequence"`: the client SHOULD NOT sign or submit any other transaction from the payer account until the payment settles or `LastLedgerSequence` has passed, and SHOULD keep at most one pending `"sequence"`-method payment per account. These are cooperative mitigations; the sequence is not reserved at the protocol level.
- `"ticketSequence"`: the client MUST create a ticket (`TicketCreate`) before signing if no available ticket exists, and SHOULD maintain enough available tickets for its expected number of concurrent pending payments.

### 8. Invoice Binding

If `paymentRequirements.extra.invoiceId` is present, the signed transaction MUST commit to that invoice using the canonical XRPL `InvoiceID` field.

The transaction includes:

- `InvoiceID = SHA-256(invoiceId)` as 32-byte hex (64 hex characters).
- Comparison is case-insensitive.

The facilitator MUST reject if `invoiceId` is present and `InvoiceID` is missing or mismatched. Memos MUST NOT be used for invoice binding.

### 9. Safety Checks (MUST)

The facilitator MUST reject transactions with:

- `Fee` above facilitator policy.
- `Delegate` present.
- `Memos` present.
- `SendMax` present for XRP.
- `Paths` present.
- `DeliverMin` present.
- `Flags` including `tfPartialPayment` (`0x00020000`).
- Both `Amount` and `DeliverMax` present.
- Neither `Amount` nor `DeliverMax` present.
- A `Signers` field (of any length, including an empty array) that the facilitator does not verify per §10.1. A facilitator that has not implemented multisig verification MUST reject `Signers` rather than return a `valid` result.
- An empty `SigningPubKey` with no `Signers` field (§10).
- A single-signed `SigningPubKey` that is not authorized for `tx_json.Account` at the validated ledger (§10).
- A `Signer` object that omits `Account`, `SigningPubKey`, or `TxnSignature` (§10.1).

### 10. Signature Validation

- `/verify` MUST validate the signature offline.
- `/settle` MUST handle signature-related failures and report them appropriately.

The signing path is selected the way `rippled` selects it, by `tx_json.SigningPubKey`. A non-empty `SigningPubKey` is a single-signed transaction and MUST NOT carry a `Signers` field. An empty `SigningPubKey` is a multi-signed transaction and MUST carry `Signers`; an empty `SigningPubKey` without `Signers` is invalid and MUST be rejected as `invalid_exact_xrpl_payload_signers_missing`.

For a single-signed transaction, the facilitator validates `tx_json.TxnSignature` over `encodeForSigning(tx_json)` with `tx_json.SigningPubKey`. It MUST also confirm that `SigningPubKey` is authorized for `tx_json.Account` at the validated ledger: the key is the account's `RegularKey`, or its master key unless `lsfDisableMaster` is set. Simulation (§11) runs with the signature fields removed, so it cannot detect `tefBAD_AUTH` or `tefMASTER_DISABLED`. A transaction that fails this authorization check MUST be rejected as `invalid_exact_xrpl_payload_signer_not_authorized`.

A payer MAY instead be a multi-signing account, in which case §10.1 applies.

#### 10.1 Multisig Validation (SignerList)

A payer MAY be a multi-signing account. In that case the decoded transaction carries a `Signers` array and an empty top-level `SigningPubKey`. Whenever `tx_json.Signers` is present, the facilitator MUST apply the checks below in addition to every other check in this section, and MUST apply them in this order: cheap offline structural checks first (steps 1–2), then a single read of the payer's `SignerList` (step 3), then signature verification against that list (step 4), then signer-account authorization reads, quorum, and fee (steps 4–6). The signatures are verified offline. Signer authority and quorum are read from the payer's `SignerList` at the same validated ledger used in §7 (Expiry and Account Sequencing).

1. **Empty transaction key, no transaction signature.** `tx_json.SigningPubKey` MUST be the empty string `""`, and `tx_json.TxnSignature` MUST be absent. A transaction that carries `Signers` with a non-empty `SigningPubKey` or a top-level `TxnSignature` is malformed and MUST be rejected; `rippled` refuses a transaction that is both single- and multi-signed.
2. **Signers array shape.** `Signers` MUST contain 1–32 entries, sorted by account ID ascending, with no duplicate accounts, and MUST NOT include the payer account itself. Each `Signer` object MUST contain exactly `Account`, `SigningPubKey` and `TxnSignature`. The sort key is the 160-bit `AccountID` that each `Signer.Account` decodes to, compared as an unsigned big-endian number, not the base58 `r…` address string: the two orders differ for most pairs of accounts, and `rippled` rejects a `Signers` array that is not in `AccountID` order.
3. **Account and SignerList.** `tx_json.Account` MUST exist at the validated ledger and MUST have a `SignerList` with a positive `SignerQuorum`; otherwise verification MUST fail. This is the first ledger read. The facilitator MUST NOT read any signer's account until step 4's authorization check. If the `SignerWeight` of the `SignerEntry`s matching the `Signers` array cannot meet `SignerQuorum`, verification MUST fail before any signature is checked.
4. **Per-signer verification**, matching `rippled`'s `checkMultiSign`. Construct the multi-signing payload: the transaction with `SigningPubKey` set to `""` and the `Signers` and `TxnSignature` fields removed. For each `Signers[i].Signer`:
   - its `Account` MUST be a `SignerEntry` on the payer's `SignerList` (already read in step 3); otherwise verification MUST fail;
   - its `TxnSignature` MUST verify over `encodeForMultisigning(payload, Signer.Account)` using `Signer.SigningPubKey` — a canonical public key with a fully-canonical signature;
   - the `SigningPubKey` MUST be authorized for `Signer.Account`. The signer's account **need not exist** on the ledger: if it does not exist, the `SigningPubKey` MUST derive to `Signer.Account` (its implicit master key); if it exists, the key MUST be its `RegularKey`, or its master key unless `lsfDisableMaster` is set. Unlike `checkSingleSign` (post `fixMasterKeyAsRegularKey`), `checkMultiSign` does not treat a `RegularKey` equal to the account as a master-key substitute: a signer's own master key is refused when that account has `lsfDisableMaster`. Signer-account reads for this authorization check MUST use the same pinned validated ledger index as step 3, and MUST run only for signers that passed membership and signature verification.
5. **Quorum.** Sum `SignerEntry.SignerWeight` over the distinct, verified signers. The total MUST be greater than or equal to the account's `SignerQuorum`; otherwise verification MUST fail. The facilitator MUST sum weights against the quorum rather than count signatures, so a set of valid but insufficient signatures is rejected.
6. **Fee.** Let *base fee* be the current open-ledger, load-scaled fee for a single-signed `Payment`, in drops, at verification time: `drops.open_ledger_fee` from `rippled`'s `fee` command, or the equivalent unloaded `base_fee` × the current load factor from `server_info`. It is not the unloaded network base (typically 10 drops). A multi-signed transaction costs that base fee × (1 + the number of `Signers` entries). The facilitator MUST require `tx_json.Fee` ≥ that amount. When simulating the transaction (§11), the facilitator MUST keep `Signers` with each `Signer.TxnSignature` set to the empty string, so that `rippled` prices the transaction as multi-signed and applies this same floor; a successful simulation satisfies the floor. Removing `Signers` prices it as single-signed, and an underpaid fee then passes `/verify` and fails at submission with `telINSUF_FEE_P`. Without simulation, the facilitator MUST check `Fee` ≥ base fee × (1 + `Signers` length) using the definition of base fee above.

`simulate` (§11) is complementary, not a substitute. With `Signers` kept and the signatures blanked, simulation checks the fee, the `SignerList`, the signers' keys and the quorum, but not the signatures, so the offline signature verification above remains REQUIRED. The `PaymentPayload` is unchanged: `payload.signedTxBlob` already carries `Signers` and the empty top-level `SigningPubKey`.

**Example** — the decoded transaction of a 2-of-N multisigned payment (hex truncated):

```json
{
  "TransactionType": "Payment",
  "Account": "rPayer...",
  "Destination": "rMerchant...",
  "Amount": "1000",
  "InvoiceID": "A6C1...E11",
  "SigningPubKey": "",
  "Signers": [
    { "Signer": { "Account": "rAgent...",    "SigningPubKey": "ED75...", "TxnSignature": "BCF9..." } },
    { "Signer": { "Account": "rCoSigner...", "SigningPubKey": "EDA0...", "TxnSignature": "0238..." } }
  ]
}
```

The signer accounts (`rAgent…`, `rCoSigner…`) need not be funded or exist on the ledger; each `SigningPubKey` deriving to its `Signer.Account` is sufficient (step 4).

Rejection identifiers (proposed; they follow the `invalid_exact_xrpl_payload_*` form the reference facilitator uses for its other rejections):

- `invalid_exact_xrpl_payload_signers_missing`: `SigningPubKey` is empty and `Signers` is absent (§10).
- `invalid_exact_xrpl_payload_signer_not_authorized`: a single-signed `SigningPubKey` is not the account's `RegularKey`, and is not its master key or the master key is disabled (`lsfDisableMaster`) (§10). Distinct from `invalid_exact_xrpl_payload_multisig_signer_not_authorized`.
- `invalid_exact_xrpl_payload_multisig_signers_malformed`: the top-level `SigningPubKey` is not empty or a top-level `TxnSignature` is present; or `Signers` is empty, has more than 32 entries, is not sorted by account ID, contains the same account twice, or includes the payer account; or a `Signer` object holds anything other than, or omits any of, `Account`, `SigningPubKey` and `TxnSignature` (steps 1 and 2). These mirror `rippled`'s array checks.
- `invalid_exact_xrpl_payload_multisig_account_not_found`: the payer account does not exist at the validated ledger (step 3).
- `invalid_exact_xrpl_payload_multisig_signer_not_authorized`: the payer has no `SignerList`, a signer is not on it, or a signer's key is not authorized for its account (steps 3–4).
- `invalid_exact_xrpl_payload_multisig_signature_invalid`: a `Signer`'s `TxnSignature` does not verify (step 4).
- `invalid_exact_xrpl_payload_multisig_quorum_not_met`: the summed `SignerWeight` of the verified signers is below `SignerQuorum` (step 5).
- `invalid_exact_xrpl_payload_multisig_fee_insufficient`: `Fee` is below the current open-ledger (load-scaled) base fee × (1 + `Signers` length) (step 6).

A facilitator that does not implement this section rejects `Signers` per §9; the reference facilitator already uses `invalid_exact_xrpl_payload_multisig_not_supported` for that.

### 11. Simulation

`/verify` MUST check that the signed transaction would currently succeed on XRPL. Implementations SHOULD use XRPL transaction simulation when available.

If simulation is unavailable, implementations MUST perform targeted checks that cover at least:

- account existence for `tx_json.Account`;
- account sequence currency or ticket availability, according to the selected asset transfer method;
- XRP balance sufficient for the transaction fee;
- destination account existence or create-account funding rules for XRP payments;
- IOU trust line existence, issuer, and balance sufficiency for IOU payments.

## Settlement

Given verified `(paymentPayload, paymentRequirements)`, the facilitator:

1. Re-runs verification.
2. Rejects the settlement as a duplicate when the transaction hash is already pending settlement (see [Duplicate Settlement Mitigation](#duplicate-settlement-mitigation-required)).
3. Submits `signedTxBlob` to the XRPL network identified by `paymentRequirements.network`.
4. Waits for a validated result by polling `tx` until `validated=true`.
5. Treats settlement as successful only when the validated result is `tesSUCCESS`.
6. Returns the transaction hash and payer address.

### Fee Responsibility

The payer pays the XRPL transaction fee because:

- `Fee` is embedded in the signed transaction.
- XRPL charges fees to the transaction's `Account` field.
- `Delegate` is not supported by this scheme.

### Settlement Timeout

The facilitator SHOULD wait for a validated result before returning success to prevent releasing resources for transactions that never validate.

### Duplicate Settlement Mitigation (REQUIRED)

#### Vulnerability

Without a dedup guard, concurrent `/settle` calls carrying the same signed transaction blob each return a successful response. XRPL deduplicates the ledger effect — only one payment lands — but reliable submission is an idempotent read keyed on the transaction hash: submitting an already-known blob and waiting for its hash resolves with the same validated `tesSUCCESS` outcome for every caller instead of failing for all but the first. A malicious client can exploit this to obtain access to the resource N times while paying once.

Unlike a probabilistic confirmation race, this behavior is deterministic on XRPL, so the mitigation is REQUIRED rather than RECOMMENDED.

#### Required Mitigation

Facilitators MUST deduplicate in-flight settlements across every process that serves `/settle`, keyed on the transaction hash. Before submitting a verified transaction:

1. After verification succeeds, derive the cache key from the signed transaction blob: the canonical XRPL transaction hash (as returned by, e.g., `hashSignedTx`).
2. If the key is already present, reject the settlement with a `"duplicate_settlement"` error.
3. If the key is not present, record it and proceed with submission.
4. Retain the key until its transaction can no longer land — that is, until its `LastLedgerSequence` has passed (bounded by `maxTimeoutSeconds`; see [§7. Expiry and Account Sequencing](#7-expiry-and-account-sequencing)). A shorter window reopens the race: while the transaction is still landable, a re-submission passes re-verification because the consumed sequence number — or ticket — is not yet consumed, so the entry MUST outlive that window rather than a fixed interval. (Solana's fixed ~60-90s blockhash lifetime lets its cache use a constant TTL; XRPL's expiry is policy-derived, so the retention window is too.)

The check and record MUST be performed atomically with respect to concurrent settlement requests. A single-process facilitator MAY satisfy this with an in-process map (checking and inserting synchronously between the verification result and the first subsequent suspension point); a horizontally scaled facilitator MUST use a shared store providing the same atomicity, otherwise duplicates routed to different replicas each pass their local guard.

Because the key is retained until the transaction expires rather than removed on completion, a re-submission of the same signed blob after a transient settlement failure is also rejected with `"duplicate_settlement"` within that window; `"duplicate_settlement"` therefore indicates the transaction was already seen, not that it settled successfully.

## `SettlementResponse`

On successful settlement, the `PAYMENT-RESPONSE` header contains:

```json
{
  "success": true,
  "transaction": "A1B2C3D4E5F6...",
  "network": "xrpl:0",
  "payer": "rPayer123..."
}
```

| Field         | Type    | Description                          |
| ------------- | ------- | ------------------------------------ |
| `success`     | boolean | Settlement success status            |
| `transaction` | string  | XRPL transaction hash (64 hex chars) |
| `network`     | string  | CAIP-2 network identifier            |
| `payer`       | string  | Payer's XRPL classic address         |

Implementations MAY include additional fields when defined by the SDK or facilitator API.

## Security Considerations

### Trust Minimization

- The facilitator cannot redirect funds because any mutation of the signed transaction invalidates the payer's signature.
- The resource server cannot collect more than the amount the payer signed for.
- When present, invoice binding commits the payer's transaction to a specific invoice.

### Replay and Race Protection

- `LastLedgerSequence` ensures transactions expire.
- With `assetTransferMethod="ticketSequence"`, the ticket reserves the payment's sequencing slot at the protocol level across the `/verify` -> resource handler -> `/settle` gap.
- With `assetTransferMethod="sequence"`, that gap is protected only cooperatively: the facilitator verifies the sequence is current at `/verify` and re-checks it at `/settle`, and clients avoid other transactions from the same account while the payment is pending. A payer that consumes the sequence elsewhere invalidates settlement after resource execution; resource servers that accept `"sequence"` accept this risk.
- `NetworkID` provides signed network binding only for XRPL networks with `networkId > 1024`; standard XRPL networks require facilitators to route strictly by `paymentRequirements.network`.
- Concurrent `/settle` calls carrying the same signed blob are rejected through a settlement cache keyed on the transaction hash (see [Duplicate Settlement Mitigation](#duplicate-settlement-mitigation-required)).
- Clients SHOULD use different XRPL accounts for standard networks such as mainnet and testnet to reduce replay risk when `NetworkID` must be omitted.

### Partial Payment Protection

- `tfPartialPayment` is explicitly rejected.
- `Paths` and `DeliverMin` are rejected.
- IOU payments require `SendMax` to match the destination currency and issuer.

### Multisig Authorization Scope

Multisig authorization is read from the payer's `SignerList` at a validated ledger, exactly as single-signer authorization is read from the account's master-key / `RegularKey` state. A `SignerList` can change between `/verify` and `/settle` — the same race that already exists for a `RegularKey` — so `/settle` MUST re-run verification, and the validated ledger remains the final arbiter. Facilitators MUST reject signer accounts that are absent from the `SignerList` and duplicate signer entries, and MUST compare summed `SignerWeight` against `SignerQuorum` rather than counting signatures, so that a below-quorum set of otherwise-valid signatures does not verify.

### Multisig Verification Cost

`/verify` is unauthenticated, and a 32-signer transaction can require 33 account reads. The check order in §10.1 is required so that work is not spent on a malformed or unauthorized payload. A facilitator MUST:

- run the offline structural checks (steps 1–2: empty `SigningPubKey`, no top-level `TxnSignature`, array shape, sort order, no duplicates, exactly the three `Signer` fields) before any ledger read;
- read the payer's `SignerList` once (step 3) and check membership and whether claimed weights can meet quorum, before verifying signatures and before reading any signer's account;
- verify signatures (step 4) against that `SignerList`, then read signer accounts only for remaining signers, at the same pinned validated ledger index used in step 3, not `"validated"` on each request.

## References

- [XRPL Payment Transaction](https://xrpl.org/docs/references/protocol/transactions/types/payment)
- [XRPL Transaction Common Fields](https://xrpl.org/docs/references/protocol/transactions/common-fields)
- [XRPL Tickets](https://xrpl.org/docs/concepts/accounts/tickets)
- [XRPL Use Tickets](https://xrpl.org/docs/tutorials/best-practices/transaction-sending/use-tickets)
- [XRPL Reserves](https://xrpl.org/docs/concepts/accounts/reserves)
- [XRPL Currency Formats](https://xrpl.org/docs/references/protocol/data-types/currency-formats)
- [CAIP-2 Specification](https://github.com/ChainAgnostic/CAIPs/blob/main/CAIPs/caip-2.md)
- [x402 Protocol Specification](https://github.com/coinbase/x402/blob/main/specs/x402-specification-v2.md)
