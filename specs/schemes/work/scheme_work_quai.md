# Scheme: `work` on `Quai`

## Summary

A client pays for a resource by solving a Quai mining job issued for the
provider's reward address. The client needs neither a funded account nor a
connection to a mining pool. A solution can pay for access even when it
falls short of the mining source's threshold for a reward.

This binding implements the [`work` scheme](scheme_work.md) for
[x402 v2](../../x402-specification-v2.md#5-types). It uses the `upfront`
flow so that only the request that claims the proof can run the handler.

## Supported Networks

All three work profiles use the following CAIP-2 identifiers.

| Quai network configuration | `network` |
| --- | --- |
| Colosseum | `quai:9` |
| Orchard | `quai:15000` |

## Terminology

| Term | Meaning |
| --- | --- |
| Mining source | The pool or node that supplies mining jobs and accepts eligible solutions. |
| Issuer | The component that obtains a job from the source for the provider's `payTo` address. |
| Job | The mining challenge, including the public template and its validity window. |
| Profile | Versioned rules for constructing a candidate and evaluating its proof. |
| Candidate | The bytes constructed from the job and the client's solution. |
| Score | The unsigned integer derived from the proof function's output. |
| Payment target | The highest score that qualifies a solution for x402 payment. |
| Native target | The highest score the mining source accepts for submission. |
| Fingerprint | A deterministic identifier for a candidate used to prevent replay. |

## Payment Flow

1. The issuer obtains a fresh job for `payTo`. The resource server offers it
   in `PaymentRequired.accepts` with the profile and price.
2. The client selects a supported offer, derives the payment target from
   `amount`, and solves the job.
3. The client retries the request with a `PaymentPayload` containing the
   original offer and its solution.
4. The server checks the offer against the original terms and calls
   `/settle`. The facilitator authenticates the job, validates the proof,
   and atomically claims its fingerprint.
5. After successful settlement the server runs the handler and returns
   the result with the settlement receipt. If the handler fails, the
   proof remains consumed.

The issuer can submit a settled solution that also meets the native target
without waiting for the handler to finish.

## Supported Work Profiles and Discovery

| Profile | Mining job |
| --- | --- |
| `quai/sha256d-v1` | [Auxiliary proof of work (AuxPoW) with SHA-256d](#sha-256d-and-scrypt) |
| `quai/scrypt-v1` | [AuxPoW with Scrypt](#sha-256d-and-scrypt) |
| `quai/kawpow-v1` | [Quai KAWPOW](#kawpow) |

A facilitator MUST advertise only profiles for which it can authenticate the
job, check freshness and reward binding, and verify the proof. The following
example shows one entry in the `kinds` array from `/supported`.

```json
{
  "x402Version": 2,
  "scheme": "work",
  "network": "quai:9",
  "extra": {
    "name": "x402-work",
    "version": "1",
    "profiles": ["quai/sha256d-v1", "quai/scrypt-v1", "quai/kawpow-v1"]
  }
}
```

The server MUST match the version, scheme, and network, copy `extra.name`
and `extra.version` verbatim, and select one advertised identifier per offer
as `extra.profile`. Missing or empty `profiles` means no profiles are available.
A verifier MUST reject an unadvertised profile. If a job is unavailable, the
server SHOULD omit that offer and MUST preserve other available offers.

## Amount and Payment Target

The [payment envelope](scheme_work.md#payment-envelope) sets `asset` to `"hash"`.
For all three Quai profiles, `amount` MUST be a base-10 integer string from
`1` through `2^256` without leading zeros. Each profile maps native results
to uniformly distributed uint256 scores. For amount `a`, use integer arithmetic.

```text
target = floor(2^256 / a) - 1
valid  = score <= target
```

The exact acceptance probability is
`floor(2^256 / a) / 2^256`, and the exact expected trials are its reciprocal.
This quantization is negligible for ordinary prices but can be material near
`2^256`. The target is derived and MUST NOT be transmitted independently. Work
from different profiles is not economically interchangeable.

Providers SHOULD choose prices that fit the expected job lifetime. For
example, at 65,536 expected trials per payment and 67,108,864 per native
share, about one in 1,024 payment proofs qualifies for native submission.
In general this fraction is approximately `a / w` for native expectation
`w >= a`. Independent proofs MUST NOT be combined into a native share.

## `PaymentRequirements`

This offer uses the KAWPOW [reference vector](#reference-vectors).
The job ID, times, and reward address illustrate the envelope.

```json
{
  "scheme": "work",
  "network": "quai:9",
  "asset": "hash",
  "amount": "65536",
  "payTo": "0x0123456789abcdef0123456789abcdef01234567",
  "maxTimeoutSeconds": 30,
  "extra": {
    "paymentFlow": "upfront",
    "name": "x402-work",
    "version": "1",
    "profile": "quai/kawpow-v1",
    "job": {
      "id": "source-job-42",
      "expiresAt": 1770000015,
      "refreshAfter": 1770000004,
      "work": {
        "headerHash": "c09b76e782c9c43795599f0e3f204ea87efab090800055547621301b0f5fa899",
        "seedHash": "a92afa474bb50595e467a1722ed7a74fc00b3307de5022d5b76cf979490f2222",
        "height": 1219736,
        "bits": "1d00ffff"
      }
    }
  }
}
```

The `payTo` address MUST be the Quai reward destination bound to the issued
job. The server MUST advertise `extra.paymentFlow: "upfront"`. Clients and
facilitators MUST reject offers that omit it or specify another flow.
Only the following fields are permitted in `extra` and its `job` object.
All are required except `refreshAfter`.

| Field | Rule |
| --- | --- |
| `paymentFlow` | Literal `"upfront"`. |
| `name` | Literal `"x402-work"`. |
| `version` | Literal `"1"`. |
| `profile` | One of the identifiers above, including its revision. |
| `job.id` | Source job identifier, a string of 1 to 128 characters. |
| `job.expiresAt` | Expiry in positive integer Unix seconds, no later than `maxTimeoutSeconds` after issuance. |
| `job.refreshAfter` | Optional positive integer Unix timestamp in seconds strictly before expiry. |
| `job.work` | Public mining template for the selected profile. |

The client MUST stop solving at `refreshAfter` if present, otherwise at
`expiresAt`, and request a fresh offer without payment. A source update can
invalidate the job sooner. The server MUST reuse the selected job on a paid
retry and verify it against the original offer.

## `PaymentPayload`

The client MUST copy the selected offer unchanged into `accepted`. The
`payload` object MUST contain only `solution`, with the fields defined by
the selected profile. The following payment answers the KAWPOW offer above.

```json
{
  "x402Version": 2,
  "accepted": {
    "scheme": "work",
    "network": "quai:9",
    "asset": "hash",
    "amount": "65536",
    "payTo": "0x0123456789abcdef0123456789abcdef01234567",
    "maxTimeoutSeconds": 30,
    "extra": {
      "paymentFlow": "upfront",
      "name": "x402-work",
      "version": "1",
      "profile": "quai/kawpow-v1",
      "job": {
        "id": "source-job-42",
        "expiresAt": 1770000015,
        "refreshAfter": 1770000004,
        "work": {
          "headerHash": "c09b76e782c9c43795599f0e3f204ea87efab090800055547621301b0f5fa899",
          "seedHash": "a92afa474bb50595e467a1722ed7a74fc00b3307de5022d5b76cf979490f2222",
          "height": 1219736,
          "bits": "1d00ffff"
        }
      }
    }
  },
  "payload": {
    "solution": {
      "nonce": "0x000100000753f8e6",
      "mixHash": "0xe1837a2b25364d04a5b05458a066d236a747e047bdebbf12512130a9c271afc5"
    }
  }
}
```

## Work Profiles

Hex strings in `job.work` MUST be lowercase without a prefix. Hex strings in
`solution` MUST use lowercase digits and the `0x` prefix.

### SHA-256d and Scrypt

`quai/sha256d-v1` and `quai/scrypt-v1` share the following `job.work` format.

```json
{
  "extraNonce1": "01020304",
  "extraNonce2Size": 4,
  "previousBlockHash": "0000000000000000000000000000000000000000000000000000000000000000",
  "coinbase1": "0102",
  "coinbase2": "000000000304",
  "merkleBranches": [
    "1111111111111111111111111111111111111111111111111111111111111111"
  ],
  "version": "20000000",
  "bits": "1d00ffff",
  "time": "65b00000"
}
```

The provider copies the `mining.notify` values without altering their bytes and
adds `extraNonce1` and `extraNonce2Size` from the same Stratum subscription.
Those subscription values are required because a notification alone is not a
self-contained SHA-256d or Scrypt job.

| Field                     | Rule                                           |
| ------------------------- | ---------------------------------------------- |
| `extraNonce1`             | Exactly 4 bytes                                |
| `extraNonce2Size`         | Integer `4`                                    |
| `previousBlockHash`       | Exactly 32 bytes in Stratum word-swapped order |
| `coinbase1`, `coinbase2`  | Even-length hex, at most 512 KiB combined      |
| `merkleBranches`          | At most 64 entries of 32 bytes each            |
| `version`, `bits`, `time` | Exactly 4 bytes                                |

No other fields are allowed.

For HTTP deployments, see [HTTP size limits](#http-size-limits).

The corresponding `solution` object has this form.

```json
{
  "extraNonce2": "0x00000001",
  "time": "0x65b00000",
  "nonce": "0x00000002"
}
```

Exactly these three fields are required. Each is 4 bytes. Version 1 forbids
time and version rolling. After removing the prefix, `solution.time` MUST
equal `job.work.time`.

#### Candidate construction

Let `wordSwap32` reverse the bytes within each four-byte word of a 32-byte value.

```text
coinbase =
  hex(coinbase1) ||
  hex(extraNonce1) ||
  hex(solution.extraNonce2) ||
  hex(coinbase2)

merkle = SHA256d(coinbase)
for branch in merkleBranches:
  merkle = SHA256d(merkle || hex(branch))

header =
  uint32le(version) ||
  wordSwap32(hex(previousBlockHash)) ||
  merkle ||
  uint32le(solution.time) ||
  uint32le(bits) ||
  uint32le(solution.nonce)
```

For `quai/sha256d-v1`, the native digest is `SHA256d(header)`.

For `quai/scrypt-v1`, the native digest is
`scrypt(header, header, N=1024, r=1, p=1, dkLen=32)`.

For both profiles, reverse the 32 digest bytes and interpret the result as an
unsigned big-endian integer. That integer is the profile score.

### KAWPOW

The KAWPOW example in [`PaymentRequirements`](#paymentrequirements) shows
all four required fields of `job.work`.

The provider copies `header_hash`, `seed_hash`, `height`, and `bits` from one
Quai KAWPOW `mining.notify` message without altering them. `job.id` carries its
`job_id`, `amount` derives the payment target, and job freshness carries the
invalidation semantics of `clean`. The Stratum target MUST NOT also appear in
`job.work`.

`headerHash` is the exact 32-byte input passed to the Quai KAWPOW kernel. For a
Quai Ravencoin-style header, it is the byte-reversed SHA256d digest of the
80-byte KAWPOW input that excludes nonce and mix hash. A solver MUST use these
bytes directly and MUST NOT reverse them again. The provider MUST NOT
recompute the source-issued value.

`seedHash` is exactly 32 bytes and MUST equal Quai KAWPOW `SeedHash(height)`.
Quai KAWPOW v1 uses 7,500 heights per epoch. `height` is a non-negative safe
integer. `bits` is the source job's 4-byte compact difficulty value. The
x402 payment target is derived separately. Hex follows the
[common rules](#work-profiles). No other fields are allowed.

The [KAWPOW solution](#paymentpayload) MUST contain exactly two fields.
`nonce` is exactly 8 bytes and `mixHash` is exactly 32 bytes. Interpret `nonce`
as an unsigned 64-bit hexadecimal integer. Run Quai KAWPOW with the bytes of
`job.work.headerHash`, that nonce, and `job.work.height`. Let `digest` and
`result` be the raw KAWPOW outputs. The bytes of `solution.mixHash` MUST equal
`digest`. When using go-quai `VerifyKawpowShare`, reverse its returned
calculated mix hash before this comparison. Interpret `result` as an unsigned
big-endian integer to obtain the profile score.

Implementations MUST use the Quai KAWPOW parameters for the network revision
identified by this profile. A generic Ethash or Ravencoin verifier is not
sufficient. Before proof evaluation, a verifier MUST reject a `seedHash` that
does not match `height`. The adapter MUST also confirm that `headerHash`,
`height`, and `bits` match its retained source job.

## Facilitator Validation

The facilitator performs these checks during `/settle`. The `upfront` flow
omits a separate `/verify` call. The facilitator MUST match `accepted` exactly to
the trusted requirement and validate the network, profile, asset, amount,
job and solution. It SHOULD perform structural and replay checks before
expensive proof evaluation.

### Job authenticity

To establish [job authenticity](scheme_work.md#job-authenticity), the
facilitator MUST authenticate the complete public job, including the mining
template and timestamps, together with the profile and payment terms.
Matching `job.id` alone is insufficient.

The facilitator MAY compare the offer with trusted issuer records, either
locally or through an authenticated issuer service. It MAY also verify an
issuer attestation covering the same data. For example, an issuer and
facilitator that share a secret can use a hash-based message authentication
code (HMAC) to authenticate the attestation. They exchange it directly,
without adding fields to the client-facing job.

### Reward binding

The issuer MUST obtain the job for `payTo`. A Stratum adapter does this by
authorizing `payTo` as the account portion of the worker name and retaining the
authenticated session privately. A solo adapter does it by setting the native
work object's primary coinbase.

For all three Quai profiles, the verifier MUST establish that the mined
candidate commits to that primary coinbase. In SHA-256d and Scrypt, the
coinbase transaction commits the Quai seal hash containing the primary
coinbase. In KAWPOW, that commitment flows through the auxiliary coinbase
Merkle root into `job.work.headerHash`.

### Job freshness

The facilitator MUST reject expired or superseded jobs at claim time. An
attestation of issuance alone cannot establish whether the mining source
has since invalidated the job.

### Proof validation

The facilitator MUST reconstruct the candidate and verify the solution using
the selected [work profile](#work-profiles). It MUST reject invalid proofs
and scores above the [payment target](#amount-and-payment-target).

### Proof fingerprint

Compute the replay key from the candidate bytes.

```text
fingerprint = SHA256(
  UTF8(profile) || 0x00 ||
  UTF8(network) || 0x00 ||
  candidate
)
```

For SHA-256d and Scrypt, `candidate` is the 80-byte header. For KAWPOW it is
`headerHash || uint64be(nonce) || mixHash`. Profile and network MUST contain no
NUL byte. The fingerprint identifies the computed work across source sessions
and transport job identifiers. Job identity and reward binding are verified
separately.

## Settlement and Replay Protection

### Atomic consumption

Before returning success, the facilitator MUST atomically record the
fingerprint and its requirement binding only if the fingerprint is
unconsumed. The binding includes the scheme, network, asset, amount,
reward address, timeout, profile, job ID, expiry and optional refresh time.

The fingerprint alone is the replay key. A different job ID or binding
MUST NOT allow a second claim of the same fingerprint. Distinct valid
solutions to one job have separate fingerprints and can settle independently.
The server MUST wait for successful settlement before executing the handler.

Payment shares may never reach a pool or node, so there is no onchain record
from which to reconstruct spent proofs. All processes that can settle the
same work MUST share a durable replay store, including across facilitator
changes. They MUST retain the fingerprint for as long as the candidate could
be accepted under any job. At most one concurrent claim can succeed.

### `SettlementResponse`

On success the facilitator MUST copy `network` and `amount` from the offer,
omit `payer`, and use the lowercase `0x`-prefixed fingerprint as
`transaction`. The KAWPOW example produces this receipt.

```json
{
  "success": true,
  "transaction": "0x8484b101568bd661417091fd629d6585f7a79a69f7ecc5b9bd2b9fec2ce60629",
  "network": "quai:9",
  "amount": "65536"
}
```

### Native work submission

After successful settlement the issuer can submit eligible solutions without
waiting for the resource handler. It MUST route submissions through the
process or service that owns the original source session. A Stratum adapter
uses the following parameters.

| Profile            | Stratum `mining.submit` parameters             |
| ------------------ | ---------------------------------------------- |
| SHA-256d or Scrypt | `[worker, job.id, extraNonce2, time, nonce]`   |
| KAWPOW             | `[worker, job.id, nonce, job.work.headerHash, mixHash]` |

The `0x` prefix is removed from solution fields for Stratum submission.

An adapter MUST establish the current native workshare target independently of
the amount-derived payment target. A valid x402 payment meets the payment
target. When the same score also meets the native target, the adapter SHOULD
submit the exact solution for `payTo`. It MUST NOT submit easier payment shares
merely because a source may return `true` for liveness.

Native source rejection, timeout, or disconnection does not invalidate an
otherwise valid x402 payment. An invalid native proof, reward mismatch,
expired job, or replay still fails settlement before any source submission.
The adapter MUST NOT send the payment target, price, resource URL, or other
x402 metadata to the mining source. A provider MAY report confirmed native
acceptance as `extra.sourceAccepted` after settlement. This diagnostic MUST
NOT affect payment success.

## Error Codes

Use these reasons in `errorReason` when settlement fails. For infrastructure
failures use the core `unexpected_settle_error`.

| Reason | Meaning |
| --- | --- |
| `invalid_work_payload` | Malformed payment, unauthenticated job, invalid proof, or failed reward binding |
| `invalid_work_profile` | The facilitator does not support the selected profile |
| `invalid_work_stale` | The job expired or otherwise became stale |
| `invalid_work_target` | The verified score does not meet the derived target |
| `invalid_work_state` | The preliminary replay check found a consumed fingerprint |
| `invalid_work_settled` | Atomic consumption found the same binding already consumed |
| `invalid_work_conflict` | Atomic consumption found the fingerprint under another binding |

## Security Considerations

- **Untrusted offers.** Clients SHOULD cap actual computation and elapsed
  time. The advertised `amount` describes expected effort, and a single job
  can take many more trials.
- **Untrusted proofs.** Implementations MUST bound parsing, memory and
  execution time. The facilitator needs independent evidence of issuance
  even when the client returns a well-formed job.
- **Concurrent retries.** Several requests can pass a preliminary replay
  check. Only a successful [atomic claim](#atomic-consumption) authorizes
  the server to execute the handler.

## Implementation Notes

### Mining source adapters

Stratum, StratumX, pool, and solo node RPC adapters can carry the same
profile. The adapter keeps the mapping between the public job and the
source session that issued it.

The issuer MUST include all public values needed to solve the exact job.
It MAY remove transport framing and add public session values, but MUST NOT
recompute or alter source-issued mining inputs. Source credentials and
private session state MUST remain with the issuer.

### Miner-facing adapters

A client MAY solve `job.work` locally or present it to a miner over a separate
Stratum session. The client adapter derives the payment target from `amount`,
presents the template as a fresh job, and translates `mining.submit` into
the profile's `solution`. It MUST keep the miner's session separate from the
issuer's source session.

### HTTP size limits

Both the `PAYMENT-REQUIRED` response and the `PAYMENT-SIGNATURE` retry carry
the job in base64-encoded JSON. Providers MUST account for the encoded size of
all offers, resource metadata, extensions and the selected profile's solution.
They SHOULD omit offers that would exceed the smallest configured limit along
the HTTP path. When the limit is known, clients SHOULD check that the
encoded retry fits before solving.

The 512 KiB coinbase bound for AuxPoW is a parser limit. For example, a
6 KiB coinbase alone expands to 12 KiB of hex and 16 KiB of base64 before
adding the envelope, Merkle branches or solution.

## Reference Vectors

[Deterministic vectors](quai/quai-vectors.json) give the work template, solution,
candidate bytes, fingerprint, payment target and score for each profile. The
candidate is unprefixed hex. Each score meets its payment target. Changing the
nonce to `0x00000000` makes both AuxPoW examples fail their payment targets.

The SHA-256d and Scrypt fixtures use go-quai v0.50.0's
`EmptyZoneWorkObject()` with primary coinbase
`0x0000000000000000000000000000000000000001`. Its seal hash is
`0x8ba1a1d643cf27a4a96cc95820490a89b75c3d7e60277aa87a80d683448f7197`.
Use `NewAuxPowCoinbaseTx` with that seal and the default SHA-BCH or Scrypt
template, respectively. The two four-byte extra nonces occupy bytes 92
through 99 of the coinbase (zero-based). The KAWPOW vector gives the raw mix
and score for `VerifyKawpowShare` at height 1,219,736.

## References

- [Network-independent `work` scheme](scheme_work.md)
- [x402 v2 payment flows](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models)
- [x402 v2 HTTP transport](../../transports-v2/http.md)
- [Quai network configurations](https://github.com/dominant-strategies/go-quai/blob/v0.50.0/params/config.go#L57-L89)
- [Quai AuxPoW coinbase construction](https://github.com/dominant-strategies/go-quai/blob/v0.50.0/core/types/auxpow.go#L484)
- [Quai KAWPOW share verification](https://github.com/dominant-strategies/go-quai/blob/v0.50.0/consensus/kawpow/kawpow.go#L515)
