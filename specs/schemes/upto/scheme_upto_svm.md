# SVM `upto` Scheme: Usage-Based Payment Authorization on Solana

> Companion to the network-agnostic
> [`scheme_upto.md`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/upto/scheme_upto.md)
> and the EVM profile
> [`scheme_upto_evm.md`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/upto/scheme_upto_evm.md).
> This document specifies how the `upto` scheme is realized on Solana Virtual
> Machine (SVM) networks.

## 1. Purpose

`upto` lets a client authorize a **maximum** amount while the server settles for
**actual** usage (`actual <= max`), with the final charge determined after the
resource is consumed. Same target use cases as the generic spec: LLM token
billing, per-byte metering, and dynamic compute pricing.

A normal signed SVM transfer commits to an exact amount and exact instruction
data, so the server cannot lower the amount after the client signs without
invalidating the signature. SVM `upto` therefore uses the
[payment-channels program](https://github.com/solana-foundation/payment-channels):
the client escrows the ceiling in an onchain channel, and the server later
settles the actual amount with a signed cumulative voucher.

The x402 roles map to the payment-channel program as follows:

- **Client**: channel `payer`; signs the `open` transaction and funds the
  stablecoin deposit.
- **Server**: resource provider; receives funds at `payTo`; determines the
  actual metered charge after serving the resource.
- **Receiver authorizer**: server-controlled hot key, or the facilitator's
  advertised `receiverAuthorizer` when the server delegates; advertised as
  `extra.receiverAuthorizer`; set as channel `authorized_signer`; signs the
  settlement voucher that authorizes any nonzero charge. It does not need to
  hold SOL or token funds, and it never signs a transaction: the voucher
  message binds only values known at build time, so signing it requires no
  fresh blockhash.
- **Facilitator / sponsor**: account advertised as `extra.feePayer`; sponsors
  transaction fees and channel rent by co-signing the channel `open` as
  transaction fee payer and program `rent_payer`, and is set as the channel
  `payee` with a zero share of the distribution. The server MAY
  self-facilitate by using its own key as `feePayer`.

The facilitator-as-zero-share-payee shape splits channel authority in two:

- The facilitator, as `payee`, holds the **lifecycle** authority: it signs
  `settle_and_seal` and can therefore always drive a channel to closure and
  recover the rent it fronted (`settle_and_seal` with `has_voucher = 0`, then
  `distribute`, then `reclaim`), even if the client and server both
  disappear. A client/server pair cannot strand the facilitator's rent by
  leaving a channel open.
- The server, as `authorized_signer`, holds the **payment** authority: every
  nonzero settlement requires a voucher signed by `receiverAuthorizer`, the
  distribution committed at `open` sends 100% of settled funds to `payTo`,
  and the payer refund is program-bound to the client. The facilitator can
  close a channel at its current settled watermark; it cannot redirect funds
  or settle any nonzero amount on its own.

The residual trust assumption is facilitator honesty and liveness at closure:
a facilitator that seals early (`has_voucher = 0`) freezes the watermark, and
the unsettled remainder is refunded to the client. The server MUST therefore
treat unsettled voucher value as facilitator credit risk and settle promptly.
See [Security Properties](#8-security-properties).

When the server delegates `receiverAuthorizer` to the facilitator, the
lifecycle and payment authorities collapse into one party. The server
additionally trusts the facilitator to settle the amount it asked for and no
more.

## 2. Mapping the five core requirements to SVM

| Requirement (generic spec) | SVM mechanism |
|---|---|
| Single-use authorization | The x402 authorization is a one-request channel. Deposit settle MUST open that channel itself and MUST reject if the channel account already exists. Settlement uses `settle_and_seal` followed by a final `distribute`; after sealing and final distribution, the authorization cannot be used again for `upto`. |
| Time-bound validity (`validAfter`, `expiresAt`) | `expiresAt` is signed by `receiverAuthorizer` into the voucher and enforced by the program (`now < expiresAt`). Although the program supports `expires_at == 0` as no expiry, SVM `upto` MUST reject `expiresAt == 0`. `validAfter` is offchain verify-time policy. Neither value is client-bound; the client signs only `open`. |
| Recipient binding | The `open` transaction fixes `distribution_hash`. For this scheme the distribution is always the single explicit entry `[{ recipient: payTo, bps: 10000 }]`; the channel payee (the facilitator) holds the implicit remainder, which is zero. The program re-checks the distribution at `distribute`. |
| Maximum amount enforcement | Onchain `deposit` is the ceiling and vouchers must satisfy `settled < cumulative_amount <= deposit`; the verifier pins `deposit == maxAmount` so the x402 ceiling is exact, not advisory. |
| Phase-dependent amount semantics | `amount` in `PaymentRequirements` is the max during verification and the actual charge during settlement. |

The facilitator MUST always verify against the client-signed ceiling, never
against the settlement-time `amount`.

## 3. Payment-channel Method

SVM `upto` defines a single payment method backed by the payment-channels
program. Because there is only one method, the wire format does not include an
`extra.assetTransferMethod` discriminator.

The canonical program id is a network/SDK constant, not a server-provided wire
field. For the current mainnet deployment:

```text
CHNLxYvVA28MJP9PrFuDXccuoGXAx7jBacfLEkahyGsX
```

Implementations MUST target the canonical payment-channels program id for the
selected `network` and MUST NOT trust or negotiate a `channelProgram` value from
`extra`. Program documentation and instruction references live in the
[payment-channels repository](https://github.com/solana-foundation/payment-channels).

The scheme uses these program instructions:

1. `open`: creates a channel PDA, escrows `maxAmount`, stores
   `grace_period == extra.withdrawDelay`, and commits the payout distribution.
2. `settle_and_seal`: payee-signed (facilitator-signed) cooperative close. It
   optionally applies the final server voucher, locks the settled watermark,
   and moves the channel to `Sealed`.
3. `distribute`: pays `payTo`, refunds `deposit - actual` to the client, closes
   the escrow token account, and either deallocates the channel PDA immediately
   or marks it `Distributed` until `reclaim` is allowed.
4. `reclaim`: permissionless cleanup for `Distributed` channels once
   `clock.slot > open_slot + OPEN_SLOT_WINDOW`; it returns the remaining PDA
   rent to the recorded `rent_payer`.

The fee/rent sponsor is `extra.feePayer`. It funds the channel PDA and escrow
ATA rent at `open`; that rent is returned to the recorded `rent_payer` during
final cleanup (`distribute` fast path, or later `reclaim`). Because the
sponsor is also the channel `payee`, it never depends on the client or the
server to reach that cleanup: it can seal an abandoned channel itself with a
zero-charge `settle_and_seal` and recover its rent. A sponsor MAY keep a
local channel index, but it MUST be able to rediscover the channels it funded
onchain as specified in [Asynchronous Recovery and Channel Discovery](#6-asynchronous-recovery-and-channel-discovery).
Token payouts and client refunds are not delayed by `reclaim`.

The client has an escape hatch if the server never settles. The client can call
`request_close`, which moves the channel to `Closing` and starts the
`withdrawDelay` grace period fixed at `open`. During that grace period only
the payee — the facilitator — can act: it can still `settle_and_seal`,
carrying the server's final voucher if the server has produced one. The
server cannot rescue an unsettled voucher by itself during `Closing`
(`settle` requires `Open`), so it depends on the facilitator's liveness for
mid-grace settlement. After the grace period, anyone can call `seal`; the
payer can then call `withdraw_payer` to recover `deposit - settled`, and
`distribute`/`reclaim` can finish cleanup.

## 4. Wire Format

`upto` reuses the x402 v2 transport: a `402` response carries
`PAYMENT-REQUIRED`; the paid retry carries `PAYMENT-SIGNATURE`; the response
carries `PAYMENT-RESPONSE`. Only the `scheme` value and payload shape differ
from `exact`.

### 4.1 `PaymentRequirements` (in `PAYMENT-REQUIRED.accepts[]`)

| Field | Type | Required | Notes |
|---|---|---|---|
| `scheme` | string | yes | `"upto"` |
| `network` | string | yes | CAIP-2, e.g. `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| `amount` | string | yes | Phase-dependent: max authorized at verification; actual charge at settlement. Base units. |
| `asset` | string | yes | SPL mint address, e.g. USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` |
| `payTo` | string | yes | Base58 final payment recipient. This is normally a server cold wallet, not the hot `receiverAuthorizer`. |
| `maxTimeoutSeconds` | number | yes | Completion window; basis for `expiresAt` |
| `extra` | object | yes | See below |

`extra`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `paymentFlow` | string | no | Only supported value is `"escrow"`; omit to use that default. |
| `feePayer` | string | yes | Base58 sponsor key from facilitator `/supported`. Set as channel `payee` (zero share) and `rent_payer`. Co-signs `open` as transaction fee payer, and signs settlement transactions as both fee payer and channel `payee`. MAY equal `receiverAuthorizer` for self-facilitation. |
| `receiverAuthorizer` | string | yes | Server-defined Base58 key, or the facilitator's `/supported` `receiverAuthorizer` when the server delegates. Set as channel `authorized_signer`; signs settlement vouchers. |
| `withdrawDelay` | number | yes | Server-defined `grace_period` in seconds. The client MUST encode this exact value in `open`; the facilitator MUST reject any other value. MUST be an integer greater than zero. SHOULD be `>= maxTimeoutSeconds`. |
| `tokenProgram` | string | yes | `Tokenkeg...` or `TokenzQ...` (Token-2022); the client SHOULD verify it against the onchain mint owner. |
| `memo` | string | no | Seller-defined UTF-8 string for the transaction's Memo instruction. When present, the client MUST use this value as the Memo instruction data instead of a random nonce. Maximum 256 bytes. Enables payment references (e.g. invoice IDs) without unique deposit addresses. |
| `recentBlockhash` | string | no | Pre-fetched blockhash so the client can build `openTransaction` without an RPC round trip. |
| `lastValidBlockHeight` | string | no | Last block height at which `recentBlockhash` is valid, as a decimal string. Informational; MAY be ignored by the client. Ignored when `recentBlockhash` is absent. |
| `recentSlot` | number | no | Recent slot the client MAY use as `openSlot` when it does not fetch its own slot. The `open` instruction still enforces the program's slot window. |
| `validAfter` | number | no | Earliest activation time (Unix seconds); default = now. |
| `transactionVersions` | array | no | Transaction message versions the facilitator accepts, as an array of `0` and/or `1`, copied from the facilitator's `/supported` `extra`. Absent means `[0]`. See [Transaction versions](#transaction-versions). |

The x402 wire format does not expose program-specific split arrays. The client
derives the payment-channel accounts and distribution from the x402 fields:

```text
rent_payer = extra.feePayer
payee = extra.feePayer            # facilitator: zero-share payee
authorized_signer = extra.receiverAuthorizer
grace_period = extra.withdrawDelay

recipients = [{ recipient: payTo, bps: 10000 }]
payee_implicit_remainder_bps = 0
```

The explicit single-entry distribution is REQUIRED in all cases, including
when `payTo` equals `extra.receiverAuthorizer` or `extra.feePayer`: the payee
implicit remainder MUST be zero so that the facilitator in the payee seat has
no claim on settled funds.

Any facilitator commercial fee is outside this wire contract or included in the
server's pricing. The channel distribution for `upto` MUST NOT assign any
portion of the settled amount away from `payTo`.

Example: server self-facilitates while using a hot receiver key and cold payout
wallet:

```json
{
  "scheme": "upto",
  "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "amount": "10000",
  "asset": "<mint>",
  "payTo": "<server-cold-wallet>",
  "maxTimeoutSeconds": 300,
  "extra": {
    "paymentFlow": "escrow",
    "feePayer": "<server-hot-wallet>",
    "receiverAuthorizer": "<server-hot-wallet>",
    "withdrawDelay": 3600,
    "tokenProgram": "<token-program>",
    "recentBlockhash": "<cached>",
    "recentSlot": 341000000
  }
}
```

Example: server uses an external facilitator for fee/rent sponsorship:

```json
{
  "scheme": "upto",
  "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  "amount": "10000",
  "asset": "<mint>",
  "payTo": "<server-cold-wallet>",
  "maxTimeoutSeconds": 300,
  "extra": {
    "paymentFlow": "escrow",
    "feePayer": "<facilitator>",
    "receiverAuthorizer": "<server-hot-wallet>",
    "withdrawDelay": 3600,
    "tokenProgram": "<token-program>",
    "recentBlockhash": "<cached>",
    "recentSlot": 341000000
  }
}
```

### 4.2 `UptoPayload` (in `PAYMENT-SIGNATURE.payload`)

| Field | Type | Notes |
|---|---|---|
| `from` | string | Payer wallet (base58). |
| `maxAmount` | string | Signed ceiling in base units. MUST equal verification-phase `amount`. |
| `expiresAt` | number | Nonzero deadline (Unix seconds); signed into the server voucher. |
| `validAfter` | number | Activation time (Unix seconds). |
| `nonce` | string | Unique decimal `u64` salt encoded in the `open` instruction. |
| `openSlot` | number | `u64` slot encoded in the `open` instruction and used as a channel PDA seed. |
| `channelId` | string | Channel PDA (base58), derived before `open` from the fields below. |
| `deposit` | string | Onchain escrow amount. MUST equal `maxAmount`. |
| `authorizedSigner` | string | MUST equal `extra.receiverAuthorizer`; included for explicit payload validation. Maps to the onchain `authorized_signer` account. |
| `openTransaction` | string | Base64 partially signed `open` transaction. The client signature is present; the `feePayer`/`rent_payer` signature is still required before broadcast. Its message version MUST be one advertised in `extra.transactionVersions` (see [Transaction versions](#transaction-versions)). |
| `type` | string | Settle-only. `"deposit"` or `"claim"`. Set by the resource server on each `/settle`; not part of the client authorization, which is reused for both settles. REQUIRED when delegating. |

`channelId` is the program-derived address:

```text
find_program_address(
  [
    "channel",
    from,
    extra.feePayer,           # payee seed slot
    asset,
    extra.receiverAuthorizer, # authorized_signer seed slot
    u64(nonce).to_le_bytes(),
    u64(openSlot).to_le_bytes()
  ],
  CANONICAL_PAYMENT_CHANNELS_PROGRAM_ID
)
```

The client MUST derive `channelId` before signing `openTransaction`, include the
same PDA as the writable `channel` account in the `open` instruction, and set
`payload.channelId` to that address. The server/facilitator MUST rederive the
PDA from the decoded `openTransaction` and reject the payload if it differs from
either the decoded `channel` account or `payload.channelId`.

The `open` instruction MUST encode:

- `salt == u64(payload.nonce)`
- `deposit == payload.maxAmount`
- `grace_period == extra.withdrawDelay`
- `open_slot == payload.openSlot`
- `rent_payer == extra.feePayer`
- `payee == extra.feePayer`
- `authorized_signer == extra.receiverAuthorizer`
- the single-entry 100% `payTo` distribution specified in section 4.1

The voucher is not carried in the client's `PAYMENT-SIGNATURE` payload — the
client signs only `open`. After metering, the server signs an Ed25519 voucher
with `receiverAuthorizer` and transmits it to the facilitator in the settlement
request (`payload.voucherSignature`; see Phase 4). `voucherSignature` is
included when the server owns the receiver-authorizer key; omitted when the
channel delegates receiver authorization to the facilitator, which signs
before submitting. The signed message is:

```text
0x56 0x01 || channelId || u64(cumulativeAmount).le || i64(expiresAt).le
```

where `cumulativeAmount == actual` for `upto`, which MAY be `0` for a
zero-charge settlement or refund. For a nonzero amount the voucher is supplied
to the program through the Ed25519 native-program instruction immediately
preceding `settle_and_seal`; for a zero amount it authenticates the settle
request only and is not applied onchain (the program requires
`settled < cumulative_amount`).

### 4.3 `SettlementResponse` (in `PAYMENT-RESPONSE`)

| Field | Type | Required | Notes |
|---|---|---|---|
| `success` | boolean | yes |  |
| `errorReason` | string | no | Omitted on success. |
| `payer` | string | no | `from`. |
| `transaction` | string | yes | Base58 transaction signature for the confirmed transaction containing the final `distribute` instruction. MUST NOT be empty, including when `amount` is `0`. |
| `network` | string | yes | CAIP-2. |
| `amount` | string | yes | Actual base units charged, which MAY be `0`. |

If final `distribute` marks the channel `Distributed` because the reclaim gate
has not elapsed, the later `reclaim` transaction is not the x402 settlement
transaction. `distribute` is sufficient for x402 success because it moves the
settled funds, refunds the client, and closes the escrow token account.

## 5. Phases

### Phase 1 - Setup

The facilitator's `/supported` `extra` advertises `feePayer` and MAY advertise
`receiverAuthorizer` and `transactionVersions`. The server returns `feePayer`
and `transactionVersions` together with its own `receiverAuthorizer` (or the
facilitator's advertised key when delegating) and
`withdrawDelay` in the 402 response. The client builds an `open` transaction
against the canonical payment-channels program, deposits `maxAmount`, sets
`payee` and `rent_payer` to `extra.feePayer`, sets `authorized_signer` to
`extra.receiverAuthorizer`, encodes `grace_period = extra.withdrawDelay`, and
signs as channel `payer`.

The client sends only a partially signed `openTransaction`. The
server/facilitator validates it, signs it as transaction fee payer and as
program `rent_payer`, broadcasts it during the deposit `/settle` (Phase 3), and
waits until the channel account is confirmed `Open` before the protected
resource is served. The open transaction MUST NOT be deferred until the claim
settle (Phase 4).

### Phase 2 - Authorization

The client's signature on `openTransaction` is the client's authorization: it
commits the deposit ceiling, mint, `withdrawDelay`, `openSlot`, and fixed
distribution to `payTo`.

The server's later settlement authorization is separate and voucher-only: the
server signs a `receiverAuthorizer` voucher and never signs a settlement
transaction. The deposit settle (Phase 3) MUST NOT include
`payload.voucherSignature`. Because the facilitator's `settle` endpoint is
unauthenticated, every claim settle (Phase 4) — including a zero-amount refund
— MUST carry a `receiverAuthorizer` voucher over the request's `channelId`,
settlement amount, and `expiresAt`. That voucher is the facilitator's only proof
that the claim came from the server and not an arbitrary caller, so the
facilitator MUST reject any claim settle whose voucher is missing or not signed
by `receiverAuthorizer`. When the channel delegates receiver authorization to
the facilitator, the server omits `voucherSignature` and the facilitator
authenticates the claim settle out of band (see Phase 4) before signing the
voucher itself. The facilitator then constructs the `settle_and_seal`
transaction itself and signs it as channel `payee` and transaction fee payer.
Onchain, a nonzero amount applies the voucher (`has_voucher = 1`); a zero amount
uses `has_voucher = 0` — the program requires `settled < cumulative_amount`, so
a zero voucher cannot be applied onchain — but the HTTP claim request still
carries the voucher for authentication.

The facilitator's own zero-charge close is distinct: as `payee` it MAY seal an
abandoned channel with `has_voucher = 0` on its own lifecycle authority to
recover rent (see
[Asynchronous Recovery](#6-asynchronous-recovery-and-channel-discovery)). That
path is facilitator-initiated maintenance, not a response to a `settle`
request, and carries no server voucher.

### Phase 3 - Deposit settle (before resource execution)

SVM `upto` uses the core `escrow` flow
([x402 v2 §6.1](../../x402-specification-v2.md)):
`settle(deposit)` → resource → `settle(claim)` → respond. Facilitator `/verify`
is not part of this ordering; it MAY be offered as a read-only preflight of the
same static checks below without co-signing or broadcasting `open`.

The facilitator distinguishes deposit vs claim settles from `payload.type` when
present (`"deposit"` or `"claim"`). When `type` is absent, it falls back to
payload and channel state
([x402 v2 §7.2](../../x402-specification-v2.md)): no
`payload.voucherSignature` and `paymentRequirements.amount == payload.maxAmount`
→ deposit (broadcast a fresh `open`; reject if the channel already exists);
voucher present → claim (Phase 4); otherwise reject. `type` is REQUIRED when
delegating. The resource server stamps it per settle; it is not part of the
client authorization.

#### Client-supplied `openTransaction` acceptance policy

The facilitator adds its `feePayer` signature to transaction bytes constructed
by the client. Before signing, it MUST statically inspect the complete message
and enforce the rules in this section. Simulation or eventual onchain failure
MUST NOT replace these checks: either occurs only after the facilitator's
signature has already authorized the transaction.

These rules apply only to the client-supplied `openTransaction`. The settlement
transaction is constructed by the facilitator and is governed by Phase 4.

##### Transaction versions

Solana defines three transaction message formats: legacy, version `0` (adds
Address Lookup Tables), and version `1` ([SIMD-0385](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md): 4096-byte transactions that
carry the compute budget in the message header). The facilitator advertises
the versions it accepts as `extra.transactionVersions` in `/supported`, and the
server MUST copy that value into `PaymentRequirements.extra.transactionVersions`.
Entries MUST be the JSON integers `0` and `1` only. Unlike Wallet Standard
`supportedTransactionVersions`, the field never contains `legacy`, and a
string such as `"1"` is not a valid entry. A client or server MUST treat a field
containing any non-integer entry (a string, `null`, or `"legacy"`) or any
integer other than `0` or `1` as invalid and fail closed with
`unsupported_transaction_version`. When the field is absent, the accepted set
is `[0]`.

Legacy (unversioned) messages are deprecated. They are never advertised in
`extra.transactionVersions` and clients MUST NOT build them. A facilitator MAY
keep accepting legacy messages from existing clients for backward
compatibility; that tolerance will be removed in a future revision of this
scheme.

- The client MUST intersect the advertised versions (`[0]` when the field is
  absent) with the versions it and its signer support, then build the highest
  version in that intersection. It MUST fail with
  `unsupported_transaction_version` when the intersection is empty.
  The client MUST NOT use Address Lookup Tables.
- The facilitator MUST reject a message whose version is outside the set it
  accepts, before inspecting any instruction, with
  `unsupported_transaction_version`. The facilitator enforces its own accepted
  set; it does not read `PaymentRequirements.extra.transactionVersions`.
- A legacy or version-0 transaction MUST NOT exceed 1232 serialized bytes; a version-1
  transaction MUST NOT exceed 4096 serialized bytes.
- A version-1 transaction carries its compute budget in the message's
  `TransactionConfigMask` and the config values that follow it
  ([SIMD-0385](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0385-transaction-v1.md#transactionconfigmask)).
  This spec names the values by the bits that carry them:
  - bits 0 and 1: `priorityFee`, the total priority fee in lamports (u64). The
    two bits are set together; a transaction with only one set is invalid.
  - bit 2: `computeUnitLimit` (u32).
  - bit 3: `loadedAccountsDataSizeLimit` (u32).
  - bit 4: the requested heap size (u32).

  SDKs expose these as a config object (for example `config` on a
  `@solana/kit` message or `TransactionConfig` in solana-go). An unset value
  takes its minimum: an unset `priorityFee` is 0, an unset `computeUnitLimit`
  requests 0 compute units, and an unset `loadedAccountsDataSizeLimit` requests
  0 bytes of loaded account data. (The cost model still reserves 32 KiB of
  loaded account data for scheduling, but the transaction's own budget is 0.)
  A transaction that leaves bit 2 or bit 3 unset therefore cannot execute its
  instructions, so a client-built version-1 transaction MUST set both.
- The runtime ignores Compute Budget program instructions in a version-1
  transaction: they configure nothing and execute as no-ops that still consume
  compute units. As an x402 sponsor rule, a client-built version-1 transaction
  MUST NOT contain them, and the sponsor MUST reject one that does.
- A version-1 `priorityFee` is evaluated against a per-compute-unit cap as
  `priorityFee * 1000000 <= maxPriorityFeeMicroLamports * computeUnitLimit`. Here `maxPriorityFeeMicroLamports` is the maximum
  compute-unit price that applies to `SetComputeUnitPrice` in a legacy or
  version-0 transaction: `5000000` microlamports per compute unit, or a
  stricter local sponsor policy. Both sides of the inequality MUST be evaluated
  with arbitrary-precision integers (or at least 128-bit unsigned integers), so
  that an oversized `priorityFee` cannot wrap and pass the check.

##### Message and signer rules

- The message version MUST be one advertised in `extra.transactionVersions`
  (`0` when the field is absent; see
  [Transaction versions](#transaction-versions)), and the message MUST NOT
  contain Address Lookup Table lookups. The canonical `open` fits entirely in
  static account keys, and rejecting lookups ensures that every program and
  account is visible before the facilitator signs.
- The transaction fee payer MUST equal `extra.feePayer`.
- The complete required-signer set MUST equal the distinct addresses in
  `{ payload.from, extra.feePayer }`. No other signature may be required.
- The `payload.from` signature MUST be present and valid before the facilitator
  signs. The facilitator MUST add or replace only its own `extra.feePayer`
  signature slot.
- Outside the canonical `open` account positions defined below,
  `extra.feePayer` MUST NOT appear in any instruction's account list or as an
  invoked program. If two requirements-bound roles intentionally have the same
  address (for example `feePayer == receiverAuthorizer`), each occurrence in
  its prescribed `open` position is permitted.

##### Top-level instruction layout

The top-level instructions MUST consist only of the following ordered regions:

1. In a legacy or version-0 transaction, an optional Compute Budget prefix
   containing at most one `SetComputeUnitLimit` instruction and at most one
   `SetComputeUnitPrice` instruction. If both are present,
   `SetComputeUnitLimit` MUST precede `SetComputeUnitPrice`. A version-1
   transaction carries its compute budget in the message config and MUST NOT
   contain this prefix.
2. Exactly one payment-channels `open` instruction.
3. An optional suffix of at most four instructions, each invoking either
   Lighthouse (`L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95`) or SPL Memo
   (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`). The suffix MUST contain
   at most three Lighthouse instructions. Phantom injects up to three
   Lighthouse assertions; Solflare injects two. The Memo instruction ensures
   transaction uniqueness across concurrent opens with identical parameters.
   Clients MUST include a Memo instruction containing either the value of
   `extra.memo` (when present) or a random nonce (at least 16 bytes,
   hex-encoded for UTF-8 compliance).

No other top-level instruction or program is allowed. In particular, another
payment-channels instruction, an arbitrary wallet program, or a duplicate
`open` MUST cause rejection.

When present, Compute Budget instructions:

- MUST invoke `ComputeBudget111111111111111111111111111111`;
- MUST use only discriminator `2` (`SetComputeUnitLimit`, exactly 5 data bytes)
  or discriminator `3` (`SetComputeUnitPrice`, exactly 9 data bytes);
- MUST set a compute-unit limit no greater than `400000`; and
- MUST set a compute-unit price no greater than `5000000` microlamports per
  compute unit (5 lamports per compute unit).

A sponsor MAY apply a stricter local policy for compute-unit limit, compute-unit
price, and required-signature count (operator-configurable caps), but MUST NOT
admit a compute-unit limit above `400000` or a compute-unit price above
`5000000` microlamports.

In a version-1 transaction the same caps apply to the message config values
instead (see [Transaction versions](#transaction-versions)): `computeUnitLimit`
(bit 2) MUST be set and MUST NOT exceed `400000`, `loadedAccountsDataSizeLimit`
(bit 3) MUST be set, and `priorityFee` (bits 0 and 1, total lamports) MUST
satisfy `priorityFee * 1000000 <= 5000000 * computeUnitLimit`, evaluated without
overflow. A version-1 transaction that contains a Compute Budget instruction
MUST be rejected (an x402 sponsor rule; the runtime treats such instructions as
no-ops).

Lighthouse and Memo instructions are allowed only in the optional suffix and
MUST NOT reference `extra.feePayer` as an account or as the invoked program.
If `extra.memo` is present, the facilitator MUST verify that exactly one Memo
instruction exists in the suffix and that its data matches `extra.memo`
encoded as UTF-8. A sponsor MAY apply a stricter local policy, including
rejecting all optional instructions, but MUST NOT admit instructions outside
this allowlist or relax the absolute compute-budget ceilings above.

##### Canonical `open` instruction

The `open` instruction MUST invoke the canonical payment-channels program for
the selected network, use discriminator `1`, contain exactly the following 14
account positions in order, and contain no remaining accounts:

| Position | Account role | Required binding | Required privileges |
|---:|---|---|---|
| 0 | `payer` | `payload.from` | writable, signer |
| 1 | `rent_payer` | `extra.feePayer` | writable, signer |
| 2 | `payee` | `extra.feePayer` | read-only role |
| 3 | `mint` | `requirements.asset` | read-only |
| 4 | `authorized_signer` | `extra.receiverAuthorizer` | read-only role |
| 5 | `channel` | `payload.channelId` | writable |
| 6 | `payer_token_account` | ATA derived from `payload.from`, `asset`, and `extra.tokenProgram` | writable |
| 7 | `channel_token_account` | ATA derived from `payload.channelId`, `asset`, and `extra.tokenProgram` | writable |
| 8 | `token_program` | `extra.tokenProgram` | read-only |
| 9 | `system_program` | `11111111111111111111111111111111` | read-only |
| 10 | `rent` | `SysvarRent111111111111111111111111111111111` | read-only |
| 11 | `associated_token_program` | `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL` | read-only |
| 12 | `event_authority` | canonical event-authority PDA for the payment-channels program | read-only |
| 13 | `self_program` | canonical payment-channels program id | read-only |

Solana message compilation deduplicates equal public keys and unions their
privileges. Therefore a read-only role at position 2 or 4 MAY be effectively
writable and/or a signer when it equals another requirements-bound role (as
`payee == rent_payer` always does in this profile); that expected privilege
union MUST NOT itself cause rejection. No account outside the writable roles in
the table (including an intentional equal-key union) may be writable.

The facilitator MUST fully decode the canonical `open` instruction data, reject
truncated data or trailing bytes, and enforce every field binding defined in
section 4.2, including the exact deposit, salt, open slot, grace period,
distribution, and rederived channel PDA.

The server/facilitator MUST, in order:

0. Reject any client-supplied `payload.voucherSignature` or `payload.type`.
   `voucherSignature` is claim-only and server-owned; presence on the client
   payload (including an empty string or `undefined` value) MUST fail with
   `invalid_upto_svm_payload_unexpected_voucher`. `type` is per-settle and
   not part of the client authorization; presence on the client payload MUST
   fail with `invalid_upto_svm_payload_type`.
1. Confirm `payload.maxAmount` equals deposit-phase `requirements.amount`.
2. Confirm `network`, `asset` (mint), `tokenProgram`, and `payTo` match the
   selected requirements.
3. Confirm `extra.feePayer` is the sponsor key that will co-sign the
   transaction, `extra.receiverAuthorizer` is the server's configured receiver
   authorizer or the facilitator's advertised authorizer, and
   `extra.withdrawDelay` is an integer greater than zero.
4. Confirm the channel account does not already exist. If it does, reject with
   `invalid_upto_svm_channel_already_open`. Deposit settle MUST open the
   channel itself for this authorization; out-of-band opens, prior deposits,
   and replay of an already-opened `channelId` MUST NOT succeed. Handler
   failure after a successful deposit is recovered by the zero-amount cancel /
   refund claim settle (Phase 4), not by re-accepting the same deposit.
5. Confirm `payload.channelId` equals the PDA derived from `from`,
   `extra.feePayer`, `asset`, `extra.receiverAuthorizer`, `nonce`, and
   `openSlot` under the canonical program id.
6. Validate `openTransaction` against the complete acceptance policy above.
7. Validate `validAfter <= now < expiresAt` and reject `expiresAt == 0`.
   Reject when `maxTimeoutSeconds` or remaining `expiresAt - now` exceeds the
   facilitator's `maxChannelLifetimeSecs`, or when `expiresAt` is later than
   `now + maxTimeoutSeconds` (plus clock skew). After acceptance, abandon-close
   MUST NOT run before `expiresAt`.
8. Confirm settlement readiness before co-signing/broadcasting `open`. The
   facilitator MUST confirm that the expected settlement path can succeed for
   the challenge-bound mint, token program, payer, treasury, and
   distribution recipients — so deposit fails without escrowing when
   settlement accounts are unusable. This is implemented through
   - **Simulation (optional):** a facilitator-built composite of `open`,
     `settle_and_seal` with `has_voucher = 0`, and `distribute`.
   - **Targeted checks (required for the payer, treasury and recipient ATAs):**
     derive and inspect the settlement ATAs (payer refund, treasury,
     recipient tails) and other accounts the program will require on
     `distribute`, rejecting when missing, wrong owner/mint, frozen, or
     otherwise unusable. The `payee` ATA needs no such check: its share is
     zero, so the program validates only its address.

   Simulation does not catch an unusable payer or recipient ATA: `distribute`
   sends its share to the treasury without failing. The resource server MUST
   provision the canonical `payTo` ATA before advertising these requirements.
9. Co-sign, broadcast, and wait until the channel account is confirmed `Open`.
10. Confirm the freshly opened channel binds the challenge:
    `channel.deposit == maxAmount` (exact, not `>=`: `top_up` can raise an open
    channel's deposit, so equality keeps the x402 ceiling enforced),
    `channel.status == Open`, `channel.mint == asset`,
    `channel.payee == channel.rent_payer == extra.feePayer`,
    `channel.authorized_signer == extra.receiverAuthorizer`,
    `channel.grace_period == extra.withdrawDelay`,
    `channel.open_slot == payload.openSlot`, and `distribution_hash` matches
    the intended `payTo` distribution.

On failure the server returns `402` (or `412` for the open precondition) without
serving the resource.

### Phase 4 - Settlement (after resource execution, before serving the response)

Settlement happens after the resource server executes the metered work and
before it returns the response to the client. The overall order is
`settle(deposit)` → resource execution → `settle(claim)` → serve. Phase 3's
`open` has already escrowed the ceiling, so the client is never charged before
the resource runs, and the resource server determines the final charge only once
execution completes.

#### Server-initiated `/settle` request

The resource server initiates the claim settle by sending the facilitator a
`settle` request. It reuses the same x402 settle envelope. Relative to the
deposit settle: `paymentRequirements.amount` carries the actual metered charge,
and the resource server attaches a `receiverAuthorizer` voucher signature to
`paymentPayload.payload` when it owns the key. Because `settle` is
unauthenticated, that voucher is REQUIRED on every self-managed claim settle —
including a zero-amount settlement or refund — and is what proves the request
came from the server.

| Field | Value |
|---|---|
| `x402Version` | `2`. |
| `paymentPayload` | The client authorization from `PAYMENT-SIGNATURE` (see section 4.2), carrying the signed ceiling (`maxAmount`, `deposit`), `channelId`, `expiresAt`, and the `open` transaction, plus the settle-time `payload.type` and, when the server owns the key, `payload.voucherSignature` (see below). `voucherSignature` is included when the server owns the receiver-authorizer key; omitted when the channel delegates receiver authorization to the facilitator, which signs before submitting. |
| `paymentRequirements` | The selected requirements with `amount` set to the **actual** metered charge for this request (`actual <= maxAmount`). Every other requirement field (`network`, `asset`, `payTo`, `extra`) is unchanged. |

The actual charge travels on `paymentRequirements.amount`; the signed ceiling
stays in `paymentPayload.payload.maxAmount` / `deposit`. The voucher is **not**
part of the client's `PAYMENT-SIGNATURE` payload — the client signs only
`open`. Instead the server-controlled `receiverAuthorizer` signs it after
metering, and the resource server attaches it to the settle-time
`paymentPayload.payload` as `voucherSignature`:

- `voucherSignature` is the base58 Ed25519 signature by `receiverAuthorizer`
  over the voucher message defined in section 4.2
  (`0x56 0x01 || channelId || u64(cumulativeAmount).le || i64(expiresAt).le`),
  with `cumulativeAmount == paymentRequirements.amount` (which MAY be `0`).
- It is REQUIRED on every settle request when the server owns the key. The
  facilitator holds only `feePayer` / `payee` and cannot produce it; because
  `settle` is unauthenticated, the voucher is the facilitator's only proof that
  the request came from the server, and it authorizes both nonzero settlement
  and zero-amount refunds (see
  [Security Properties](#8-security-properties)).
  If the channel delegates receiver authorization to the facilitator, the
  server omits it and the facilitator signs before submitting.

The application result determines the settled amount:

- **Resource executed successfully** (application status `< 400`): the resource
  server sets `paymentRequirements.amount` to the actual metered charge
  (`0 <= actual <= maxAmount`) and signs a `voucherSignature` for that amount.
- **Resource execution failed or aborted after deposit**: the server MUST
  NOT charge for work it did not deliver. It settles the request as a refund by
  setting `paymentRequirements.amount` to `0` and signing a `voucherSignature`
  for `0`, which drives the zero-charge close path — `settle_and_seal` with
  `has_voucher = 0`, then `distribute` — and refunds the full deposit to the
  client. The zero-amount voucher still authenticates the request; the server
  SHOULD settle this refund promptly rather than leaving the channel open and
  relying on the client's `request_close` escape hatch.

Example `settle` request wire shape (partial settlement after successful
execution):

```json
{
  "x402Version": 2,
  "paymentPayload": {
    "x402Version": 2,
    "accepted": {
      "scheme": "upto",
      "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      "amount": "10000"
    },
    "payload": {
      "from": "<buyer>",
      "maxAmount": "10000",
      "deposit": "10000",
      "channelId": "<channel-pda>",
      "expiresAt": 1893456000,
      "authorizedSigner": "<receiverAuthorizer>",
      "openTransaction": "<base64>",
      "voucherSignature": "<base58 ed25519 receiverAuthorizer sig over (channelId, 1858, expiresAt)>"
    }
  },
  "paymentRequirements": {
    "scheme": "upto",
    "network": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    "asset": "<mint>",
    "payTo": "<server-cold-wallet>",
    "amount": "1858"
  }
}
```

Here the client signed a `10000` ceiling; the server metered `1858` units and
signed a voucher for `1858`, so the facilitator verifies `voucherSignature`
against `receiverAuthorizer`, settles `1858` to `payTo`, and refunds `8142` to
the client. A refund `settle` request after a `>= 400` failure is identical
except `paymentRequirements.amount` is `"0"` and `voucherSignature` signs
`cumulativeAmount == 0` (still required, to authenticate the request).

#### Facilitator settlement procedure

On a `settle` request the facilitator MUST:

1. Re-verify the authorization against the signed ceiling (`maxAmount` /
   `deposit`), not against `paymentRequirements.amount`.
2. Assert `paymentRequirements.amount <= maxAmount`. On violation, fail with
   `invalid_upto_svm_payload_settlement_exceeds_amount`.
3. Authenticate the request. Confirm
   `payload.authorizedSigner == extra.receiverAuthorizer` and that both equal
   the channel's onchain `authorized_signer` (committed at `open`). When
   `voucherSignature` is present, verify it as a valid Ed25519 signature by
   that key over the section 4.2 voucher message, reconstructed from
   `channelId`, `cumulativeAmount == paymentRequirements.amount` (which MAY be
   `0`), and the payload `expiresAt`. Reject the settle when the authorizer
   binding fails or when the voucher is invalid. When `voucherSignature` is
   absent, the channel MUST be delegated to this facilitator; authenticate
   that the caller matches the identity bound to this `channelId` at deposit
   and sign the voucher, or reject with
   `invalid_upto_svm_authorizer_not_configured`,
   `invalid_upto_svm_authorizer_address_mismatch`,
   `invalid_upto_svm_delegated_auth_store`, or
   `invalid_upto_svm_delegated_settle_unauthenticated`. Then apply
   it onchain:
   - For `actual > 0`, carry the verified voucher in the Ed25519 precompile that
     precedes `settle_and_seal` (`has_voucher = 1`).
   - For `actual == 0` (including the `>= 400` refund path), the voucher
     authenticates the request only; `settle_and_seal` uses `has_voucher = 0`
     because the program requires `settled < cumulative_amount`.
   In both cases, the `settle_and_seal` transaction MUST be signed by
   `extra.feePayer` as channel `payee`; the server's only signature is the
   voucher, never a transaction. In delegated mode the facilitator MUST bind
   the authenticated caller identity to the `channelId` at the deposit settle,
   before broadcasting `open`, and MUST reject a claim settle whose
   authenticated caller does not match that binding. A failure to read that
   binding from the store MUST reject with
   `invalid_upto_svm_delegated_auth_store` and MUST NOT broadcast.
4. For `actual > 0`, confirm again that the `payTo` ATA is usable, and reject
   with `invalid_upto_svm_settlement_simulation` without broadcasting when it
   is not. The server can retry the same claim once the ATA is usable, while
   the channel is still `Open` and before `expiresAt`. An unusable payer ATA
   MUST NOT block the claim: only the payer's own refund is at stake, and
   rejecting would let a payer withhold the payment.
5. Sign as transaction `feePayer` and channel `payee`, broadcast the final
   transaction, and confirm a successful `distribute`. The usual bundle is
   Ed25519 precompile (for nonzero actual), `settle_and_seal`, then
   `distribute`.

`settle_and_seal` only locks the settled watermark and moves status to
`Sealed`. `distribute` is the instruction that pays `payTo`, refunds
`deposit - actual` to the payer, closes the escrow token account, and advances
the channel to its cleanup state. `SettlementResponse.transaction` MUST identify
the confirmed transaction containing that final `distribute`. For the
`actual == 0` refund path, `distribute` moves no funds to `payTo` and returns
the full deposit to the client.

#### Facilitator-built transactions

`extra.transactionVersions` governs only the client-supplied `open` message.
The claim settlement (`settle_and_seal` + `distribute`) and the later
`reclaim` are built and signed by the facilitator alone, so their message
version is the facilitator's choice:

- The facilitator MAY build any message version the network supports. A
  version-1 transaction it builds MUST set both `computeUnitLimit` (bit 2) and
  `loadedAccountsDataSizeLimit` (bit 3) of its `TransactionConfigMask` (an
  unset value requests 0). It SHOULD set them to
  values sized for the transaction rather than the runtime maxima.
- The claim settlement carries one channel per transaction and fits either
  version. Only `reclaim` batches: its size MUST be derived from the serialized
  transaction (1232 bytes for legacy and version 0, 4096 bytes for version 1),
  the 64 static account keys and the 64 top-level instruction limit, never
  from a fixed count. Informative capacity, with the fee payer (which is also
  the shared `rent_payer`) and the program as the two shared account keys:
  each `reclaim` adds one account and one instruction (~38 bytes), for about
  26 channels per legacy or version-0 transaction and 62 per version-1
  transaction, where the 64 account-key limit binds.

### Duplicate Settlement Mitigation

Exact SVM replays a client-built transfer transaction. Concurrent `/settle`
calls with the same payload typically observe the same successful signature
because Solana deduplicates identical transactions. `upto` has the same
HTTP-vs-ledger gap on both escrow settles:

- **Deposit (`open`):** concurrent deposit settles can all observe
  `channelExists == false`, co-sign the same client `openTransaction`, and each
  observe Solana's idempotent success for that open — unlocking the protected
  resource more than once against a single deposit. Separately, a later deposit
  settle after the channel account is confirmed MUST fail with
  `invalid_upto_svm_channel_already_open` (Phase 3); the cache alone is not
  durable across restarts, replicas, or the cache TTL.
- **Claim (`settle_and_seal` + `distribute`):** the facilitator builds the
  settlement transaction at settle time. Same voucher and blockhash → Solana
  deduplicates, but every `/settle` caller can still observe success. Different
  vouchers or a fresh blockhash → one seals; the others fail after broadcast and
  waste facilitator fees.

Facilitators MUST therefore maintain a short-term, in-memory settlement cache
keyed by settle phase and channel. `<network>` is the CAIP-2 network from
`paymentRequirements.network` and `<channelId>` is the Base58 channel PDA from
the payload:

| Settle | Cache key | When to check |
|---|---|---|
| Deposit | `upto:deposit:<network>:<channelId>` | After the channel-does-not-exist check succeeds, before simulating or broadcasting `open` |
| Claim | `upto:<network>:<channelId>` | After voucher authentication and open-channel rebind succeed, before broadcasting settlement |

Deposit and claim MUST use distinct keys so a successful deposit does not block
the later claim settle for the same channel.

Before the phase's broadcast:

1. Derive the phase's canonical cache key.
2. If the key is already present in the cache, reject with
   `duplicate_settlement` and MUST NOT broadcast.
3. If the key is not present, insert it into the cache and proceed with
   broadcast.
4. Evict entries older than 120 seconds (approximately twice the Solana
   blockhash lifetime of ~60–90 seconds). Deposit settles that fail the
   already-open check, and claim settles that fail voucher authentication or
   channel rebind, MUST NOT insert into the cache.

## 6. Asynchronous Recovery and Channel Discovery

Channel discovery is onchain. A client can discover channels for which it
provided the deposit by querying channel accounts whose `payer` equals the
client key. A facilitator or other fee/rent sponsor can discover every channel
for which it fronted rent by querying accounts whose `rent_payer` (or,
equivalently in this scheme, `payee`) equals its key. A server can query
`authorized_signer` to find channels it is able to settle. Local storage is
therefore an optimization, not the source of truth for channel lifecycle or
rent recovery.

Implementations MAY retain a local index for request correlation, worker leases,
and response history. They MUST be able to rebuild the onchain portion of that
index after local state loss, including at worker startup and periodically while
they sponsor rent or operate channels.

### 6.1 Discovery RPC

Implementations MUST use `getProgramAccounts` against the canonical
payment-channels program for the selected network. The channel account layout
targeted by this scheme is fixed at 256 bytes. Its public-key field offsets are:

| Channel field | Offset | Discovery use |
|---|---:|---|
| `payer` | 88 | Client deposit/channel recovery |
| `payee` | 120 | Facilitator/sponsor lifecycle recovery (`payee == feePayer` in this scheme) |
| `authorized_signer` | 152 | Server settlement-authority recovery |
| `rent_payer` | 216 | Facilitator/sponsor rent recovery |

For example, a facilitator discovers channels for which it paid rent using a
base58-encoded public key in a `memcmp` filter:

```json
{
  "encoding": "base64",
  "commitment": "confirmed",
  "filters": [
    { "dataSize": 256 },
    { "memcmp": { "offset": 216, "bytes": "<feePayer>" } }
  ]
}
```

The client uses the same request with `offset: 88` and its payer key. An
implementation MAY add one of the other listed filters to narrow its result
set. It MUST decode each returned account with the program's supported channel
codec and reject an account whose owner, discriminator, version, length, or PDA
does not match the selected program and its decoded channel fields. In
particular, the implementation MUST rederive the PDA from `payer`, `payee`,
`mint`, `authorized_signer`, `salt`, and `open_slot` before treating the account
as a recovered channel. Implementations MUST NOT rely on these byte offsets for
an unsupported future channel-account version.

### 6.2 Asynchronous recovery flow

The scan is asynchronous maintenance work, not part of the paid HTTP request.
An implementation that has lost its local state, or that resumes after a
restart, MUST perform the following flow:

1. Query and decode its matching channel accounts as described above, then
   upsert the validated account address and its current status into a local work
   queue. The queue is disposable; a later scan is always able to reconstruct
   it from chain state.
2. Before submitting an action, refetch the channel and revalidate its status.
   Multiple workers and normal user activity can change a channel between the
   scan and submission. A transition failure caused by stale state MUST cause
   the worker to refetch and reclassify the channel, rather than assuming that
   cleanup failed.
3. For an `Open` channel, the server may resume settlement only when it has
   recovered the application metering result and can produce the required
   `receiverAuthorizer` voucher. Otherwise it MUST NOT invent a nonzero
   charge. A facilitator that has lost the deposit-time binding MUST NOT
   sign a delegated voucher and takes the zero-charge close path instead.
   The facilitator, as payee, may perform the no-voucher, zero-charge
   close path (`settle_and_seal` with `has_voucher = 0`, then `distribute`,
   then `reclaim`) on its own; before doing so it SHOULD wait until
   `expiresAt` (plus optional grace). Abandon MUST NOT run before the
   `expiresAt` accepted at deposit (`maxChannelLifetimeSecs` is verify/deposit only).
   The client may instead begin its `request_close` escape hatch.
4. For a `Closing` channel, schedule a recheck when the recorded grace period
   expires. The facilitator can still `settle_and_seal` during that period,
   carrying the server's final voucher if one exists; after it, the normal
   `seal`, payer withdrawal, and distribution path applies.
5. For a `Sealed` channel, submit or relay the remaining distribution/withdrawal
   actions permitted by the channel state. For a `Distributed` channel, schedule
   `reclaim` after its open-slot reclaim gate. `reclaim` is permissionless, but
   the program returns the recovered SOL rent only to the recorded `rent_payer`.

A fee/rent sponsor has discovery, relay, and lifecycle capability, but no
payment authority: as `payee` it can close a channel at its current settled
watermark, but it cannot create a nonzero settlement or redirect funds — those
require the server-controlled `receiverAuthorizer` voucher and the
distribution committed at `open`. Likewise, onchain recovery does not
reconstruct application-specific
metering, request/response correlation, or an unpersisted settlement voucher.
Those records MAY be kept offchain; if they are lost, the server MUST take the
conservative no-charge or client-initiated close path rather than charging based
on a guess.

## 7. Error Codes

Standard x402 codes apply. Scheme-specific:

- `invalid_upto_svm_payload_unexpected_voucher` - client supplied
  `voucherSignature` on deposit settle (claim-only field).
- `invalid_upto_svm_payload_settlement_exceeds_amount` - actual amount exceeds
  the signed ceiling.
- `invalid_upto_svm_settlement_simulation` - a settlement account was missing
  or unusable, or the settlement-readiness simulation (`open` + settle +
  distribute, or settle-only) failed. Nothing was broadcast.
- `invalid_upto_svm_channel_broadcast` - co-sign, send, or confirm of the channel
  `open` transaction failed.
- `invalid_upto_svm_channel_state` - confirmed channel account is missing or does
  not match challenge-bound terms (also returned from claim settle when re-bind
  fails).
- `invalid_upto_svm_channel_already_open` - deposit settle found an existing
  channel account for `payload.channelId`; the authorization is already in use
  or was opened outside this deposit settle.
- `invalid_upto_svm_payload_channel_lifetime_exceeded` - `maxTimeoutSeconds` or remaining
  payload `expiresAt` exceeds the facilitator's `maxChannelLifetimeSecs`.
- `invalid_upto_svm_payload_expires_at_mismatch` - payload `expiresAt` is later
  than `now + maxTimeoutSeconds` (plus allowed clock skew).
- `duplicate_settlement` - the settlement cache already holds this settle phase
  for the channel; a concurrent or replayed deposit or claim settle MUST NOT
  broadcast.
- `invalid_upto_svm_payload_type` - client supplied `type` on the
  `PAYMENT-SIGNATURE` payload, or a delegated settle is missing `type`.
- `invalid_upto_svm_authorizer_not_configured` - claim settle omitted
  `voucherSignature` but this facilitator has no advertised `receiverAuthorizer`.
- `invalid_upto_svm_authorizer_address_mismatch` - delegated claim settle
  `authorizedSigner` / `extra.receiverAuthorizer` does not equal the
  facilitator's advertised authorizer.
- `invalid_upto_svm_delegated_auth_store` - delegated claim settle failed to
  read the deposit-time identity binding from the facilitator store.
- `invalid_upto_svm_delegated_settle_unauthenticated` - delegated deposit or
  claim settle could not resolve a caller identity, or the claim identity does
  not match the identity bound at deposit.
- `CHANNEL_REQUIRED` (with `412`) - no open channel and no valid
  `openTransaction` that can be co-signed, broadcast, and confirmed before
  serving the resource.

## 8. Security Properties

- **No overcharge.** Capped by the onchain `deposit`; verifier requires
  `deposit == maxAmount`.
- **No redirection.** The distribution fixed at `open` sends settled funds to
  `payTo`, and the program re-checks `distribution_hash` at `distribute`. The
  program sends the share of a missing or unusable token account to the treasury
  instead. The facilitator checks for this before escrowing (Phase 3) and again
  before the claim (Phase 4). An account that becomes unusable after the second
  check can still be redirected, so the resource server MUST keep its `payTo`
  ATA usable until the claim settles.
- **Authenticated settlement.** A third-party facilitator is `feePayer` /
  `rent_payer` / zero-share `payee`. It cannot sign vouchers, so it cannot
  settle any nonzero amount; that requires the server-controlled
  `receiverAuthorizer`. Because the `settle` endpoint is unauthenticated, every
  self-managed server-initiated settle — including a zero-amount refund — MUST
  carry a `receiverAuthorizer` voucher over its `channelId`, amount, and
  `expiresAt`; the facilitator rejects a settle with a missing or invalid
  voucher, so an arbitrary caller cannot force a premature seal or refund on a
  channel. The facilitator's `settle_and_seal` authority only freezes the
  watermark and triggers the program-fixed payout to `payTo` and refund to the
  client. When the server owns the key the voucher is the consent; when it
  delegates, the facilitator MUST authenticate that each claim settle
  originates from the service whose deposit settle opened the channel (SIWX,
  JWT, or an API credential correlated across the two settles) and MUST NOT
  advertise a `receiverAuthorizer` otherwise.
- **Facilitator rent recovery.** Because the facilitator is the channel
  `payee`, it can always run `settle_and_seal` (`has_voucher = 0`), then
  `distribute`, then `reclaim` on its own. A colluding client/server pair
  cannot strand the facilitator's rent by opening channels and leaving them
  unsealed.
- **Facilitator early-close exposure (server side).** A facilitator that
  seals before the server settles freezes the watermark, and the unsettled
  remainder is refunded to the client — a facilitator colluding with the
  client could claw back payment for a served resource. The server already
  trusts the facilitator to co-sign and broadcast its settlements; this
  extends that trust to settlement liveness. The server MUST bound its
  exposure by settling promptly after serving the resource, and SHOULD treat
  unsettled voucher value as facilitator credit risk. During a
  client-initiated `Closing` grace period, only the facilitator can commit
  the final voucher.
- **No replay.** Each authorization is one request and one channel. Deposit
  settle MUST reject an already-existing channel account
  (`invalid_upto_svm_channel_already_open`) and MUST dedup in-flight deposit
  settles via the short-term cache so concurrent opens cannot each observe
  success against one deposit. Vouchers are scoped to `channelId`, monotonic in
  `cumulativeAmount`, and the x402 flow seals and distributes the channel once
  for the request. `openSlot` is part of the channel PDA derivation for the
  current program version. See
  [Duplicate Settlement Mitigation](#duplicate-settlement-mitigation).
- **Client gaslessness.** The client supplies the stablecoin deposit and signs
  `open`; `feePayer` signs the transaction and funds SOL fees/rent. The
  verifier MUST enforce the Phase 3 `openTransaction` acceptance policy so the
  client-signed transaction cannot debit `feePayer` beyond fees and the
  intended channel/escrow rent.
- **Client escape hatch.** `withdrawDelay` is server-defined and fixed at
  `open`. If the server does not settle, the payer can start forced close with
  `request_close`, wait the grace period, then recover unspent deposit through
  `seal` and `withdraw_payer` / `distribute`.
- **Time-bounded settlement.** `expiresAt` is enforced by the program for
  nonzero vouchers; `validAfter` is offchain verification policy. These bound
  when a metered settlement may land, but they are not client-signed terms.
  Facilitators MAY reject verify/deposit above `maxChannelLifetimeSecs`; after
  acceptance, abandon-close SHOULD wait until that `expiresAt` (plus grace).
- **Metering trust.** As in the generic `upto` spec, the client trusts the
  server to meter honestly within the ceiling. The ceiling, recipient, and
  replay properties are enforced by signatures and the onchain program.

## 9. Out of Scope

Multi-settlement streaming or long-lived channels reused across many requests
are served by [`batch-settlement`](../batch-settlement/scheme_batch_settlement.md). `upto` settles at
most once per authorization.
