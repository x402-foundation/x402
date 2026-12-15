# Scheme: `clearing` on Base (`eip155:8453`, `eip155:84532`)

## Summary

This specification defines the Base network binding of the `clearing` payment scheme on Base Mainnet (`eip155:8453`) and Base Sepolia (`eip155:84532`). Clients sign dual-epoch EIP-712 payment states bound to a Base clearing deployment's chain ID, settlement contract, and salt. Facilitators verify requirements and signatures offline, submit the inner `payRequest` to the deployment's clearing operator with an `Idempotency-Key`, and verify the operator's countersigned Merkle receipt before returning preconfirmation.

See [`scheme_clearing.md`](./scheme_clearing.md) for the network-neutral scheme flow, trust model, and error code table, and [`http.md`](../../transports-v2/http.md) for HTTP header encoding (`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE`, `PAYMENT-RESPONSE`).

## Scope and Trust Boundary

- This specification defines interoperability for clients, resource servers, and facilitators integrating with Base's clearing deployments.
- Implementing or operating a clearing operator is out of scope; Base operates the Base clearing deployments, and internal operator mechanics are omitted here.
- Clients MUST hold a positive spendable balance in the deployment's settlement contract before paying (see [§8 Security, Custody, Withdrawals, and Trust](#8-security-custody-withdrawals-and-trust)). Facilitators MUST NOT auto-fund or deposit on a client's behalf during `verify` or `settle`.
- Clients and facilitators MUST pin trusted deployment parameters out of band (defaulting `operatorUrl` canonically per network, with an optional out-of-band override for dev/staging) and MUST NOT read, connect to, sign for, or deposit into an `operatorUrl` received in `PaymentRequirements`.

## 1. Deployment Discovery and `/supported`

A Base clearing deployment is defined by:

- `network`: CAIP-2 Base network (`eip155:8453` or `eip155:84532`).
- `asset`: EIP-55 ERC-20 token address (6-decimal USDC). Amounts are integer atomic base units (`uint64`).
- `operatorUrl`: Canonical per-network operator `https://` base URL (not carried on the x402 wire), with no trailing slash, query (`?`), fragment (`#`), or userinfo. Plaintext `http://` MUST be rejected for remote hosts and is permitted only for local loopback development (`localhost`, `127.0.0.1`, `[::1]`). Implementations MUST default to the canonical URL for known networks and MAY accept an explicit out-of-band override (constructor/config) for development or staging:

  | Network | Canonical `operatorUrl` |
  | --- | --- |
  | `eip155:84532` (Base Sepolia) | `https://sepolia.micropayments.base.org` |
  | `eip155:8453` (Base Mainnet) | Reserved (published at mainnet launch) |
- `operator`: EIP-55 address whose secp256k1 key countersigns payment states.
- `feeAccount`: EIP-55 address receiving the protocol fee credit.
- `settlement`: EIP-55 address of the onchain settlement contract.
- `salt`: Fresh random 32-byte `0x`-hex deployment salt. Operators MUST generate a fresh random `salt` whenever resetting or redeploying at the same `(chainId, settlement)` so signing domains never collide across resets.

The deployment namespace is the 60-byte concatenation using the raw 20-byte `settlement` address:

```text
namespace = uint64_be(chainId) || settlement_20 || salt_32
deploymentId = SHA-256(namespace)
```

### `GET /v1/deployment`

Facilitators MUST load deployment parameters from `GET <operatorUrl>/v1/deployment` (or pin them statically) before advertising `clearing`, using `https://` for all remote hosts (plaintext `http://` is allowed only for local loopback development). Clients and resource servers MAY discover parameters from a trusted `operatorUrl` pinned out of band (never from untrusted `PaymentRequirements`) over `https://` (or loopback `http://` in local development) without following redirects. Because `deploymentId` commits only to `(chainId, settlement, salt)`, it checks internal consistency only and does not authenticate `operatorUrl`, `operator`, `feeAccount`, or `asset`; TLS and out-of-band pinning of `operatorUrl` provide transport authentication.

Receivers MUST ignore unknown JSON fields and MUST reject the response unless:

1. `chainId` (decimal string) equals the configured `eip155:<chainId>` numeric chain ID.
2. `deploymentId` equals `SHA-256(uint64_be(chainId) || settlement_20 || salt_32)`.
3. `settlement`, `salt`, `asset`, `operator`, and `feeAccount` are present and non-zero (Base clearing deployments charge protocol fees and always publish a non-zero `feeAccount`).
4. `genesisEpoch` (when present; always present on Base deployments) is a non-zero decimal `uint64` string.

### `/supported` and `PaymentRequirements.extra`

A facilitator advertising `clearing` on Base MUST include the following keys in `SupportedKind.extra` once the operator deployment is loaded (illustrative test vector addresses; live Base Sepolia parameters are fetched from `https://sepolia.micropayments.base.org/v1/deployment`):

```json
{
  "operator": "0x036C6Bd4e3BAAE7EEA47a3A9c45D9836518c237F",
  "feeAccount": "0x23Cb0c6505C00954B61c0C4D139Ed08b7Cc549B9"
}
```

A facilitator MUST omit the `clearing` kind from `/supported` until `GET /v1/deployment` succeeds. Resource servers MUST pin their clearing deployment parameters out of band and MUST fail startup capability validation if `/supported` advertises `clearing` without valid `extra.{operator, feeAccount}` matching the pinned deployment.

Resource servers MUST copy only validated, canonical `operator` and `feeAccount` from `SupportedKind.extra` into `PaymentRequirements.extra` (never spreading arbitrary facilitator keys onto the wire), MUST strip any reserved `operatorUrl` key from route extras, MUST set `extra.paymentFlow` to `"upfront"`, and MUST omit `extra.assetTransferMethod`. Unrelated route-specific extra keys MAY be preserved alongside them; clients MUST ignore unrecognized keys in `PaymentRequirements.extra`.

### Fees and Validity

`PaymentRequirements.amount` is the seller's price and excludes the operator's protocol fee. During preparation, the operator quotes any protocol fee credit to `feeAccount` (for example, Base Sepolia charges 1% clamped to `1` to `10` base units, rounded up once per payment), and the client pays `amount + fee`. Facilitators MUST configure `maxFee` at least as large as the deployment's maximum per-payment fee.

`maxTimeoutSeconds` bounds server and facilitator HTTP timeouts; cryptographic payload validity is determined by the signed epoch `E` and fallback epoch `E + 1`, not by `maxTimeoutSeconds`.

**Example `PaymentRequirements` (illustrative test vector deployment on `eip155:84532`):**

```json
{
  "scheme": "clearing",
  "network": "eip155:84532",
  "asset": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  "amount": "1000",
  "payTo": "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
  "maxTimeoutSeconds": 300,
  "extra": {
    "operator": "0x036C6Bd4e3BAAE7EEA47a3A9c45D9836518c237F",
    "feeAccount": "0x23Cb0c6505C00954B61c0C4D139Ed08b7Cc549B9",
    "paymentFlow": "upfront"
  }
}
```

## 2. JSON Encoding Rules

All `clearing` wire objects follow strict canonical JSON rules:

- **Unsigned 64-bit integers** (`epoch`, `amount`, `cumulative`, `cumulativeDebit`, `spendable`, `chainId`, `genesisEpoch`): decimal strings with no sign and no leading zeros (`"0"` or `[1-9][0-9]*`), fitting `0 <= n <= 2^64 - 1`. JSON numbers MUST be rejected.
- **Unsigned 32-bit integers** (`opening.position`, `opening.leafCount`): JSON numbers fitting `0 <= n <= 2^32 - 1`.
- **Addresses**: `0x` followed by 40 hex characters. All-lowercase, all-uppercase, or valid EIP-55 mixed-case checksums MUST be accepted; mixed-case addresses with an invalid EIP-55 checksum MUST be rejected.
- **32-byte hashes** (`payments`, `previous`, `latest`, `salt`, `requestDigest`, `siblings[]`): `0x` followed by 64 hex characters.
- **Signatures**: `0x` followed by 130 hex characters (`r || s || v`, 65 bytes). Implementations MUST require `v in {27, 28}`, `1 <= r < secp256k1_n`, and EIP-2 low-s (`1 <= s <= secp256k1_n / 2`).
- **Unknown fields**: Unknown fields MUST be rejected at any depth inside `payload.payRequest`.

## 3. Payment Payload

`PaymentPayload.payload` has the shape `{"payRequest": <PayRequest>}`. The example below is a self-consistent vector (matching the `PaymentRequirements` above and the `SettlementResponse` in §7, with deployment `settlement = 0xEE75f520740B0B309ed0209Dbd22e3d0D2C9EEC3` and `salt = 0x57b84cad38550c6ff7fd383749859aadb9708006cbb8f521d6e546466f98a26d`):

```json
{
  "payRequest": {
    "payerState": {
      "epoch": "31",
      "account": "0xC2551BD4CB9c9fc78F4cCC8eF2C8f33E9Ea044a7",
      "payments": "0x03baf2086695be73528c5c2b1e76725f6246a86b6feada60d11098df9fe326f7",
      "previous": "0xd4f280154cb1f1ecee668774e73759cdff911f869b36bb77a89b2e1d91166e63"
    },
    "signature": "0xef8a656af0e02a705fd51610e4c3d1c694264089d579764be02f04906fb1bb9d65ad42d411cc9ceeaa5fe59d5b833bae35b25dc7657db26715a3bf547411a3a31c",
    "credits": [
      { "recipient": "0x23Cb0c6505C00954B61c0C4D139Ed08b7Cc549B9", "amount": "10" },
      { "recipient": "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c", "amount": "1000" }
    ],
    "nextSignature": "0x269e0f95fd510a32eb38b13c0e857945b563586b50a6850f54a1916df2b174e37bba16e367276c36769ef637907c67f70d94c2b40120ce5534763196b546bd891b",
    "latest": "0xe0586e892c8128930879792dfa62441112168372e1efa18b13e1a3e13677f3cc"
  }
}
```

- `payerState`: Current-epoch state committing to `payments` (cumulative payment map root including `credits`) and `previous` (root of the payer's settled row in epoch `epoch - 1`).
- `signature`: Payer's EIP-712 signature over `payerState`.
- `credits`: One or two credits sorted strictly ascending by raw 20-byte recipient address (lowercase hex order): the seller credit (`payTo`, `amount`) and, when non-zero, the fee credit (`feeAccount`, `fee`).
- `nextSignature`: Payer's EIP-712 signature over the fallback next-epoch state `{ epoch: payerState.epoch + 1, account: payerState.account, payments: creditsRoot(credits), previous: latest }`. Carrying both signatures lets a payment crossing an epoch cut settle without re-signing; at most one of the two states can apply onchain.
- `latest`: Root of the payer's latest countersigned map in `payerState.epoch` before this payment, or the empty-map root (`0xd4f280154cb1f1ecee668774e73759cdff911f869b36bb77a89b2e1d91166e63`) for the first payment of the epoch.

## 4. Cryptographic Constructions

The EIP-712 domain name (`"Base Micropayments"`), acknowledgement namespace suffix (`"_COMMONWARE_CLEARING_BAJILLION_ACKNOWLEDGEMENT"`), and operator refusal header (`X-Micropayments-Refusal`) are fixed protocol wire constants bound by Base's settlement contract and operator protocol.

### 4.1 EIP-712 State Signing

Both `payerState` and `nextState` are signed using EIP-712 with:

- Domain type: `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract,bytes32 salt)`
  - `name`: `"Base Micropayments"`
  - `version`: `"1"`
  - `chainId`: numeric EVM chain ID
  - `verifyingContract`: deployment `settlement` address
  - `salt`: deployment 32-byte `salt`
- Primary type: `State`
  - `State(uint64 epoch,address account,bytes32 payments,bytes32 previous)`

### 4.2 Account Key Encoding

Every account key in binary encodings and Merkle leaves (as distinct from `settlement_20` in `namespace` above) is encoded as 32 bytes: 12 zero bytes followed by the 20 raw address bytes (`0x00 * 12 || address_20`). Decoders MUST reject non-zero padding bytes.

### 4.3 Payment Map Merkle Tree

Given entries `(recipient, cumulative)` sorted strictly ascending by raw 20-byte `recipient`:

1. For each entry at 0-based index `i`, compute `leaf_i = SHA-256(encodeAccount32(recipient) || uint64_be(cumulative))` and `node_i = SHA-256(uint32_be(i) || leaf_i)`.
2. If the entry list is empty (`n = 0`), initialize the single level node to `SHA-256("")`.
3. Repeatedly combine adjacent pairs `(left, right)` as `SHA-256(left || right)`, pairing an odd trailing node with itself (`SHA-256(last || last)`), until one `top` node remains.
4. Bind the entry count: `root = SHA-256(uint32_be(n) || top)`.

For `n = 0`, `root` is `0xd4f280154cb1f1ecee668774e73759cdff911f869b36bb77a89b2e1d91166e63`.

`creditsRoot(credits)` computes the tree root treating each credit `(recipient, amount)` as an entry `(recipient, cumulative = amount)`.

An `Opening` (`{ position, leafCount, siblings }`) verifies entry `e` under `root` iff `position < leafCount`, `siblings.length <= 32`, walking up from `positioned(position, leaf(e))` consumes every sibling with no leftovers (pairing an odd last node with itself without consuming a sibling), and `SHA-256(uint32_be(leafCount) || top) == root`.

### 4.4 Binary Request Encoding and Digest

`encodePayRequest(req)` concatenates:

```text
uint64_be(payerState.epoch)
|| encodeAccount32(payerState.account)
|| uvarint_leb128(credits.length)
|| for each c in credits: (encodeAccount32(c.recipient) || uint64_be(c.amount))
|| payerState.previous (32 bytes)
|| latest (32 bytes)
|| payerState.payments (32 bytes)
|| signature (65 bytes)
|| nextSignature (65 bytes)
```

`requestDigest = SHA-256(encodePayRequest(req))`.

### 4.5 Operator Acknowledgement Signature

`encodeState(s)` is 104 bytes: `uint64_be(s.epoch) || encodeAccount32(s.account) || s.payments || s.previous`.

Define `unionUnique(ns, msg) = uvarint_leb128(ns.length) || ns || msg`.

The operator signs the raw 32-byte secp256k1 digest (with no EIP-191 prefix):

```text
ackNamespace = unionUnique(namespace, "_COMMONWARE_CLEARING_BAJILLION_ACKNOWLEDGEMENT")
ackDigest = keccak256(unionUnique(ackNamespace, encodeState(state)))
```

### 4.6 Binary `entryReceipt` Encoding

`entryReceipt` concatenates (max 1,307 bytes; decoders MUST reject trailing bytes and non-canonical signatures):

```text
encodeState(state)         // 104 bytes
|| payerSignature          // 65 bytes
|| operatorSignature       // 65 bytes
|| encodeAccount32(recip)  // 32 bytes
|| uint64_be(cumulative)   // 8 bytes
|| uint32_be(position)     // 4 bytes
|| uint32_be(leafCount)    // 4 bytes
|| uvarint_leb128(k)       // 1 byte, 0 <= k <= 32
|| siblings[0..k-1]        // 32 * k bytes
```

## 5. Operator HTTP Endpoints

All operator paths below are relative to the deployment's `operatorUrl`. See the [Base Micropayments HTTP API reference](https://sepolia.micropayments.base.org/docs/api.md) for the full schemas.

Clients and facilitators MUST use `https://` for remote operator endpoints (plaintext `http://` is permitted only for loopback `localhost`, `127.0.0.1`, or `[::1]` in local development) and MUST NOT follow HTTP redirects on operator requests.

### `GET /v1/epochs/current` (Client -> Operator)

- **Response (`200`):** `{ epoch, operator, settlement, deploymentId, fee }` where `epoch` is a decimal `uint64` string and `fee` (optional/nullable) is `{ account, rule }` with `rule` being `{ version: 1, flatMicro, ratePpm, minMicro, maxMicro }` (or `null` when fee-free).
- Clients MAY read `GET /v1/epochs/current` alongside `POST /v1/payments:prepare` over TLS to cache the epoch's fee rule and compute subsequent steady-state payments locally without calling `:prepare` again.

### `POST /v1/payments:prepare` (Client -> Operator)

- **Request:** `{"payer": "<EIP-55>", "credits": [{"recipient": "<payTo>", "amount": "<u64-str>"}]}`
- **Response (`200`):**
  - `typedData`: EIP-712 `{ domain, primaryType: "State", types: { EIP712Domain, State }, message }` for the open epoch `E`.
  - `next`: `{ typedData }` for fallback epoch `E + 1`.
  - `credits`: sorted array of `{ recipient, amount }` including the seller credit and optional fee credit.
  - `fee`: `{ account, amount }` or `null`.
  - `previous`: `{ payments, payerSignature, cumulativeDebit, entries }` (`payments` and `payerSignature` are `null`, `cumulativeDebit` is `"0"`, and `entries` is `[]` when the payer has not paid in epoch `E` yet).
  - `entries`: sorted cumulative entries `[{ recipient, cumulative }]` after applying `credits`.
  - `spendable`: required decimal `uint64` string of the payer's spendable balance in epoch `E` before these credits.

### `POST /v1/payments` (Facilitator -> Operator)

- **Request:** the inner `PayRequest` JSON object (NOT the x402 `PaymentPayload` wrapper) with header `Idempotency-Key` (1 to 255 printable ASCII bytes `0x21..0x7E`, generated randomly per fresh digest).
- **Response (`200`):** `{ requestDigest, ack: { epoch, account, cumulativeDebit, payments, previous, payerSignature, operatorSignature }, receipts: [{ recipient, cumulative, opening: { position, leafCount, siblings }, entryReceipt }] }`. Replayed answers carry `Idempotent-Replayed: true` and echo `Idempotency-Key`.
- **Refusal (`4xx`/`5xx` with `X-Micropayments-Refusal: true`):** `{ error: { code, message } }`.

## 6. Client Preparation, Verification, and Recovery

1. **Requirement validation:** The client MUST match `network`, `asset`, `operator`, and `feeAccount` against a pinned deployment, require `extra.paymentFlow === "upfront"`, reject any requirement with `extra.assetTransferMethod` present, verify `payTo` is non-zero and neither `payer` nor `feeAccount`, and verify `amount` is a positive `uint64` within the effective cap.
2. **Prepare and steady-state local signing:**
   - On cold start, after idle periods approaching one epoch, when cached spendable balance is below `amount + fee`, or when unresolved authorizations await reconciliation, the client calls `POST <operatorUrl>/v1/payments:prepare` (and MAY call `GET <operatorUrl>/v1/epochs/current` in parallel) over authenticated transport against its canonical or out-of-band configured `operatorUrl`.
   - Once synced with a verified `prepare` and matching `GET /v1/epochs/current` fee rule (`version == 1`, `flatMicro <= 10^9`, `ratePpm <= 200_000`, `minMicro <= 10^9`, `maxMicro <= 10^10`, `minMicro <= maxMicro`, non-zero charge, fee formula `ceil(clamp(flatMicro + ratePpm * amount, minMicro, maxMicro) / 1_000_000)` saturating at `uint64` max, matching `prepare.fee`), the client MAY build and sign steady-state dual-epoch payments locally with zero per-request operator calls while its cached epoch state is fresh and its conservative local `spendable` balance covers `amount + fee` (decrementing local `spendable` by `amount + fee` after each verified receipt, and enforcing at most 64 distinct recipients per epoch with no `uint64` overflow).
   - If a locally signed payment receives a resyncable refusal (`clearing_payment_refused`, `clearing_operator_error`, or core `invalid_payload`/`unknown_error`), the client MUST refresh state directly from its pinned `operatorUrl` over authenticated transport (never adopting unauthenticated epoch or balance state from a resource server), reconcile purely before committing, and trigger an automatic retry ONLY when the operator proves the pending payment could not have settled (for example concurrent-device divergence where the operator's cumulative entries do not dominate the pending payment's entries) or the payment is still open and a fresh quote for its original epoch shows a different fee; it MUST NOT auto-retry if the pending payment was taken, unchanged, past `E + 1`, or ambiguous (such as another device advancing after the pending payment may have settled). A client MUST NOT carry a cached fee rule into a new epoch based on a fallback receipt.
3. **Pre-sign checks:** Before signing or committing any local state or counter mutation, the client MUST verify that:
   - Both `typedData` and `next.typedData` have the exact `State` schema and pinned EIP-712 domain (including `salt`) and name `payer`.
   - `payerState.epoch` does not regress below the client's last countersigned epoch.
   - Within the same epoch (`payerState.epoch == last.epoch`), `payerState.previous == last.previous` and either `previous` matches the client's last countersigned state or `previous.entries` is non-empty, monotonically preserves every `(recipient, cumulative)` in `last.entries` (`previous.entries[r] >= last.entries[r]`), and carries a valid self-signature by `payer` (supporting concurrent devices with the same key while rejecting same-epoch resets or replays of older states).
   - Across an adjacent epoch boundary (`payerState.epoch == last.epoch + 1`), after reconciling candidate unresolved payments from `last.epoch` against the prepare response, `payerState.previous` MUST equal the verified final payments root of `last.epoch` (`unresolved.payerState.payments` if an unresolved payment from `last.epoch` landed before the cut, otherwise `last.payments`).
   - Whenever no local countersigned state is held for `payerState.epoch`, `previous` MUST be empty (`payments: null`, `payerSignature: null`, `entries: []`, `cumulativeDebit: "0"`) or carry a valid self-signature by `payer` whose `entries` reproduce `previous.payments` and `previous.cumulativeDebit`.
   - `fee` (if present) pays `feeAccount`, `credits` equals the sorted set `[payTo, fee?]` (omitting zero fee), `amount + fee <= effectiveCap`, and `spendable >= amount + fee`.
   - `entries` equals `previous.entries` with `credits` added, the sum of all `entries[].cumulative` does not overflow `uint64`, `paymentsRoot(entries) == payerState.payments`, and `next.typedData.message` equals `{ epoch + 1, payer, creditsRoot(credits), latest }`.
4. **Settlement receipt verification:** On a `success: true` `SettlementResponse`, before updating local state, the client MUST verify that `transaction` equals the pending `requestDigest` (§4.4) and, if `extra.requestDigest` is present, that it equals `transaction`; decode `extra.receipt.entryReceipt` (§4.6) and verify it matches the JSON `extra.receipt` fields (`recipient == payTo`, `cumulative >= amount`, `opening`); verify that the decoded state equals either `payRequest.payerState` (epoch `E`) or `nextState` (epoch `E + 1`) with the matching payer signature; verify `operatorSignature` recovers to `deployment.operator` under the pinned `(chainId, settlement, salt)` (§4.5); and verify `opening` against `payments` (§4.3). Only after all checks pass MUST the client advance its local countersigned state to the landed epoch (`E` with `entries`, or `E + 1` with `credits` as entries) and clear the in-flight payment. If receipt verification fails on an otherwise delivered resource response, the client SHOULD surface an error callback without discarding the response and MUST record the payment as unresolved for reconciliation on the next `prepare`.
5. **In-flight serialization and recovery:** Because every payment in an epoch extends the payer's single cumulative payment map root, clients MUST serialize payments per `(payer, deployment)` (at most one payment in flight at a time; default in-flight limit 60 s). When a facilitator returns non-terminal `settlement_pending` carrying `transaction = requestDigest`, the resource server's settlement retry protocol retries Settle once with the identical payload and requirements so transient operator timeouts resolve server-side without a second client request. If a resource server nevertheless surfaces `settlement_pending` to the client with `transaction` matching the pending `requestDigest`, the client SHOULD resend the identical signed `payRequest` bytes only when the transport unambiguously binds the retry to the original resource request and the `(payTo, amount)` still fits within `effectiveCap`; when the transport cannot uniquely correlate the retry to the original request (for example when concurrent requests may target different resources at the same `(payTo, amount)`), the client MUST fail closed by marking the payment unresolved rather than caching a payload for resend, and MUST refuse to sign any subsequent payment whose `payerState` or `nextState` matches a still-open unresolved authorization (preventing a deterministic signer from re-emitting an identical authorization for a different request while the prior one can still settle). On any other failure, a second `settlement_pending`, or expiry of the in-flight limit, the client marks the payment unresolved, retains every still-open unresolved authorization up to a hard cap of 16 (refusing to sign new payments without evicting any live authorization once 16 remain open until reconciliation or epoch expiry frees a slot), and reconciles candidate outcomes against `prepare` responses, committing local state and counter updates only after all pre-sign checks pass. In-flight serialization and open unresolved authorization tracking (up to 16) are scoped per client instance in memory. On a cold restart, the client recovers state from the operator's `POST /v1/payments:prepare` response by verifying the payer's own signature over `previous` (§6.3), relying on root chaining and facilitator `requestDigest` deduplication to prevent double-charging if an earlier payment was still in flight across the restart.

## 7. Facilitator Verification and Settlement

### Verify

Verify is intentionally offline and MUST NOT submit to the operator (stateless balance or epoch reads cannot guarantee admission without locking the payer's sequential state, which is why `clearing` uses the `upfront` flow so Settle establishes validity before resource execution per core v2 §6.1). If the facilitator has not loaded a deployment for the requested network, Verify MUST fail with `clearing_operator_error`. Otherwise, Verify MUST check each rule below and fail with `clearing_invalid_payload` if any check fails:

1. `payload` decodes strictly as `{"payRequest": ...}` with no unknown fields.
2. `scheme`, `network`, `asset`, and `extra.{operator, feeAccount}` match the loaded deployment in both `requirements` and `payload.accepted`; `extra.paymentFlow` is `"upfront"` and `extra.assetTransferMethod` is absent in both; and `requirements` agrees with `payload.accepted` on `payTo` and `amount`.
3. `payTo` is non-zero, not `feeAccount`, and not `payerState.account`; `payerState.account` is non-zero and not `feeAccount`; `amount` is a positive `uint64`.
4. `payerState.epoch < 2^64 - 1` (so `nextState.epoch = payerState.epoch + 1` does not overflow `uint64`) and `latest !== payerState.payments`.
5. `signature` over `payerState` and `nextSignature` over `nextState` both recover to `payerState.account`.
6. `credits` has 1 or 2 strictly sorted non-zero entries: one paying `payTo` exactly `amount`, and an optional second paying `feeAccount` at most the facilitator's configured `maxFee`, with `amount + fee <= 2^64 - 1`.

### Settle

0. **Run Verify first:** Because `upfront` skips `/verify`, Settle MUST run every Verify check (steps 1 to 6 above) before claiming the digest or submitting to the operator (returning `clearing_operator_error` when no deployment is loaded, and `clearing_invalid_payload` on any payload or requirement check failure).
1. **Claim atomically:** Claim `requestDigest` in the deduplication store with an owner token, random `Idempotency-Key` (or the parked/lapsed key on retry), and a lease exceeding the send budget. Reject `settled` with `duplicate_settlement`, an active lease with `settlement_pending` (`transaction = requestDigest`), and store errors with `clearing_store_unavailable`.
2. **Submit with retries:** `POST <operatorUrl>/v1/payments` with the inner `payRequest` and `Idempotency-Key`. Retry transport errors, transient gateway errors lacking `X-Micropayments-Refusal: true` (such as `502`/`503`/`504`), and transient refusal codes (`invalid_body`, `busy`, `storage_unavailable`, `epoch_limit_reached`; facilitators MAY also retry `503` `control_lost` or `paused` when `Retry-After` fits within the deadline, or surface them as `clearing_operator_error`) respecting `Retry-After` until the deadline budget expires. Map terminal operator refusals by code first (then HTTP status):
   - `insufficient_spendable` (`422`) -> `clearing_insufficient_funds`
   - `idempotency_key_mismatch` (`409`) -> `duplicate_settlement`
   - `wrong_epoch` (`409`), `fee_mismatch` (`409`), `invalid_credits` (`422`), `duplicate_recipient` (`422`), `fee_required` (`422`), `fee_account_payer` (`422`), `fee_account_recipient` (`422`), `malformed_request` (`400`), `invalid_parameter` (`400`), `payload_too_large` (`413`), `unsupported_media_type` (`415`), or any other unrecognized `422` refusal -> `clearing_payment_refused`
   - `stale_state` (`409`), `invalid_signature` (`422`, which after Verify's offline signature check indicates payment-map divergence on the operator), `operator_halted` (`409`), `unauthorized` (`401`), `invalid_idempotency_key` (`400`), `internal_error` (`500`), or any other unrecognized non-`422` refusal -> `clearing_operator_error`. Note that because the operator retains replay metadata only for each payer's latest admitted request per epoch, `stale_state` on a retried digest does not prove nonpayment if the payer has since signed a newer state in that epoch; releasing the lock is still safe because the operator will never admit or replay that superseded digest.
   - Release the lock on terminal non-settled refusals; park the `Idempotency-Key` in the store (TTL at least 2 hours) and return `settlement_pending` (`transaction = requestDigest`) if the deadline expires without a final answer.
3. **Check idempotent replay:** If the response carries `Idempotent-Replayed: true`, the facilitator MUST accept it only when the response echoes a single `Idempotency-Key` header matching the key sent; otherwise it MUST return `duplicate_settlement`.
4. **Verify receipt:** The facilitator MUST verify that `requestDigest` matches, `ack` matches `payerState` or `nextState` with matching `payerSignature`, `operatorSignature` recovers to `deployment.operator`, exactly one receipt pays `payTo`, `entryReceipt` decodes cleanly and matches `ack` and the JSON receipt fields, `cumulative >= amount`, and `verifyOpening` succeeds under `ack.payments`. On mismatch, return `clearing_invalid_receipt`.
5. **Mark settled and respond:** Compare-and-set the store entry from the held lock (checking `owner`) to `settled` (TTL at least 2 hours). If the CAS fails because the lease lapsed, read the store state and return `duplicate_settlement` if the store already reads `settled`, or `settlement_pending` otherwise. Otherwise return `SettlementResponse` with `transaction` set to the offchain `requestDigest` commitment identifier (never an onchain tx hash) and `extra` carrying the operator's `payTo` `receipt` object (note that `SettlementResponse.extra` is a scheme extension field not yet listed in core v2 §5.3.2; receivers MUST ignore unrecognized keys in `extra`, and if an implementation also includes `extra.requestDigest`, receivers MUST verify it equals `transaction`). Before invoking the resource handler under `upfront`, the resource server MUST verify `SettlementResponse.network == deployment.network`, `SettlementResponse.payer` (when supplied) equals `payRequest.payerState.account`, `SettlementResponse.transaction == requestDigest` (§4.4), `payRequest.credits` carries the exact required `(payTo, amount)` credit (plus at most one fee credit to `feeAccount`, with valid payer/recipient separation and `latest != payerState.payments`), the payer signature over the countersigned state recovers to `payerState.account`, and the operator's countersigned `extra.receipt` verifies under the pinned deployment's `operator`, `settlement`, and `salt` (`cumulative >= amount` and Merkle opening), failing closed with `clearing_invalid_receipt` if any check fails. Because `entryReceipt` commits to the payer's cumulative epoch total for `payTo` rather than per-request `credits` or `requestDigest`, stateless resource servers trust the facilitator for per-request attribution and single-use deduplication; servers that track the highest accounted cumulative total per `(deployment, payer, epoch, payTo)` account for previously unused aggregate credit to `payTo` while still relying on the facilitator wherever per-request attribution is required (see §8.5). On success, resource servers MUST forward `SettlementResponse` (including `extra`) unchanged to the client (for example in the `PAYMENT-RESPONSE` header on HTTP).

### SettlementResponse Examples

**Success:**

```json
{
  "success": true,
  "payer": "0xC2551BD4CB9c9fc78F4cCC8eF2C8f33E9Ea044a7",
  "transaction": "0x0946938d7c6ec70a2e6d4bbb740c17eb71762994e5a9eddd5f87f6e9806bf78d",
  "network": "eip155:84532",
  "extra": {
    "receipt": {
      "recipient": "0x9016f819dB4A918024fa45Cebaa6BbF2D3A5493c",
      "cumulative": "4000",
      "opening": {
        "position": 1,
        "leafCount": 2,
        "siblings": ["0x8219787718d4e84b8105635fed3b5e8274a19d8f7cca755e51fc2be73a93b356"]
      },
      "entryReceipt": "0x000000000000001f000000000000000000000000c2551bd4cb9c9fc78f4ccc8ef2c8f33e9ea044a703baf2086695be73528c5c2b1e76725f6246a86b6feada60d11098df9fe326f7d4f280154cb1f1ecee668774e73759cdff911f869b36bb77a89b2e1d91166e63ef8a656af0e02a705fd51610e4c3d1c694264089d579764be02f04906fb1bb9d65ad42d411cc9ceeaa5fe59d5b833bae35b25dc7657db26715a3bf547411a3a31c49750fd22bf79fbf2c95bd912265b8a0708ffe5b6824cf9272b33987527523294f5fecdf66c324bc852eb2946cadcf8f6417d585190881fd79f39c89733716b81b0000000000000000000000009016f819db4a918024fa45cebaa6bbf2d3a5493c0000000000000fa00000000100000002018219787718d4e84b8105635fed3b5e8274a19d8f7cca755e51fc2be73a93b356"
    }
  }
}
```

**Indeterminate (`settlement_pending`):**

```json
{
  "success": false,
  "errorReason": "settlement_pending",
  "payer": "0xC2551BD4CB9c9fc78F4cCC8eF2C8f33E9Ea044a7",
  "transaction": "0x0946938d7c6ec70a2e6d4bbb740c17eb71762994e5a9eddd5f87f6e9806bf78d",
  "network": "eip155:84532"
}
```

## 8. Security, Custody, Withdrawals, and Trust

1. **Custody of deposited funds:** All USDC balances are held by the onchain settlement contract (`settlement`), which has no privileged owner withdrawal path. Only certified epoch closes signed by a quorum of validators (`f + 1` of `3f + 1` secp256k1 validator signatures checked via `ecrecover`) can update account balances or payouts, and validators verify every debited row against the payer's EIP-712 `State` signature. The operator therefore cannot forge a debit, steal deposited USDC, or redirect funds to an unauthorized recipient.
2. **Dual-epoch signature safety:** Each payment signs both `payerState` (epoch `E`, cumulative entries including `previous.entries`) and fallback `nextState` (epoch `E + 1`, crediting only `credits` on top of `latest`). The settlement contract enforces strictly consecutive certified epoch closes (`close.epoch == epoch + 1` and `close.parent == lastDigest`), and the validator quorum verifies that each payer's epoch `E + 1` `previous` row root matches its posted epoch `E` payments root before certifying the close: if `payerState` settles in epoch `E`, `nextState.previous` (`latest`) no longer matches `payerState.payments`, so `nextState` cannot apply in epoch `E + 1`; if `payerState` misses epoch `E`'s cut, `payerState` cannot apply once epoch `E` closes, leaving only `nextState` valid for epoch `E + 1`. At most one of the two states can ever apply onchain.
3. **Deposits, withdrawals, and unilateral halt exit:**
   - **Deposit:** A client approves USDC to `settlement` and calls `deposit(uint64 amount)` (minimum 1 USDC; credits `msg.sender`). The deposit is queued onchain and becomes spendable once the next epoch close credits it (typically 1 to 2 epochs).
   - **Soft withdrawal (cooperative):** An account signs an EIP-712 `Withdrawal` and submits it to `POST <operatorUrl>/v1/withdrawals` (from 1 base unit, one per account per epoch). The operator deducts the amount from `spendable` immediately; once that epoch's close posts onchain, anyone may claim the payout to the account via `withdrawPayout(epoch, proof)` using the payout proof from `GET /v1/epochs/{epoch}/payouts/{address}` (or directly from the validator at `GET /validator/v1/epochs/{epoch}/payouts/{address}`).
   - **Forced withdrawal (unilateral):** An account calls `forceWithdraw(uint64 amount, proof)` directly on `settlement` with a validator balance proof (`GET /validator/v1/accounts/{address}/balance-proof`) under the last posted balances root (minimum 1 USDC, no fee, capped at 100 queued withdrawals).
   - **Halt escape hatch:** The settlement contract tracks a running hash over both the deposit and forced-withdrawal queues and reverts any close that skips queued items. If any queued deposit or forced withdrawal remains unprocessed for 86,400 seconds (24 hours), anyone may call `halt()` on `settlement`, permanently halting new closes. Posted payouts remain claimable, every account withdraws its last posted balance with `claimBalance` and a validator proof, and unprocessed deposits are refunded via `claimDeposit`.
4. **Omission proofs against posted closes:** While the operator cannot forge debits or double-apply dual-epoch signatures, it can omit a payment for which it issued an offchain `entryReceipt` from the close of that receipt's epoch. Because `entryReceipt` commits to one concrete landed `epoch` (either `E` or `E + 1`) under the operator's secp256k1 acknowledgement over `state` and the Merkle opening for `(recipient, cumulative)`, and cumulative totals reset at epoch boundaries, a recipient proves an operator omission offchain by presenting its verified `entryReceipt` together with the validator opening (or non-inclusion proof) for that single signed `(entryReceipt.epoch, payer, recipient)` (`GET /validator/v1/epochs/{epoch}/openings/{sender}/{receiver}`) in the posted close of `entryReceipt.epoch` showing a settled cumulative credit below `entryReceipt.cumulative`.
5. **Facilitator trust boundary (per-request attribution and single use):** Stateless resource server receipt verification (§7 step 5) proves that the operator countersigned the landed `(epoch, payer, payments)` state and that `(payer, payTo)` reached at least `cumulative >= amount` in that epoch (catching fabricated `success: true` answers, wrong-deployment receipts, and receipts below `amount`). However, because EIP-712 `State` and `entryReceipt` commit to the epoch's cumulative total for `payTo` and not to per-request `credits` or `requestDigest`, checking `cumulative >= amount` alone does not prove how much `cumulative` increased or which request caused the increase. A stateless resource server therefore trusts the facilitator both for **per-request attribution** (submitting `payRequest` to the operator rather than returning a prior countersigned state from the same epoch) and for **single-use deduplication** across replays. A resource server that wants to account for previously unused aggregate credit without trusting the facilitator for balance accounting MAY track the highest accounted cumulative total keyed by `(deployment, payer, epoch, payTo)`, requiring `entryReceipt.cumulative - highest >= amount` before advancing `highest` (and rejecting already-settled `requestDigest` values); even with that local accounting, the receipt proves only that aggregate credit to `payTo` increased in that epoch, so facilitator trust remains explicit wherever per-request attribution is required.

---

## Version History

| Revision | Date | Changes | Authors |
| -------- | ---- | ------- | ------- |
| [#4735](https://github.com/x402-foundation/x402/pull/4735) | 2026-12-15 | Remove obsolete shard routing guidance | @patnir |
| [#4719](https://github.com/x402-foundation/x402/pull/4719) | 2026-12-14 | Clarify recovery after a client restart | @phdargen |
| [#4724](https://github.com/x402-foundation/x402/pull/4724) | 2026-12-14 | Remove the operator access key | @patnir |
| [#4687](https://github.com/x402-foundation/x402/pull/4687) | 2026-12-14 | Document steady-state local signing | @patnir |
| [#4619](https://github.com/x402-foundation/x402/pull/4619) | 2026-12-11 | Initial draft | @patnir |
