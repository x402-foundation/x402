# Scheme: `exact` on `Nano`

## Versions Supported

- ❌ `v1`
- ✅ `v2`

This specification targets x402 protocol version 2 (`x402Version: 2`) and uses the core `PaymentRequirements`, `PaymentPayload`, `SettleResponse` (`SettlementResponse`), and `VerifyResponse` types defined in [x402-specification-v2.md](../../x402-specification-v2.md).

## Supported Networks

This specification uses [CAIP-2](https://chainagnostic.org/CAIPs/caip-2)-formatted identifiers under the `nano` namespace:

- `nano:mainnet` — Nano mainnet (production network)
- `nano:beta` — Nano beta network (testing)

Wire messages MUST use one of these concrete network identifiers.

## Summary

The `exact` scheme on Nano is Nano's network binding to the [`transaction-proof`](./scheme_exact_transaction_proof.md) asset transfer method (`extra.assetTransferMethod: "transaction-proof"`, `extra.paymentFlow: "upfront"`), belonging to the **client-submitted (payment proof)** family of [`scheme_exact.md`](./scheme_exact.md#client-submitted-payment-proof).

The client broadcasts a feeless peer-to-peer Nano `state` send block transferring native Nano (`XNO`) directly to `payTo`, then presents its block hash under the `signature` binding mode. Once cemented by Open Representative Voting (ORV), a Nano send block has deterministic finality with zero reorganization window. The facilitator submits no transaction, holds no wallet keys, and pays no network fees.

Per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#network-bindings), this document defines only the Nano network binding and Nano's optional multi-payee split extension ([`extra.splits`](#multi-payee-splits-optional)). It does not redefine base payload shapes, binding objects, request-binding profiles (`http:1` / `mcp:1`), settle ordering, consumption key formats, or canonical error codes; implementations MUST follow [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md) for all shared rules.

Because `transaction-proof` uses the `upfront` payment flow, resource servers MUST invoke `/settle` directly and MUST NOT invoke `/verify` to authorize resource execution ([`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#payment-flow), [x402 v2 §6.1](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models), [§7.1](../../x402-specification-v2.md#71-post-verify)). Where a facilitator optionally exposes a read-only `/verify` endpoint for diagnostics or pre-flight inspection, `/verify` MUST follow the distinct `VerifyResponse` rules in [Facilitator `/settle` and Optional Read-Only `/verify`](#facilitator-settle-and-optional-read-only-verify).

## Network Binding

This section defines the Nano bindings required by [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#network-bindings).

### Canonical Encodings

| Value | Canonical Encoding |
| --- | --- |
| `transactionId` | 32-byte Nano block hash encoded as 64 uppercase hexadecimal characters (`^[0-9A-F]{64}$`) without `0x` prefix. The all-zeros hash (`0000000000000000000000000000000000000000000000000000000000000000`) MUST be rejected. |
| `payer`, `payTo` (and `splits[].payTo`) | 65-character lowercase Nano address matching `^nano_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$` that passes 5-byte Blake2b-40 checksum verification below. Legacy `xrb_` prefixes and uppercase characters MUST be rejected. |
| `asset` | `"XNO"` (exact uppercase ASCII string; Nano carries only its native asset). |
| `amount` | Base-10 positive integer string in `raw` (`1 XNO = 10^30 raw`), matching `^[1-9][0-9]*$` (no sign, decimal point, exponent, separator, or leading zero). |
| `depositMemo` | Not supported on Nano. `extra.depositMemo` MUST be rejected if present. |

Wire messages MUST use these canonical encodings directly in `PaymentRequirements`, `PaymentPayload`, binding objects, and consumption keys.

#### `raw` Arbitrary-Precision Arithmetic

Nano's maximum supply (`~1.33248297 × 10^38 raw`) exceeds IEEE-754 double precision (`2^53 - 1`). All roles MUST parse, sum, subtract, and compare `raw` amounts using arbitrary-precision integers (or unsigned 128-bit integers), NEVER floating-point numbers.

| Human Amount | Wire `amount` (`raw`) |
| --- | --- |
| `0.000001 XNO` | `"1000000000000000000000000"` |
| `0.001 XNO` | `"1000000000000000000000000000"` |
| `1 XNO` | `"1000000000000000000000000000000"` |

#### Nano Address Blake2b-40 Checksum Verification

Beyond syntax matching, every role MUST verify the mandatory 5-byte **Blake2b-40** checksum of every Nano address (`payTo`, `payer`, and `splits[].payTo`):

1. Decode the 52 Nano-base32 characters following `nano_` (alphabet `13456789abcdefghijkmnopqrstuwxyz`, 260 bits total). Require the 4 leading padding bits to be zero and extract the remaining 256 bits as the 32-byte Ed25519 public key `A`.
2. Compute `checksum = BLAKE2b-40(A)` (unkeyed 5-byte [RFC 7693](https://www.rfc-editor.org/rfc/rfc7693.html) BLAKE2b digest) and reverse its byte order.
3. Encode the reversed 5 bytes into 8 Nano-base32 characters and require exact byte-for-byte equality with the final 8 characters of the address.

### Supported Binding Modes

This base Nano binding supports **`signature`** only (`bindingModes: ["signature"]`). Facilitators implementing this specification MUST advertise `kinds[].extra["transaction-proof"].bindingModes` as `["signature"]` in `/supported` and MUST reject any request whose resolved `extra.bindingMode` is not `"signature"` with `invalid_exact_transaction_proof_binding_mode`.

- **`signature` (default when `extra.bindingMode` is omitted):** Supported. Usable with static `402` responses and a shared `payTo`. The debited account (`block_account` on the confirmed send block) signs the `UTF8(JCS(binding))` bytes from [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#1-signature-default) using Nano's Ed25519-Blake2b-512 primitive ([Signature](#signature)).
- **`commitment`:** **Unsupported on `nano:*` and MUST be rejected** with `invalid_exact_transaction_proof_binding_mode`. Nano universal `state` send blocks have a fixed schema (`account`, `previous`, `representative`, `balance`, `link`, `signature`, `work`) and provide no free 32-byte memo, calldata, or payload carrier for a commitment.
- **`instrument`:** **Not defined by this base specification and MUST be rejected** with `invalid_exact_transaction_proof_binding_mode` under this specification. Per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#3-instrument), a specification that uses `instrument` mode MUST specify how the single-use instrument is allocated, the format and verification of its off-chain credential, and how the resource server matches the resolved `accepted.payTo` (and `accepted.amount` if resolved by the challenge) on retry. A facilitator MUST NOT advertise `"instrument"` in `bindingModes` under this specification unless a companion single-use `payTo` allocation specification defines the allocation protocol, off-chain credential format and verification, and resource-server retry-matching rules. (Because Nano `state` blocks carry no memo or destination tag, `extra.depositMemo` is unsupported on `nano:*` regardless.)

### Signature

In `signature` mode, `payload.signature` MUST be a 64-byte signature encoded as 128 uppercase hexadecimal characters (`^[0-9A-F]{128}$`) without `0x` prefix, produced by `payload.payer` over the exact `bindingBytes = UTF8(JCS(binding))` defined in [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#1-signature-default) (with no byte-order mark or trailing newline).

Nano accounts use **Ed25519-Blake2b-512** (Twisted Edwards curve Edwards25519 per [RFC 8032](https://www.rfc-editor.org/rfc/rfc8032.html), substituting unkeyed 64-byte **BLAKE2b-512** per [RFC 7693](https://www.rfc-editor.org/rfc/rfc7693.html) for SHA-512 in every hash operation). Implementers MUST NOT use standard SHA-512 Ed25519 verification routines, which will fail for Nano keys and signatures.

- **Signing (`sk`, 32-byte private key; `M = bindingBytes`):**
  1. Compute `h = BLAKE2b-512(sk)` (64 bytes). Clamp the lower 32 bytes (`h[0] &= 248`, `h[31] &= 127`, `h[31] |= 64`) to form little-endian scalar `a`, compute compressed public key `A = [a]B` (32 bytes), and set `prefix = h[32..63]`.
  2. Compute `r = BLAKE2b-512(prefix || M) mod L` (64-byte digest interpreted as little-endian unsigned integer modulo curve order `L = 2^252 + 27742317777372353535851937790883648493`), and `R = [r]B` (32 bytes).
  3. Compute `k = BLAKE2b-512(R || A || M) mod L` (little-endian).
  4. Compute `S = (r + k * a) mod L` (32-byte little-endian). Output `R || S` as 128 uppercase hex characters.
- **Verification (`payload.payer`, `M = bindingBytes`, `payload.signature`):**
  1. Validate `payload.payer` syntax and Blake2b-40 checksum, and extract its 32-byte compressed public key `A` (which MUST equal the confirmed send block's `block_account` in step 3).
  2. Decode `payload.signature` into 32-byte `R` (first 32 bytes) and 32-byte unsigned little-endian integer `S` (final 32 bytes). Require canonical scalar range `0 <= S < L` (reject if `S >= L` to prevent signature malleability) and canonical 32-byte Edwards25519 point decoding of both `A` and `R` ([RFC 8032 §5.1.7](https://www.rfc-editor.org/rfc/rfc8032.html#section-5.1.7); reject non-canonical `y >= p` encodings, `x == 0` with the sign bit set to `1`, and encodings with no valid curve solution).
  3. Reject small-order torsion points and enforce prime-order subgroup membership on `A`: let `O` be the Edwards25519 identity point; reject if `[8]A == O`, `[8]R == O`, or `[L]A != O`.
  4. Compute `k = BLAKE2b-512(R || A || M) mod L` (little-endian).
  5. Accept if and only if the strict cofactorless verification equation `[S]B == R + [k]A` holds (facilitators MUST NOT accept the unguarded cofactored equation `[8][S]B == [8]R + [8][k]A`). Otherwise reject with `invalid_exact_transaction_proof_signature`.

Because `M = UTF8(JCS(binding))` is always strictly longer than 32 bytes and carries `"domain":"x402:exact:transaction-proof:1"`, a `transaction-proof` signature cannot collide with or be replayed as a Nano block signature (which signs a 32-byte BLAKE2b-256 block hash).

### Transfer Identification and Archival RPC Quorum

Nano has no smart-contract revert status: a valid `state` send block debits `block_account` and credits `contents.link_as_account` atomically upon ORV confirmation. Facilitators MUST query a quorum of **`>= 2` independent, continuously operating, synced archival Nano RPC nodes** using `block_info` (single payee) or `blocks_info` (with `extra.splits`) with `"json_block": "true"` (and `"include_not_found": "true"` when using `blocks_info` to distinguish missing hashes cleanly).

Let `expectedPayTo` and `expectedPrimaryRaw` be derived strictly from `paymentRequirements` (never from `accepted`), with `expectedPrimaryRaw = BigInt(amount) - sum(BigInt(splits[].amount))` when `extra.splits` is present or `BigInt(amount)` otherwise.

Evaluated across the queried archival RPC quorum for `payload.transactionId` (and every hash in `payload.splitTransactionIds` when `extra.splits` is present):

1. **Quorum unavailable, malformed RPC data, or field disagreement:** A node response is well-formed only if the transport succeeds without an RPC error (other than block-not-found), required block fields parse cleanly, and `local_timestamp` (when a block is observed and the field is present) is either `"0"` or a canonical base-10 positive integer string (`^[1-9][0-9]*$`). Any node returning a malformed, non-canonical, or non-integer `local_timestamp` (anything other than omitting the field, `"0"`, or `^[1-9][0-9]*$`) is treated as a non-well-formed RPC response under this quorum-health check. If fewer than `2` independent well-formed synced archival nodes remain, or if responding nodes observe the block but disagree on `subtype`, `contents.link_as_account`, `amount`, or `block_account`, the facilitator MUST fail closed with `unexpected_settle_error` on `/settle` (or `unexpected_verify_error` on optional read-only `/verify`). **Zero consumption keys may be claimed.**
2. **`"Block not found"` across quorum nodes:** If at least `2` independent archival nodes report `payload.transactionId` (or any hash in `payload.splitTransactionIds`) as unknown — `{"error": "Block not found"}` on `block_info`, or `{"error": "Block not found"}`, `{"error": "Blocks not found"}`, a missing entry in `"blocks"`, or an entry in `"blocks_not_found"` on `blocks_info` — the facilitator MUST return `invalid_exact_transaction_proof_transaction_not_found` (per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#error-codes)). **Zero consumption keys may be claimed or consumed.** The client MAY retry with the same payload once propagation completes.
3. **Observed but not yet ORV-cemented on quorum:** If at least one healthy archival node observes the block(s) without contradicting any other node on observed fields, but fewer than `2` independent archival nodes report `confirmed === "true"` for every required hash (including `confirmed === "false"` across quorum, or mixed propagation where one node observes the block while another still returns `{"error": "Block not found"}`), the facilitator MUST return `settlement_pending` (with `transaction` set to `payload.transactionId` and `network` set to `paymentRequirements.network` on `/settle`). **Zero consumption keys may be claimed or consumed.** The client SHOULD retry with the same payload without broadcasting another transfer.
4. **Quorum cemented (`confirmed === "true"` on `>= 2` independent archival nodes):** Verify all of the following for the primary block:
   - `subtype === "send"` (otherwise `invalid_exact_transaction_proof_transfer_mismatch`).
   - `contents.link_as_account === expectedPayTo` (otherwise `invalid_exact_transaction_proof_transfer_mismatch`).
   - `block.block_account` is a valid 65-character Blake2b-40 `nano_` address and `block.block_account === payload.payer` MUST hold (otherwise `invalid_exact_transaction_proof_transfer_mismatch`).
   - `BigInt(block.amount) >= expectedPrimaryRaw` (otherwise `invalid_exact_transaction_proof_insufficient_amount`).
   - When `extra.splits` is present, every split block MUST additionally satisfy [Multi-Payee Splits](#multi-payee-splits-optional).

### Finality and Proof Age

- **Finality event:** A Nano send block is final when `>= 2` independent, continuously operating, synced archival Nano RPC nodes report `confirmed === "true"` (cemented ORV election, zero reorganization window). Confirmation is independent of whether the recipient has published a corresponding `receive` block.
- **Proof age bound (fail-closed on `local_timestamp === "0"` or omitted):** Nano `state` blocks carry no on-chain consensus timestamp; `local_timestamp` in `block_info` / `blocks_info` records only when a node locally observed the block (and historical blocks acquired via ledger bootstrap return `"0"` or omit the field). Facilitators enforcing the proof age bound (with default clock-skew allowance `skew = 60` seconds per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#replay-and-retention)) MUST enforce all of the following on `payload.transactionId` (and every hash in `payload.splitTransactionIds` when `extra.splits` is present):
  1. **Malformed RPC data vs. `"0"` / omitted timestamps:** If a node returns a malformed, non-canonical, or non-integer `local_timestamp` (anything other than omitting the field, `"0"`, or a canonical base-10 positive integer string matching `^[1-9][0-9]*$`), treat that response as a non-well-formed RPC response under the [quorum health step](#transfer-identification-and-archival-rpc-quorum) (`unexpected_settle_error` on `/settle` or `unexpected_verify_error` on optional read-only `/verify` if fewer than `2` well-formed synced archival quorum nodes remain).
  2. **Counting timestamp nodes (`m >= 2`):** Among the well-formed confirmed quorum nodes, any node that omits `local_timestamp` or returns `"0"` (deterministic for historical or bootstrapped blocks) CANNOT establish block age and MUST be excluded from counting timestamp nodes. Let `{t_1, ..., t_m}` be the remaining positive integer Unix-epoch timestamps (`t_i > 0`, parsed from `^[1-9][0-9]*$`). If `m < 2`, fail closed with `invalid_exact_transaction_proof_expired`.
  3. **Explicit two-sided timestamp bounds:** Let `blockTime = min(t_i)` across `{t_1, ..., t_m}` (so a lagging or recently restarted node cannot extend an expired block's window). Accept if and only if BOTH inequalities hold:
     - `now <= min(t_i) + maxTimeoutSeconds + skew` (no counting quorum node observed the block before the proof-age window), AND
     - `max(t_i) <= now + skew` (no counting quorum node reports a future timestamp beyond the clock-skew allowance).
     If either inequality fails, reject with `invalid_exact_transaction_proof_expired`.

### Account Requirements

- **Payer:** MUST hold an opened Nano account with sufficient confirmed `XNO` balance (`>= amount`). Proof-of-work is computed by the client or a work peer; no monetary transaction fee is charged.
- **`payTo` (and `splits[].payTo`):** MAY be unopened accounts. Nano's block-lattice cements `send` blocks independently of recipient `receive` blocks. Under `signature` mode, `payTo` MUST receive `XNO` only through `transaction-proof` and MUST be served by a single facilitator (or facilitators sharing one consumption store), per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#resource-server).
- **Facilitator:** Requires `>= 2` independent, continuously operating, synced archival Nano RPC nodes and a shared restart-durable consumption store. The facilitator holds no wallet keys, submits no transactions, and spends no funds.

## `/supported`, `PaymentRequirements`, and `PaymentPayload`

### Facilitator `/supported` Advertisement

Facilitators advertise Nano `transaction-proof` support in `/supported` under `kinds[].extra["transaction-proof"]` (per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#paymentrequirements)) and optional split support via `kinds[].extra.maxSplits` (per [`scheme_exact.md`](./scheme_exact.md#multi-payee-splits-optional)):

```json
{
  "x402Version": 2,
  "scheme": "exact",
  "network": "nano:mainnet",
  "extra": {
    "maxSplits": 4,
    "transaction-proof": {
      "bindingModes": ["signature"],
      "maxTimeoutSeconds": 900
    }
  }
}
```

- `extra["transaction-proof"].bindingModes` (required): MUST be `["signature"]` under this base specification. Facilitators MUST NOT advertise `"commitment"` or `"instrument"` under this specification.
- `extra["transaction-proof"].maxTimeoutSeconds` (required): Positive integer setting the proof age bound in seconds. Resource servers MUST copy this value verbatim into `PaymentRequirements.maxTimeoutSeconds`.
- `extra.maxSplits` (optional): Non-negative integer bounding the length of `PaymentRequirements.extra.splits`. **Absent means `0`**: facilitators not advertising `maxSplits > 0` MUST reject requirements carrying a non-empty `extra.splits` array with `split_count_exceeded`. Resource servers MUST NOT exceed the advertised `maxSplits`.

### `PaymentRequirements`

Nano uses the standard [`transaction-proof` `PaymentRequirements`](./scheme_exact_transaction_proof.md#paymentrequirements) fields (`extra.assetTransferMethod: "transaction-proof"`, `extra.paymentFlow: "upfront"`, optional `extra.bindingMode` omitted or `"signature"`, optional `extra.requestBindingProfile` / `extra.requestBindingParams` / `extra.requestHash`, and `maxTimeoutSeconds`). Nano defines no custom quote-identifier or expiry `extra` fields: request binding uses `extra.requestBindingProfile` / `extra.requestBindingParams` / `extra.requestHash`, and presentation expiry uses `maxTimeoutSeconds`. The only additional `extra` field defined by this binding is optional [`extra.splits`](#multi-payee-splits-optional).

Example (`signature` mode with `http:1` request binding; `extra.bindingMode` omitted and defaults to `"signature"`):

```json
{
  "scheme": "exact",
  "network": "nano:mainnet",
  "amount": "1000000000000000000000000000",
  "asset": "XNO",
  "payTo": "nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c",
  "maxTimeoutSeconds": 900,
  "extra": {
    "assetTransferMethod": "transaction-proof",
    "paymentFlow": "upfront",
    "requestBindingProfile": "http:1",
    "requestBindingParams": { "headers": [] },
    "requestHash": "0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1"
  }
}
```

### `PaymentPayload`

The base `PaymentPayload.payload` shape for `signature` mode is defined in [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#paymentpayload) (`{ "transactionId", "payer", "signature" }`). When `extra.splits` is present and non-empty, `payload` additionally carries `splitTransactionIds` (see [Multi-Payee Splits](#multi-payee-splits-optional)).

Example (`signature` mode, matching the [Test Vector](#test-vector)):

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/premium-data",
    "description": "Access to premium market data",
    "mimeType": "application/json"
  },
  "accepted": {
    "scheme": "exact",
    "network": "nano:mainnet",
    "amount": "1000000000000000000000000000",
    "asset": "XNO",
    "payTo": "nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c",
    "maxTimeoutSeconds": 900,
    "extra": {
      "assetTransferMethod": "transaction-proof",
      "paymentFlow": "upfront",
      "requestBindingProfile": "http:1",
      "requestBindingParams": { "headers": [] },
      "requestHash": "0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1"
    }
  },
  "payload": {
    "transactionId": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890",
    "payer": "nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951",
    "signature": "2B0B05F7F345DF51F78BD132D2CE67E5A73EBF8319B531B8F9435585DE4CD873EE0197E8E595DEFB47085FD9F81F3171566BBBFD699FBF8284B5C7E802AE7D04"
  }
}
```

## Facilitator `/settle` and Optional Read-Only `/verify`

### `/settle` Execution and Nano-Specific Rules

`/settle` MUST execute steps 1–6 of [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#facilitator-settle) in order, treating `PaymentPayload` and `accepted` as untrusted and never writing to the consumption store before step 5:

1. **Structure (step 1):** In addition to all `transaction-proof` step 1 checks:
   - Require `x402Version === 2`, `scheme === "exact"`, `network` in `{"nano:mainnet", "nano:beta"}`, `asset === "XNO"`, canonical Blake2b-40-verified `payTo`, canonical `raw` `amount`, and `extra.depositMemo` absent.
   - Reject any resolved `extra.bindingMode` other than `"signature"` (including `"commitment"` and `"instrument"`) with `invalid_exact_transaction_proof_binding_mode`.
   - Enforce `paymentRequirements.extra.splits` authoritatively: even if the client omits `extra.splits` from `accepted`, a non-empty `paymentRequirements.extra.splits` MUST be validated and enforced in full (facilitators MUST NOT fall back to single-payee verification). If `accepted.extra.splits` is present, it MUST match `paymentRequirements.extra.splits` exactly (same length, order, `payTo`, `amount`, and optional `memo`), otherwise reject with `invalid_exact_transaction_proof_requirements_mismatch`.
   - Validate `payload.transactionId` (`^[0-9A-F]{64}$`, non-zero), `payload.payer` (Blake2b-40), `payload.signature` (`^[0-9A-F]{128}$`), and `payload.splitTransactionIds` when `paymentRequirements.extra.splits` is present and non-empty.
2. **Pre-RPC binding check (step 2):** Verify `payload.signature` against `payload.payer` using strict non-torsion Ed25519-Blake2b-512 ([Signature](#signature)).
3. **Transaction, proof age, and finality (steps 3–4):** Execute the archival RPC quorum rules in [Transfer Identification and Archival RPC Quorum](#transfer-identification-and-archival-rpc-quorum), [Finality and Proof Age](#finality-and-proof-age), and (when `extra.splits` is present) [Multi-Payee Splits](#multi-payee-splits-optional). On `"Block not found"`, uncemented blocks (`settlement_pending`), quorum unavailability, or any validation failure, **zero consumption keys may be claimed**.
4. **Atomic claim and permanent retention (step 5):** Form the canonical `signature`-mode consumption key per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#replay-and-retention) (applying the same key format per split leg using `splitTransactionIds[i]` and `splits[i].payTo` when `extra.splits` is present). Re-check the two-sided proof-age bounds (`now <= min(t_i) + maxTimeoutSeconds + skew` and `max(t_i) <= now + skew`) and atomically insert all keys as a single unit into a restart-durable store shared by all processes serving `payTo`, failing with `invalid_exact_transaction_proof_expired` if the window has passed or `duplicate_settlement` if any key already exists or loses a concurrent insert race.
   - **Permanent retention (REQUIRED):** Because Nano blocks carry no on-chain consensus timestamp, a node rebuild or operator change cannot guarantee that expired `local_timestamp` checks remain permanently invariant across future RPC nodes. Facilitators MUST therefore retain consumed consumption keys **permanently** (time-based eviction is NOT compliant on Nano).
   - **No stored-success replay:** `/settle` MUST return `success: true` at most once per payment proof; any subsequent presentation of a consumed key MUST fail with `duplicate_settlement`. Cross-request idempotency belongs to the [`payment-identifier`](../../extensions/payment_identifier.md) extension.
5. **Amount acceptance and failure disposition:** Follows [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#amount). Primary-leg overpayment is accepted without granting additional resource or credit; underpayment fails with `invalid_exact_transaction_proof_insufficient_amount` without consuming any key. Cemented Nano `state` send blocks are irreversible peer-to-peer transfers with no protocol-defined refund path.

### `/settle` Response Schemas (`SettleResponse`)

`/settle` returns a core `SettleResponse` ([x402 v2 §5.3](../../x402-specification-v2.md#53-settlementresponse-schema) and [§9](../../x402-specification-v2.md#9-error-handling)).

**Successful settlement (`success: true`):**

```json
{
  "success": true,
  "transaction": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890",
  "network": "nano:mainnet",
  "payer": "nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951"
}
```

**Pending ORV confirmation (`settlement_pending`, `success: false`):**

When the primary block (or any split leg block) is observed on the network but not yet ORV-cemented on quorum (`confirmed !== "true"`), `/settle` MUST return `success: false`, `errorReason: "settlement_pending"`, non-empty `transaction` set to `payload.transactionId` (the primary 64-character uppercase hex broadcast block hash), and `network` per [x402 v2 §9](../../x402-specification-v2.md#9-error-handling):

```json
{
  "success": false,
  "errorReason": "settlement_pending",
  "transaction": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890",
  "network": "nano:mainnet",
  "payer": "nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951"
}
```

When `extra.splits` is present, `SettleResponse.transaction` MUST remain the primary send block hash (`payload.transactionId`) on both `success: true` and `settlement_pending` responses (keeping `transaction` a single canonical 64-character hex block hash). On `settlement_pending`, zero keys (neither primary nor any split leg) are claimed, the client retries with the same `PaymentPayload` carrying both `transactionId` and `splitTransactionIds`, and `errorMessage` MAY diagnostically list uncemented split block hash(es) (clients MUST match on `errorReason: "settlement_pending"` and MUST NOT parse `errorMessage`, per [x402 v2 §9](../../x402-specification-v2.md#9-error-handling)).

**Other `/settle` failures (`success: false`):**

For terminal or pre-confirmation rejections other than `settlement_pending` (for example `invalid_exact_transaction_proof_transaction_not_found`, `duplicate_settlement`, or `unexpected_settle_error`), `/settle` returns `SettleResponse` with `success: false`, the canonical `errorReason`, `transaction: ""`, and `network`:

```json
{
  "success": false,
  "errorReason": "invalid_exact_transaction_proof_transaction_not_found",
  "transaction": "",
  "network": "nano:mainnet"
}
```

### Optional Read-Only `/verify` (`VerifyResponse`)

Per [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#payment-flow) and [x402 v2 §7.1](../../x402-specification-v2.md#71-post-verify), resource servers MUST NOT call `/verify` as part of the `upfront` payment flow and MUST NOT execute protected resources based on a `/verify` response.

If a facilitator optionally exposes `/verify` for pre-flight diagnostics or tooling:

- `/verify` MUST be strictly read-only: it runs steps 1–4 and checks read-only whether the consumption key(s) already exist in the store, and MUST NOT insert, lock, reserve, or mutate replay state.
- `/verify` MUST return a core `VerifyResponse` ([x402 v2 §5.4](../../x402-specification-v2.md#54-verifyresponse-schema)) — `{ "isValid": true, "payer": "<payer>" }` when all checks pass and keys are unconsumed, or `{ "isValid": false, "invalidReason": "<code>" }` on failure — NEVER a `SettleResponse` (`success` / `errorReason`).

Example failed `/verify` response:

```json
{
  "isValid": false,
  "invalidReason": "settlement_pending",
  "payer": "nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951"
}
```

## Multi-Payee Splits (Optional)

When advertised by the facilitator (`kinds[].extra.maxSplits > 0`), `PaymentRequirements.extra.splits` distributes a single client payment across the primary `payTo` and one or more additional recipients per [`scheme_exact.md`](./scheme_exact.md#multi-payee-splits-optional), layered onto `transaction-proof`. When `extra.splits` is absent or empty, the binding behaves strictly as single-payee `transaction-proof` with no extra payload fields.

### `extra.splits` Schema and Payload Extension

Example `PaymentRequirements` (`0.001 XNO` total: `0.00001 XNO` split leg + `0.00099 XNO` primary remainder):

```json
{
  "scheme": "exact",
  "network": "nano:mainnet",
  "amount": "1000000000000000000000000000",
  "asset": "XNO",
  "payTo": "nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c",
  "maxTimeoutSeconds": 900,
  "extra": {
    "assetTransferMethod": "transaction-proof",
    "paymentFlow": "upfront",
    "splits": [
      {
        "payTo": "nano_1esm8esm8esm8esm8esm8esm8esm8esm8esm8esm8esm8esm8esmwiixh3uh",
        "amount": "10000000000000000000000000",
        "memo": "protocol fee"
      }
    ]
  }
}
```

Corresponding `PaymentPayload.payload` (`signature` mode, with `splitTransactionIds` matching the order of `extra.splits`):

```json
{
  "transactionId": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890",
  "payer": "nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951",
  "signature": "91C69866B254446D6772FCEB3307038AA9B1C2CD465C97013FE49BB2D0599B8F34F5EDF1697BB45FE6F6482274F8D9431643B7BD9636A8A0DC53A73BBEBE4904",
  "splitTransactionIds": [
    "B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1"
  ]
}
```

- `splits[].payTo` (required): Valid 65-character lowercase Blake2b-40 `nano_` address, distinct from the primary `payTo` and from every other `splits[].payTo`.
- `splits[].amount` (required): Absolute positive base-10 integer string in `raw` (`^[1-9][0-9]*$`, evaluated via `BigInt`). Percentages and basis points MUST NOT appear on the wire.
- `splits[].memo` (optional): Human-readable label (not written on-chain). Any UI displaying `memo` MUST show it alongside that leg's `payTo` address and `amount`, never in place of the address.

### Split Verification and Settlement Rules (MUST)

1. **Authoritative `paymentRequirements.extra.splits`:** The resource server's `paymentRequirements.extra.splits` is always authoritative, even if the client omits `extra.splits` from `accepted`. Facilitators MUST NOT downgrade a split requirement to single-payee verification when `accepted.extra.splits` is omitted. If `accepted.extra.splits` is present, it MUST match `paymentRequirements.extra.splits` exactly (rejecting any mismatch or unexpected `accepted.extra.splits` with `invalid_exact_transaction_proof_requirements_mismatch`). Clients SHOULD echo `extra.splits` unchanged in `accepted`.
2. **Advertised capability:** If `extra.splits` is non-empty and its length exceeds the facilitator's advertised `maxSplits` (including when `maxSplits` is absent/`0`), reject with `split_count_exceeded`.
3. **Positive primary remainder:** Let `primaryRaw = BigInt(amount) - sum(BigInt(splits[].amount))`. `primaryRaw` MUST be strictly greater than `0n`; otherwise reject with `split_remainder_not_positive`.
4. **Distinct send blocks (`blocks_info`):** Because each Nano `state` send block has one destination, the client MUST broadcast one send block for the primary `payTo` (`payload.transactionId`) and one distinct send block per split leg (`payload.splitTransactionIds`, with `splitTransactionIds.length === extra.splits.length`). Every hash MUST match `^[0-9A-F]{64}$` (non-zero) and all hashes in `[payload.transactionId, ...payload.splitTransactionIds]` MUST be mutually distinct (otherwise `invalid_exact_transaction_proof_payload`). When `extra.splits` is absent or empty, `payload.splitTransactionIds` MUST be omitted (or empty; unexpected entries fail with `invalid_exact_transaction_proof_payload`).
5. **Per-leg on-chain matching:** Query all `N + 1` hashes via `blocks_info` (`"json_block": "true"`, `"include_not_found": "true"`) on the `>= 2` archival RPC quorum, applying the same quorum-health, `"Block not found"`, `settlement_pending`, and fail-closed two-sided `local_timestamp > 0` proof-age rules across every leg:
   - Primary leg (`transactionId`): `subtype === "send"`, `confirmed === "true"`, `contents.link_as_account === expectedPayTo`, `BigInt(amount) >= primaryRaw` (overpayment accrues strictly to `payTo`), and `block_account === payload.payer`.
   - Split leg `i` (`splitTransactionIds[i]`): `subtype === "send"`, `confirmed === "true"`, `contents.link_as_account === splits[i].payTo`, `BigInt(amount) === BigInt(splits[i].amount)` (exact equality), and `block_account === payload.payer`. Any split leg recipient, payer, subtype, or exact-amount mismatch fails with `split_leg_unmatched`.
6. **Binding object unchanged:** The `signature` binding object retains the exact eight members defined in [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#1-signature-default) (`amount` is total `paymentRequirements.amount`, `payTo` is primary `paymentRequirements.payTo`, `transactionId` is the primary send block hash).
7. **Atomic multi-leg claim:** In step 5, `/settle` MUST atomically insert the primary consumption key and every split leg consumption key (each formed using `transaction-proof`'s canonical consumption key format for that leg) as a single atomic unit. If any leg fails validation or any key already exists (`duplicate_settlement`), zero keys may be inserted.

## Error Codes

Nano reuses the canonical error codes from [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#error-codes) and [x402 v2 §9](../../x402-specification-v2.md#9-error-handling) without defining network-prefixed duplicates, plus the shared `split_*` codes from [`scheme_exact_svm.md`](./scheme_exact_svm.md#5-multi-payee-splits-optional) for the optional `extra.splits` extension.

On `/settle`, codes are returned in `SettleResponse.errorReason` (`success: false`). On optional read-only `/verify`, codes are returned in `VerifyResponse.invalidReason` (`isValid: false`).

| Code | `/settle` (`SettleResponse.errorReason`) | Optional `/verify` (`VerifyResponse.invalidReason`) | Nano Condition |
| --- | --- | --- | --- |
| `invalid_x402_version` | Yes | Yes | `x402Version` is not `2`. |
| `invalid_scheme` | Yes | Yes | `scheme` is not `"exact"`. |
| `invalid_network` | Yes | Yes | Unsupported or mismatched Nano CAIP-2 network (`nano:mainnet`, `nano:beta`). |
| `invalid_payment_requirements` | Yes | Yes | Invalid `asset` (`!== "XNO"`), invalid `payTo` or `splits[].payTo` Blake2b-40 checksum, duplicate split recipient, malformed `raw` amount, unsupported `extra.depositMemo`, or malformed `extra.splits` schema. |
| `invalid_exact_transaction_proof_payload` | Yes | Yes | Missing, unexpected, or malformed `transactionId`, `payer`, `signature`, or `splitTransactionIds`; all-zeros hash; wrong `splitTransactionIds` length; or duplicate hash across primary and split legs. |
| `invalid_exact_transaction_proof_payment_flow` | Yes | Yes | `extra.paymentFlow` is missing or not `"upfront"`. |
| `invalid_exact_transaction_proof_binding_mode` | Yes | Yes | `extra.bindingMode` is `"commitment"` (unsupported on Nano), `"instrument"` (not defined by this base specification), unknown, unsupported by the facilitator, or differs between `paymentRequirements` and `accepted`. |
| `invalid_exact_transaction_proof_requirements_mismatch` | Yes | Yes | `accepted` differs from `paymentRequirements` on `network`, `asset`, `amount`, `payTo`, or present `accepted.extra.splits`. |
| `invalid_exact_transaction_proof_request_binding` | Yes | Yes | Partial, malformed, or unsupported request-binding fields in `paymentRequirements`. |
| `invalid_exact_transaction_proof_request_mismatch` | Yes | Yes | Request-binding `extra` fields differ between `paymentRequirements` and `accepted`. |
| `invalid_exact_transaction_proof_max_timeout` | Yes | Yes | `maxTimeoutSeconds` differs from the facilitator's advertised `maxTimeoutSeconds`. |
| `invalid_exact_transaction_proof_signature` | Yes | Yes | Strict non-torsion Ed25519-Blake2b-512 verification failed over `UTF8(JCS(binding))` for `payload.payer` (including `S >= L`, non-canonical point decoding, `[8]A == O`, `[8]R == O`, `[L]A != O`, or `[S]B != R + [k]A`). |
| `invalid_exact_transaction_proof_transaction_not_found` | Yes | Yes | Quorum (`>= 2` archival nodes) returned `{"error": "Block not found"}` (or missing hash / `blocks_not_found` in `blocks_info`) for `transactionId` or any split hash. Zero keys consumed; client MAY retry. |
| `invalid_exact_transaction_proof_transfer_mismatch` | Yes | Yes | Primary block has `subtype !== "send"`, `contents.link_as_account !== expectedPayTo`, or `block_account !== payload.payer`. |
| `invalid_exact_transaction_proof_insufficient_amount` | Yes | Yes | Primary block `BigInt(amount) < expectedPrimaryRaw`. |
| `invalid_exact_transaction_proof_expired` | Yes | Yes | Fewer than `2` well-formed counting archival quorum nodes report a positive `local_timestamp > 0` (e.g., `"0"` or omitted on historical/bootstrapped blocks), or either proof-age inequality fails (`now > min(t_i) + maxTimeoutSeconds + skew` or `max(t_i) > now + skew`) on the primary or any split block. |
| `split_count_exceeded` | Yes | Yes | `extra.splits.length` exceeds facilitator's advertised `maxSplits` (including when `maxSplits` is absent/`0`). |
| `split_remainder_not_positive` | Yes | Yes | `BigInt(amount) - sum(BigInt(splits[].amount)) <= 0n`. |
| `split_leg_unmatched` | Yes | Yes | A split leg block fails `subtype === "send"`, recipient (`splits[i].payTo`), exact `raw` amount (`===`), or `block_account === payload.payer`. |
| `settlement_pending` | Yes (`transaction` non-empty) | Yes (read-only) | Primary or split block is observed on the network but fewer than `2` archival quorum nodes report `confirmed === "true"`. Zero keys consumed; non-terminal. |
| `duplicate_settlement` | Yes | Yes (read-only check) | Consumption key for primary or any split leg already exists, or the atomic insert lost a concurrent race. |
| `unexpected_verify_error` | No | Yes | Retryable verification infrastructure failure (fewer than `2` well-formed synced archival RPC nodes reachable — including nodes returning malformed/non-integer `local_timestamp` — observed field disagreement, or store read failure). |
| `unexpected_settle_error` | Yes | No | Retryable settlement infrastructure failure (fewer than `2` well-formed synced archival RPC nodes reachable — including nodes returning malformed/non-integer `local_timestamp` — observed field disagreement, or store outage before claim). Zero keys consumed. |

Note: Because this base Nano binding supports only `signature` mode (rejecting `commitment` and `instrument` in step 1 with `invalid_exact_transaction_proof_binding_mode`) and Nano `state` blocks have no post-inclusion execution revert state, the `commitment`-mode, `instrument`-mode, and on-chain-failure error codes of [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#error-codes) are never emitted under this specification.

## Test Vector

The `PaymentPayload` example in [`PaymentPayload`](#paymentpayload) is for `GET https://api.example.com/premium-data` with an empty body and no bound headers, signed by test-only 32-byte private key `0000000000000000000000000000000000000000000000000000000000000001`.

Request binding object (`UTF8(JCS(request))`, no trailing newline):

```json
{"bodyHash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","domain":"x402:exact:transaction-proof:http:1","headers":[],"method":"GET","url":"https://api.example.com/premium-data"}
```

Its SHA-256 digest is `0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1` (changing only the URL to `https://api.example.com/other-data` yields `f2ddfb087d8bbc95f0a3e29af93e4f44628ac956a5d5819591619611a5b0ed9e`).

Signature binding bytes (`UTF8(JCS(binding))`, no trailing newline):

```json
{"amount":"1000000000000000000000000000","asset":"XNO","domain":"x402:exact:transaction-proof:1","network":"nano:mainnet","payTo":"nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c","payer":"nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951","requestHash":"0728d95cc572f28747725dbbb951cb49139051c4599e6e7dd3ddcd5d98488fa1","transactionId":"A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890"}
```

| Value | Result |
| --- | --- |
| Derived Ed25519-Blake2b-512 public key (`A`) | `C969EC348895A49E21824E10E6B829EDEA50CCC26A83CE8986A3B95D12576058` |
| `payer` (`nano_` + Blake2b-40 checksum) | `nano_3kdbxitaj7f6mrir6miiwtw4muhcc58e6tn5st6rfaxsdnb7gr4roudwn951` |
| `signature` (Ed25519-Blake2b-512 over binding bytes) | `2B0B05F7F345DF51F78BD132D2CE67E5A73EBF8319B531B8F9435585DE4CD873EE0197E8E595DEFB47085FD9F81F3171566BBBFD699FBF8284B5C7E802AE7D04` |

Both this single-payee test vector and the [multi-payee splits example](#extrasplits-schema-and-payload-extension) (`91C69866...BE4904`) satisfy canonical point decoding, `0 <= S < L`, `[8]A != O`, `[8]R != O`, `[L]A == O`, and strict `[S]B == R + [k]A`. Because the multi-payee splits example carries no HTTP request binding (per `scheme_exact_transaction_proof.md`), it signs `UTF8(JCS(binding))` over the eight-member binding object with `requestHash: ""` (which is why its signature differs from the single-payee `http:1` test vector above). Changing any member — such as substituting the `/other-data` request hash — fails Ed25519-Blake2b-512 verification with `invalid_exact_transaction_proof_signature`.

## Security Considerations

All security considerations of [`scheme_exact_transaction_proof.md`](./scheme_exact_transaction_proof.md#security-considerations) apply. Nano-specific considerations:

- **No on-chain timestamp:** Because Nano blocks carry no consensus timestamp, `local_timestamp` is strictly node-local observation time. Separating malformed RPC timestamps (retryable quorum failure) from deterministic `"0"` / omitted values (fail-closed `invalid_exact_transaction_proof_expired`), enforcing explicit two-sided bounds (`now <= min(t_i) + maxTimeoutSeconds + skew` and `max(t_i) <= now + skew`), and requiring permanent consumption-key retention prevent replay of historical, bootstrapped, or future-skewed blocks across node restarts or operator migrations.
- **Archival quorum independence:** Quorum nodes (`>= 2`) MUST be independently operated, continuously running synced archival nodes so a single lagging, pruned, or compromised RPC endpoint cannot forge confirmation, supply a bogus fresh `local_timestamp`, or falsely reject cemented blocks.
- **Ed25519-Blake2b-512 and torsion rejection:** Facilitators and clients MUST use BLAKE2b-512 for key derivation, nonce generation, and challenge hashing, MUST enforce canonical `0 <= S < L` and canonical 32-byte point decoding for `A` and `R` per RFC 8032 §5.1.7, MUST reject small-order torsion points (`[8]A == O`, `[8]R == O`) and non-prime-order public keys (`[L]A != O`), and MUST verify using the strict cofactorless equation `[S]B == R + [k]A` (never the unguarded cofactored equation).
- **Multi-block split atomicity:** Nano send blocks for `extra.splits` are separate account-chain blocks rather than one multi-output transaction. If a client broadcasts the primary block and fails before broadcasting a split block, the facilitator rejects `/settle` without claiming any key; the client may finish broadcasting the remaining split block(s) and retry with the complete `PaymentPayload` within the proof age bound.

## References

- [x402 Protocol Specification v2](../../x402-specification-v2.md)
- [Generic `exact` Scheme](./scheme_exact.md)
- [`exact` Asset Transfer Method: `transaction-proof`](./scheme_exact_transaction_proof.md)
- [Solana `exact` Scheme — Multi-Payee Splits (§5)](./scheme_exact_svm.md#5-multi-payee-splits-optional)
- [HTTP Transport v2](../../transports-v2/http.md)
- [Payment Identifier Extension](../../extensions/payment_identifier.md)
- [Nano Protocol Documentation — Blocks & ORV](https://docs.nano.org/protocol-design/orv-consensus/)
- [Nano Node RPC Protocol (`block_info` / `blocks_info`)](https://docs.nano.org/commands/rpc-protocol/#block_info)
- [JSON Canonicalization Scheme (RFC 8785)](https://www.rfc-editor.org/rfc/rfc8785.html)
- [Edwards-Curve Digital Signature Algorithm (RFC 8032)](https://www.rfc-editor.org/rfc/rfc8032.html)
- [The BLAKE2 Cryptographic Hash and Message Authentication Code (RFC 7693)](https://www.rfc-editor.org/rfc/rfc7693.html)
- [CAIP-2 Blockchain ID Specification](https://chainagnostic.org/CAIPs/caip-2)
