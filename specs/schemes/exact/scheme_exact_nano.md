# Scheme: `exact` on `Nano`

## Versions Supported

- ❌ `v1`
- ✅ `v2`

**Version Support:** This specification supports the x402 v2 protocol only (`x402Version: 2`), using the core `PaymentRequirements`, `PaymentPayload`, and `SettlementResponse` types defined in [x402-specification-v2.md](../../x402-specification-v2.md).

## Supported Networks

This specification uses [CAIP-2](https://chainagnostic.org/CAIPs/caip-2)-formatted identifiers under the `nano` namespace:

- `nano:mainnet` — Nano mainnet (canonical production network)
- `nano:beta` — Nano beta network (optional, for testing)

Wire messages MUST use a concrete network identifier above.

## Summary

The `exact` scheme on Nano transfers a specific amount of native Nano (`XNO`) directly peer-to-peer from the client to the resource server's recipient (`payTo`) using a feeless Nano `state` send block confirmed by Open Representative Voting (ORV). Once cemented by ORV quorum (~350ms typical latency), a Nano send block has deterministic finality with zero reorganization window and `$0.00` protocol gas.

### Asset Transfer Method Family and Invariants

This mechanism belongs to the **client-submitted (payment proof)** family defined in [`scheme_exact.md`](./scheme_exact.md#client-submitted-payment-proof). Its default `assetTransferMethod` is `"state-send-proof"` (MAY be omitted from `extra`) and its `paymentFlow` is `"upfront"` (the client broadcasts the feeless `state` send block and presents its confirmed `txHash`; `/settle` validates and atomically claims the proof before resource execution). Facilitators MAY also expose a strictly read-only `/verify` endpoint per [x402 v2 §7.1](../../x402-specification-v2.md) for pre-flight validation without mutating replay state.

This binding satisfies all four [`scheme_exact.md`](./scheme_exact.md) invariants:

- **Transfer correctness:** Facilitators MUST verify every payment against a multi-node archival RPC quorum (`>= 2` independent archival Nano nodes via `block_info` or `blocks_info` with `"json_block": "true"`), requiring `subtype === "send"`, `confirmed === "true"` (cemented ORV quorum, zero reorg window), `contents.link_as_account === payTo`, and `BigInt(amount) >= BigInt(requirements.amount)` (and exact per-leg verification when `extra.splits` is present).
- **Facilitator safety:** Nano transactions carry `$0.00` protocol fees and are signed and broadcast directly by the client peer-to-peer. The facilitator holds no wallet keys, performs zero key generation (`ZERO-KEY-GEN`), never sponsors gas, never custodies funds, and cannot redirect value—eliminating facilitator fee-drain vectors by construction.
- **Replay protection:** Because Nano has no on-chain "consumed for HTTP request" flag, `/settle` MUST enforce an atomic, restart-durable cross-process deduplication lock keyed by `<network>:<TX_HASH>` (e.g., `nano:mainnet:<TX_HASH>`). Any reuse of a consumed hash MUST fail with HTTP `402` (`tx_already_consumed` / `duplicate_settlement`).
- **Duplicate delivery:** Of two concurrent `/settle` presentations referencing the same `<network>:<TX_HASH>`, the atomic insert guarantees at most one succeeds. Facilitators MAY optionally provide a 60-second bitwise-identical idempotent retry grace window to recover from transient network drops between settlement and response delivery (see [Settlement](#settlement)).

## Identifiers and Primitives

- **`scheme`:** MUST be `"exact"`.
- **`network`:** MUST be `"nano:mainnet"` (or `"nano:beta"` for testing).
- **`asset`:** MUST be `"XNO"`.
- **Base unit (`raw`):** `1 XNO = 10^30 raw`. Every `amount` on the wire MUST be a canonical base-10 positive integer string matching `^[1-9][0-9]*$` (no sign, decimal point, exponent, separator, or leading zero). Because Nano's maximum supply (`~1.33248297 × 10^38 raw`) exceeds IEEE-754 double precision (`2^53 - 1`), implementations MUST parse, sum, subtract, and compare all `raw` amounts using arbitrary-precision integers (`BigInt` or unsigned 128-bit integers), NEVER floating-point numbers.

| Human Amount | Wire `amount` (`raw`) |
| --- | --- |
| `0.000001 XNO` | `"1000000000000000000000000"` |
| `0.001 XNO` | `"1000000000000000000000000000"` |
| `1 XNO` | `"1000000000000000000000000000000"` |

- **Account address (`payTo`, `payer`, `splits[].payTo`):** MUST be a 65-character lowercase Nano address matching:

```text
^nano_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$
```

  Legacy `xrb_` prefixes and uppercase characters MUST be rejected. Beyond syntax matching, every role MUST verify the mandatory 5-byte **Blake2b-40 checksum**:
  1. Decode the 52 Nano-base32 characters after `nano_` (alphabet `13456789abcdefghijkmnopqrstuwxyz`, 260 bits total with 4 leading zero padding bits) into the 32-byte Ed25519 public key.
  2. Compute `checksum = BLAKE2b-40(publicKey)` (5-byte digest) and reverse its byte order.
  3. Encode the reversed 5 bytes into 8 Nano-base32 characters and require exact byte-for-byte equality with the final 8 characters of the address.

- **Transaction hash (`txHash`):** MUST be a 64-character uppercase hexadecimal string matching `^[0-9A-F]{64}$`. The all-zeros hash (`0000000000000000000000000000000000000000000000000000000000000000`) MUST be rejected.

## Protocol Sequencing

1. **Client** requests a protected resource from the **Resource Server**.
2. **Resource Server** returns `HTTP 402 Payment Required` carrying `PaymentRequirements` (`scheme: "exact"`, `network: "nano:mainnet"`, `asset: "XNO"`, `amount` in `raw`, `payTo`, `maxTimeoutSeconds`, and optional `extra` fields including `extra.splits` or a server-signed quote identifier).
3. **Client** validates `PaymentRequirements` (syntax, Blake2b-40 checksum on `payTo` and any `splits[].payTo`, `BigInt(amount) > 0n`, and split sum invariants) and evaluates its local **`AGENT_BUDGET_GUARDRAIL`** spend policy before authorizing any outflow.
4. **Client** builds a feeless Nano `state` send block debiting its account by `amount` (or primary remainder plus one distinct `state` send block per split leg when `extra.splits` is present), signs locally with its Ed25519/Blake2b key, attaches proof-of-work (computed locally or via a work peer), and broadcasts the block(s) to the Nano network until ORV confirms them.
5. **Client** retries the resource request with the `PAYMENT-SIGNATURE` header containing a base64-encoded v2 `PaymentPayload` with `payload.txHash` (and `payload.splitTxHashes` when `extra.splits` is present).
6. **Optional read-only `/verify` (x402 v2 §7.1):** The **Resource Server** MAY submit the payload and its authoritative `paymentRequirements` to the **Facilitator's** `/verify` endpoint for pre-flight validation. `/verify` MUST be strictly read-only and MUST NOT reserve, claim, or mutate replay state.
7. **Atomic `/settle`:** The **Resource Server** submits the payload and its authoritative `paymentRequirements` to the **Facilitator's** `/settle` endpoint. The facilitator independently re-runs every verification check against the archival RPC quorum and atomically claims the canonical consumption key `<network>:<TX_HASH>` (and all split leg keys) in a restart-durable store.
8. **Resource Server** executes the protected request only after `/settle` returns `success: true`, and returns the resource response with the base64-encoded `PAYMENT-RESPONSE` header.

## `PaymentRequirements` for `exact`

Standard v2 `PaymentRequirements` with Nano parameters:

```json
{
  "scheme": "exact",
  "network": "nano:mainnet",
  "amount": "1000000000000000000000000000",
  "asset": "XNO",
  "payTo": "nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c",
  "maxTimeoutSeconds": 900,
  "extra": {
    "assetTransferMethod": "state-send-proof",
    "paymentFlow": "upfront"
  }
}
```

### Field Descriptions

- `scheme`: MUST be `"exact"`.
- `network`: MUST be `"nano:mainnet"` or `"nano:beta"`.
- `amount`: Required total payment in `raw` (`^[1-9][0-9]*$`, evaluated via `BigInt`).
- `asset`: MUST be `"XNO"`.
- `payTo`: Recipient's 65-character lowercase `nano_` address passing Blake2b-40 checksum verification.
- `maxTimeoutSeconds`: Positive integer bounding how old a confirmed send block's local confirmation timestamp (or issued quote expiry) may be at settlement time.
- `extra.assetTransferMethod` (optional): Defaults to `"state-send-proof"`. If present, MUST be `"state-send-proof"`.
- `extra.paymentFlow`: MUST be `"upfront"`.
- `extra.quoteId` / `extra.expiresAt` (optional): Server-issued challenge binding identifier and ISO-8601 expiry used to bind a payment quote to its price lock.
- `extra.splits` (optional): Array of additional recipient legs (see [Multi-Payee Splits](#multi-payee-splits-optional)).

### Facilitator `/supported` Advertisement

Facilitators MUST advertise Nano support and capability limits in `/supported`:

```json
{
  "x402Version": 2,
  "scheme": "exact",
  "network": "nano:mainnet",
  "extra": {
    "assetTransferMethod": "state-send-proof",
    "paymentFlow": "upfront",
    "quorumNodes": 2,
    "maxSplits": 4,
    "maxTimeoutSeconds": 900
  }
}
```

- `quorumNodes`: Minimum number of independent archival Nano RPC nodes required to agree on block confirmation (`>= 2`).
- `maxSplits`: Maximum number of `extra.splits` entries accepted (`0` when absent; facilitators that do not advertise `maxSplits > 0` MUST reject requirements containing a non-empty `extra.splits` array).
- `maxTimeoutSeconds`: Maximum accepted proof age / quote validity window in seconds.

## PaymentPayload `payload` Field

For single-payee payments, `PaymentPayload.payload` MUST contain:

```json
{
  "txHash": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890"
}
```

When `extra.splits` is present and non-empty, `payload` MUST also include `splitTxHashes` containing one distinct 64-character uppercase hex send block hash per split leg:

```json
{
  "txHash": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890",
  "splitTxHashes": [
    "B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1"
  ]
}
```

Full v2 `PaymentPayload` object:

```json
{
  "x402Version": 2,
  "resource": {
    "url": "https://api.example.com/resource",
    "description": "Access to protected resource",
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
      "assetTransferMethod": "state-send-proof",
      "paymentFlow": "upfront"
    }
  },
  "payload": {
    "txHash": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890"
  }
}
```

## Verification

Facilitators MUST enforce every check below during read-only `/verify` and independently before claiming the consumption key during `/settle`. The facilitator MUST treat `PaymentPayload` and `accepted` as untrusted and validate against the resource server's authoritative `paymentRequirements`.

Per [x402 v2 §7.1](../../x402-specification-v2.md), **`/verify` MUST be strictly read-only**: it checks whether `<network>:<TX_HASH>` is already consumed, but MUST NOT write to, lock, or mutate the replay store.

1. **Protocol version and scheme:** `x402Version` MUST be `2`; `requirements.scheme` and `accepted.scheme` MUST both be `"exact"`.
2. **Network and asset:** `requirements.network` and `accepted.network` MUST match and be a supported concrete Nano network (`nano:mainnet` or `nano:beta`). `requirements.asset` and `accepted.asset` MUST both be `"XNO"`.
3. **Flow and requirements parity:** Resolved `assetTransferMethod` MUST be `"state-send-proof"` and `paymentFlow` MUST be `"upfront"`. `accepted.payTo` MUST equal `requirements.payTo` and `accepted.amount` MUST equal `requirements.amount`.
4. **Address validation:** `requirements.payTo` (and every `splits[].payTo` when present) MUST match `^nano_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$` and pass 5-byte Blake2b-40 checksum verification.
5. **Amount validation:** `requirements.amount` (and every `splits[].amount`) MUST match `^[1-9][0-9]*$` and parse via `BigInt` strictly greater than `0n`.
6. **Hash format:** `payload.txHash` (and every entry in `payload.splitTxHashes`) MUST match `^[0-9A-F]{64}$` and MUST NOT be the all-zeros hash.
7. **Replay status check (read-only on `/verify`):** Check the shared consumption store for `<network>:<TX_HASH>` (and every split key). If already consumed (and not eligible for the optional idempotent retry grace window), fail with `tx_already_consumed`.
8. **Multi-node archival RPC quorum (`>= 2` independent nodes):** Query at least two independent archival Nano RPC nodes using `block_info` (single payee) or `blocks_info` (multi-payee splits) with `"json_block": "true"`.
   - If fewer than `quorumNodes` (`>= 2`) independent nodes respond or nodes disagree on `subtype`, `confirmed`, `link_as_account`, `amount`, or `block_account`, fail closed with `invalid_exact_nano_quorum_unavailable`.
   - If the block exists on quorum nodes with `confirmed !== "true"`, do NOT consume the key; return `settlement_pending` so the client may retry once ORV cementing completes.
   - Require `subtype === "send"`.
   - Require `confirmed === "true"` (cemented ORV election, zero reorg window).
   - Require `contents.link_as_account === requirements.payTo`.
   - Require `BigInt(block.amount) >= BigInt(requiredPrimaryRaw)` (where `requiredPrimaryRaw` equals `BigInt(requirements.amount)` for single-payee, or `BigInt(requirements.amount) - sum(BigInt(split.amount))` when `extra.splits` is present).
   - Verify `block.local_timestamp` (when non-zero on archival nodes) is within the facilitator's proof age bound (`maxTimeoutSeconds` plus clock-skew allowance, default `60` seconds).
   - Extract `block.block_account` (validated via Blake2b-40) as `payer`.
9. **Split leg checks (when `extra.splits` is present):** Enforce every rule in [Multi-Payee Splits](#multi-payee-splits-optional).

## Settlement

During `/settle`, the facilitator performs all verification checks above and then atomically claims the payment proof before returning `success: true`:

1. **Canonical consumption key:** Form the key as `<network>:<TX_HASH>` (for example, `nano:mainnet:A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890`). When `extra.splits` is present, form keys for `txHash` and every entry of `splitTxHashes`.
2. **Atomic cross-process deduplication lock:** Execute a single atomic check-and-insert against a restart-durable store shared across every process serving `/settle` for `payTo` (e.g., transactional database `INSERT ... ON CONFLICT DO NOTHING` or Durable Object atomic lock).
   - If the key already exists, return `success: false` with `errorReason: "tx_already_consumed"` (HTTP `402` at the resource server, equivalent to `duplicate_settlement`).
   - Of two concurrent `/settle` calls presenting the same `txHash`, strictly one MUST succeed and the other MUST fail with `tx_already_consumed`.
   - An in-memory per-process set is NOT compliant for multi-instance deployments.
3. **Optional 60-second bitwise-identical idempotent retry grace:** Facilitators MAY optionally record a SHA-256 digest of the canonical request binding (`method`, `url`, `bodyHash`, `payTo`, `amount`, `txHash`, and `splitTxHashes`) alongside the settled `SettlementResponse` and settlement timestamp. If the identical client retries the exact same request within `<= 60` seconds after initial settlement (for example, after a dropped HTTP response), the facilitator MAY return the stored `SettlementResponse` without re-charging or re-executing payment settlement. Any differing request parameter, different resource URL, different `payTo`/`amount`, or retry arriving `> 60` seconds after settlement MUST fail with `tx_already_consumed`. Cross-request idempotency SHOULD otherwise use the [payment-identifier](../../extensions/payment_identifier.md) extension.
4. **Retention bound:** Consumed keys MUST be retained for at least the proof age bound (`maxTimeoutSeconds` + clock skew) and SHOULD be retained permanently (or until any block older than `maxTimeoutSeconds` is unconditionally rejected by timestamp checks).
5. **Amount acceptance and failure disposition:** For single-payee payments, `BigInt(block.amount) >= BigInt(requirements.amount)` is accepted; overpayment grants no additional resource or credit. Underpayment (`BigInt(block.amount) < BigInt(requirements.amount)`) MUST be rejected with `invalid_exact_nano_amount_insufficient` without consuming the key. Because cemented Nano `state` send blocks are irreversible peer-to-peer transfers, this specification defines no on-chain refund path; clients MUST NOT assume a return path exists.

### `PAYMENT-RESPONSE` Header Payload

The `PAYMENT-RESPONSE` header carries the base64-encoded JSON `SettlementResponse`:

```json
{
  "success": true,
  "transaction": "A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890A1B2C3D4E5F67890",
  "network": "nano:mainnet",
  "payer": "nano_1aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj4ykus34mi"
}
```

- `success`: `true` on atomic settlement claim, `false` otherwise.
- `transaction`: The 64-character uppercase hex primary send block hash (`txHash`).
- `network`: The concrete CAIP-2 Nano network identifier (`"nano:mainnet"` or `"nano:beta"`).
- `payer`: The 65-character lowercase `nano_` sender address (`block_account`) observed on the confirmed send block.

## Multi-Payee Splits (Optional)

When advertised by the facilitator (`kinds[].extra.maxSplits > 0`), `PaymentRequirements.extra.splits` distributes a single payment across the primary recipient (`payTo`) and one or more additional recipients (such as protocol fees or referral splits).

### `extra.splits` Schema

```json
{
  "scheme": "exact",
  "network": "nano:mainnet",
  "amount": "1000000000000000000000000000",
  "asset": "XNO",
  "payTo": "nano_16aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46aj46ajbtsyew7c",
  "maxTimeoutSeconds": 900,
  "extra": {
    "assetTransferMethod": "state-send-proof",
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

In this example, the client pays `1000000000000000000000000000` raw (`0.001 XNO`) in total: `10000000000000000000000000` raw (`0.00001 XNO`, 1%) to the split recipient and the `990000000000000000000000000` raw (`0.00099 XNO`, 99%) remainder to the primary `payTo`.

### Split Rules (MUST)

1. **Exact positive `raw` integers only:** Every `splits[].amount` MUST be an exact positive base-10 integer string in `raw` (`^[1-9][0-9]*$`). Percentages and basis points MUST NOT appear on the wire; resource servers compute exact `raw` integers before issuing `PaymentRequirements`.
2. **Positive primary remainder:** Let `primaryRaw = BigInt(requirements.amount) - sum(BigInt(split.amount))`. `primaryRaw` MUST be strictly greater than `0n`. Requirements where `primaryRaw <= 0n` MUST be rejected with `invalid_exact_nano_split_remainder_not_positive`.
3. **Distinct valid recipients:** Every `splits[].payTo` MUST be a valid 65-character lowercase Blake2b-40 `nano_` address, distinct from every other split recipient and from the primary `payTo`.
4. **Distinct confirmed send blocks:** Because each Nano `state` send block carries a single destination, the client MUST broadcast one distinct `state` send block for the primary `payTo` (`payload.txHash`) and one distinct `state` send block for each entry of `extra.splits` (`payload.splitTxHashes`, with `splitTxHashes.length === extra.splits.length`). All hashes across `[payload.txHash, ...payload.splitTxHashes]` MUST be mutually distinct (`invalid_exact_nano_split_duplicate_hash` otherwise) and confirmed (`subtype === "send"`, `confirmed === "true"`) on the archival RPC quorum.
5. **Exact equality on split legs; overpayment strictly on primary `payTo`:** Each split leg `i` MUST satisfy `BigInt(splitBlock[i].amount) === BigInt(splits[i].amount)` and `splitBlock[i].contents.link_as_account === splits[i].payTo`. The primary leg MUST satisfy `BigInt(primaryBlock.amount) >= primaryRaw` and `primaryBlock.contents.link_as_account === requirements.payTo`. Any overpayment accrues strictly to `payTo`, never to a split recipient.
6. **Atomic multi-leg claim:** `/settle` MUST claim `<network>:<txHash>` and every `<network>:<splitTxHashes[i]>` as a single atomic unit. If any leg fails verification or is already consumed, zero keys may be marked consumed.
7. **Capability enforcement:** If `extra.splits` is non-empty and the facilitator does not advertise `maxSplits >= extra.splits.length`, the facilitator MUST reject the requirements rather than ignoring `extra.splits`.
8. **Sub-threshold out-of-band batching:** For sub-cent micropayments where broadcasting an additional on-chain send block for a tiny protocol or referral leg adds unnecessary proof-of-work or RPC latency, resource servers MAY omit `extra.splits` on the wire so the client pays 100% of `amount` to `payTo` in a single send block and settle accrued protocol fees out-of-band in periodic threshold-batched settlements.

## Error Reasons

| Error Reason | Endpoint | Meaning |
| --- | --- | --- |
| `invalid_x402_version` | `/verify`, `/settle` | `x402Version` is not `2`. |
| `invalid_scheme` | `/verify`, `/settle` | `scheme` is not `"exact"`. |
| `invalid_network` | `/verify`, `/settle` | Unsupported or mismatched Nano CAIP-2 network. |
| `invalid_payment_requirements` | `/verify`, `/settle` | Malformed requirements, invalid `asset`/`amount`, or `accepted` mismatch. |
| `invalid_payload` | `/verify`, `/settle` | Missing or malformed `payload.txHash` or `payload.splitTxHashes`. |
| `invalid_exact_nano_address_checksum` | `/verify`, `/settle` | `payTo` or `splits[].payTo` failed regex or Blake2b-40 checksum check. |
| `invalid_exact_nano_tx_hash` | `/verify`, `/settle` | Hash is not 64 uppercase hex chars or is the all-zeros hash. |
| `invalid_exact_nano_subtype` | `/verify`, `/settle` | Referenced block is not a `"send"` state block. |
| `invalid_exact_nano_recipient_mismatch` | `/verify`, `/settle` | Block `link_as_account` does not match `payTo`. |
| `invalid_exact_nano_amount_insufficient` | `/verify`, `/settle` | Confirmed `raw` amount is strictly less than required amount. |
| `invalid_exact_nano_quorum_unavailable` | `/verify`, `/settle` | Fewer than `quorumNodes` (`>= 2`) independent archival nodes agreed. |
| `invalid_exact_nano_expired` | `/verify`, `/settle` | Confirmed block timestamp exceeds `maxTimeoutSeconds` proof age bound. |
| `invalid_exact_nano_split_remainder_not_positive` | `/verify`, `/settle` | `BigInt(amount) - sum(BigInt(splits[].amount)) <= 0n`. |
| `invalid_exact_nano_split_mismatch` | `/verify`, `/settle` | Split leg count, recipient, or exact `raw` amount mismatch. |
| `invalid_exact_nano_split_duplicate_hash` | `/verify`, `/settle` | Duplicate `txHash` reused across primary and split legs. |
| `settlement_pending` | `/verify`, `/settle` | Block exists on network but `confirmed !== "true"` yet; key NOT consumed. |
| `tx_already_consumed` | `/verify`, `/settle` | Canonical key `<network>:<TX_HASH>` was already consumed (`duplicate_settlement`). |
| `unexpected_verify_error` | `/verify` | Retryable verification infrastructure failure. |
| `unexpected_settle_error` | `/settle` | Retryable settlement store or infrastructure failure before claim. |

## Account Requirements and Security Considerations

- **Account preconditions:** The **Client** (`payer`) MUST hold an opened Nano account with sufficient confirmed balance (`>= amount`). Recipient accounts (`payTo` and any `splits[].payTo`) MAY be unopened; Nano's block-lattice separates `send` from `receive`, so a cemented `send` block is permanently final regardless of when the recipient publishes its corresponding `receive` block.
- **Facilitator non-custodial safety (`ZERO-KEY-GEN`):** The facilitator signs nothing, pays `$0.00` network fees, and never generates or stores client or merchant private keys. Compromising a facilitator cannot drain client funds or redirect payments away from `payTo`.
- **Shared `payTo` and request binding:** Because `txHash` is public on the Nano ledger once broadcast, resource servers sharing a single `payTo` MUST route all `/settle` calls for that `payTo` through facilitators sharing one restart-durable consumption store, and SHOULD bind quotes with server-signed challenge metadata (`extra.quoteId`, `extra.expiresAt`) or per-request `payTo` addresses.
- **Archival RPC quorum independence:** Quorum nodes (`>= 2`) MUST be operated independently (distinct operators or distinct synced archival nodes) so a single lagging, pruned, or compromised RPC endpoint cannot forge confirmation or falsely reject valid cemented blocks.
- **Client budget enforcement:** Autonomous clients MUST enforce local spend ceilings (such as `AGENT_BUDGET_GUARDRAIL`) before signing and broadcasting irreversible feeless send blocks.

## Reference Implementations and Conformance

- **Live Reference Deployment & Discovery:** [`https://withsilex.com/.well-known/x402`](https://withsilex.com/.well-known/x402)
- **Open-Source Reference Client & MCP Implementation:** [`github.com/WithSilex/x402-mcp`](https://github.com/WithSilex/x402-mcp)
- **Mainnet Conformance Run (`atsp-protocol/x402-conformance@v1.7.1`, `mode: url`):** [GitHub Actions Run #49733879057](https://github.com/WithSilex/x402-mcp/actions/runs/49733879057)

## References

- [x402 Protocol Specification v2](../../x402-specification-v2.md)
- [Generic `exact` Scheme](./scheme_exact.md)
- [HTTP Transport v2](../../transports-v2/http.md)
- [Payment Identifier Extension](../../extensions/payment_identifier.md)
- [Nano Protocol Documentation — Blocks & ORV](https://docs.nano.org/protocol-design/orv-consensus/)
- [Nano Node RPC Protocol (`block_info` / `blocks_info`)](https://docs.nano.org/commands/rpc-protocol/#block_info)
- [CAIP-2 Blockchain ID Specification](https://chainagnostic.org/CAIPs/caip-2)
