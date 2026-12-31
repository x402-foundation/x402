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

All profiles MUST use the identifiers in the
[draft Quai CAIP-2 profile](https://namespaces.chainagnostic.org/quai/caip2).
The network string is part of the proof fingerprint, so implementations
MUST reject aliases such as `eip155:9` for this binding.

| Quai network configuration | `network` |
| --- | --- |
| Colosseum | `quai:9` |
| Orchard | `quai:15000` |

## Terminology

| Term | Meaning |
| --- | --- |
| Provider | The operator selling access to the resource and receiving credit for eligible work. |
| Resource server | Offers jobs on the provider's behalf and checks the operation on retry. |
| Facilitator | Authenticates the offer, verifies the proof and claims it once. The server can self-facilitate. |
| Adapter | Connects the issuer to the mining source and manages the source session. |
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

1. The resource server selects the [profiles](#supported-work-profiles-and-discovery)
   to offer. For each, the issuer creates a job for `payTo` from a current
   source template. The server returns a separate `PaymentRequired.accepts`
   entry with the profile in `asset`, the price in `amount` and the job in
   `extra.job`.
2. The client selects a supported offer, derives the payment target from
   `amount`, and solves the job.
3. The client retries the request with a `PaymentPayload` containing the
   original offer and its solution.
4. The server checks the [request binding](#request-binding) before calling
   `/settle`. The facilitator authenticates the job, validates the proof,
   and atomically claims its fingerprint.
5. After successful settlement the server runs the handler and returns
   the result with the settlement receipt. If the handler fails, the
   proof remains consumed.

The issuer can submit a settled solution that also meets the native target
without waiting for the handler to finish.

## Supported Work Profiles and Discovery

| Profile identifier (`asset`) | Mining job |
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

The server MUST match the version, scheme and network and copy `extra.name`
and `extra.version` verbatim. Missing or empty `extra.profiles` in
`/supported` means the facilitator supports no profiles for that network.
The server MUST set each offer's `asset` to one identifier from that list,
including its revision. The facilitator MUST reject an unadvertised asset.
If a job is unavailable, the server SHOULD omit that offer and MUST preserve
other available offers.

### Client profile selection

The [optional client hint](scheme_work.md#optional-profile-selection) uses
the same identifiers as `/supported`. For example, suppose the resource
accepts all three profiles on `quai:9` and the facilitator advertises the
list above. A client requests only `quai/sha256d-v1` and `quai/scrypt-v1`.
A server honoring the hint can return these two offers without obtaining
a KAWPOW template.

| `accepts[]` entry | `asset` | `amount` | `extra.job.work` |
| --- | --- | --- | --- |
| 0 | `"quai/sha256d-v1"` | `"256"` | [SHA-256d template](#sha-256d-example) |
| 1 | `"quai/scrypt-v1"` | `"16"` | [Scrypt template](#scrypt-example) |

The client chooses one offer. The request list does not set the price or
become part of the operation binding.

## Amount and Payment Target

Each attempt to solve a job counts as one [hash](scheme_work.md#payment-envelope)
under the selected profile. `amount` MUST be a base-10 integer string
without leading zeros, from `1` through `floor(N / 20)`, where `N` is the
[number of available attempts](#search-space). Each profile maps native
results to uniformly distributed uint256 scores. For amount `a`, use
integer arithmetic.

```text
target = floor(2^256 / a) - 1
valid  = score <= target
```

Each hash meets the payment target with probability `floor(2^256 / a) / 2^256`.
The exact expected number of hashes is the reciprocal of this probability.
Rounding has negligible effect within the allowed range. The target is
derived and MUST NOT be transmitted independently. The cost per hash varies
by profile. `amount` excludes setup costs. Building a KAWPOW epoch cache or
dataset can take longer than the solving window. Clients SHOULD account
for setup and submission time before accepting an offer.

Providers SHOULD choose prices that fit the expected job lifetime. Suppose
it takes 65,536 hashes on average to meet the payment target and 67,108,864
to meet the native target. If scores are uniform, the job remains current,
and clients return valid solutions without selectively withholding them,
about one in 1,024 payment proofs qualifies for native submission. More
generally, if the native target takes `w` hashes on average and `w >= a`,
this fraction is approximately `a / w`.
Actual rewards depend on source acceptance and payout rules. Independent
proofs MUST NOT be combined into a native share.

## `PaymentRequirements`

In a separate example, a client that supports KAWPOW receives this offer.
Solving the job takes 65,536 hashes on average.
The job ID, times, and reward address are illustrative.

```json
{
  "scheme": "work",
  "network": "quai:9",
  "asset": "quai/kawpow-v1",
  "amount": "65536",
  "payTo": "0x0000000000000000000000000000000000000001",
  "maxTimeoutSeconds": 30,
  "extra": {
    "paymentFlow": "upfront",
    "name": "x402-work",
    "version": "1",
    "job": {
      "id": "source-job-42",
      "expiresAt": 1770000015,
      "refreshAfter": 1770000004,
      "work": {
        "headerHash": "c09b76e782c9c43795599f0e3f204ea87efab090800055547621301b0f5fa899",
        "height": 1219736,
        "noncePrefix": "0001"
      }
    }
  }
}
```

`payTo` MUST encode a nonzero 20-byte reward address as `0x` followed by 40
EIP-55 checksummed hex digits. The first byte identifies the region and zone.
The high bit of the second byte selects the ledger (clear for Quai, set for
Qi). The issuer and facilitator MUST check that the destination is in an
active zone on the advertised network and that the source supports payouts
to that zone and ledger. For solo mining the zone MUST match the issuing
node's zone.

The server MUST advertise `extra.paymentFlow: "upfront"`. Clients and
facilitators MUST reject offers that omit it or specify another flow.

Only the following fields are permitted in `extra` and its `job` object.
All are required except `refreshAfter`.

| Field | Rule |
| --- | --- |
| `paymentFlow` | Literal `"upfront"`. |
| `name` | Literal `"x402-work"`. |
| `version` | Literal `"1"`. |
| `job.id` | Source job identifier, or an issuer-assigned ID if the source supplies none. A string of 1 to 128 characters. |
| `job.expiresAt` | Expiry in positive integer Unix seconds, no later than `maxTimeoutSeconds` after issuance. |
| `job.refreshAfter` | Optional Unix timestamp in integer seconds after issuance and strictly before expiry. |
| `job.work` | Public mining template for the selected profile. |

The client MUST stop solving at `refreshAfter` if present, otherwise at
`expiresAt`. The interval from `refreshAfter` to `expiresAt` allows submission
and settlement of a completed solution (11 seconds in this example).
The claim MUST occur before expiry. If no solution is ready when solving
stops, the client MAY request a new offer without payment.

### Request binding

When issuing an offer, the server MUST associate the complete job and
payment terms with the operation being purchased. This includes the
resource, method or tool, and any inputs or account context that determine
the operation. The server MUST retain this association locally or in the
[issuer records](#issuer-records-and-trust).

For request binding, payment terms comprise `scheme`, `network`, `asset`,
`amount`, `payTo`, `maxTimeoutSeconds`, `extra.paymentFlow`, `extra.name`,
`extra.version`, `job.expiresAt` and `job.refreshAfter`
(including its absence). Extending expiry changes the terms and requires
a distinct template or disjoint range.

On a paid retry, the server MUST match the entire offer, including
`job.id` and `job.work`, to its issuance record and check the
[request binding](scheme_work.md#request-binding) against the actual request.
It MUST reject a mismatch before calling `/settle`, even if both resources
have the same `payTo`, profile and price.

For every allowed timestamp within a network and profile, the issuer MUST
prevent a candidate from satisfying offers for different operations or
payment terms. Otherwise a client could attach an unspent solution to a
second offer on the same template. The fingerprint prevents a second claim,
but cannot tell which offer the client solved. Changing only `job.id`
leaves the candidate unchanged.

### Sharing a mining template

Issuers SHOULD give each client a disjoint search range, even for the
same operation and terms. Two clients counting from zero on a shared
range can find the same first solution. Only one can claim it.

An issuer MAY reuse a session and template by assigning disjoint ranges
of `solution.extraNonce2` for AuxPoW or `solution.nonce` for KAWPOW.
It MUST preserve any source-assigned prefix and MAY append bytes to
narrow the range. For example, a source
prefix of `0001` permits independent allocations `000100` and `000101`.
A prefix and any extension of it overlap.

Issuers sharing a template MUST coordinate allocations across sessions
and restarts. They MUST NOT reassign a range on the same template to a
different operation or terms, even after expiry. If no disjoint range or
distinct template is available, the server MUST omit the conflicting offer.

The server MAY share an identical offer only for the same operation and
terms. It MUST reuse one issuer record and the original expiry. The issuer
SHOULD allocate substantially more than the [minimum search space](#search-space)
when sharing and increase it with the expected number of solvers. The
minimum limits the chance of an empty range. It offers little protection
against clients finding the same solution.

Within a range reserved for one operation and set of terms, the issuer
MAY choose a random fixed-length prefix per client without tracking the
next prefix, provided it treats collisions as shared offers under the
rules above.

Clients may be unaware of sharing. They SHOULD independently choose a
uniformly random starting point across all unassigned nonce bytes,
including both the free `extraNonce2` bytes and the nonce for AuxPoW.
They SHOULD avoid revisiting candidates and MUST preserve assigned prefixes.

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
    "asset": "quai/kawpow-v1",
    "amount": "65536",
    "payTo": "0x0000000000000000000000000000000000000001",
    "maxTimeoutSeconds": 30,
    "extra": {
      "paymentFlow": "upfront",
      "name": "x402-work",
      "version": "1",
      "job": {
        "id": "source-job-42",
        "expiresAt": 1770000015,
        "refreshAfter": 1770000004,
        "work": {
          "headerHash": "c09b76e782c9c43795599f0e3f204ea87efab090800055547621301b0f5fa899",
          "height": 1219736,
          "noncePrefix": "0001"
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

If the source or issuer assigns a range, `job.work` MUST include the
complete assigned prefix as whole bytes in the order shown in the solution.
Otherwise the field MUST be absent and the full range is available.

| Profile | Optional field | Length | Applies to |
| --- | --- | --- | --- |
| SHA-256d and Scrypt | `extraNonce2Prefix` | 1–4 bytes | `solution.extraNonce2` |
| KAWPOW | `noncePrefix` | 1–7 bytes | `solution.nonce` |

The client MUST return the full value including the assigned bytes. Before
proof evaluation the facilitator MUST reject a value whose leading bytes
after removing `0x` differ from the assignment. Prefixes never add bytes to
the candidate or change the fingerprint calculation.

### Search space

Let `p` be the assigned prefix length in bytes, including both source and
issuer bytes, or zero if absent. With time and version fixed, compute the
number of distinct attempts available to the client as follows.

| Profile | Available attempts `N` |
| --- | --- |
| SHA-256d and Scrypt | `2^(8 × (4 − p)) × 2^32` from the remaining extra nonce bytes and the 32-bit nonce |
| KAWPOW | `2^(8 × (8 − p))` from the remaining nonce bytes |

The issuer MUST leave at least `20 × amount` attempts after allocation.
Clients and facilitators MUST reject smaller ranges. Use integer arithmetic
that can represent `2^64` and avoid overflow when checking the bound.
For independent uniform scores, the chance that an entire range
contains no solution is below 2.1 in a billion. This
does not guarantee a client can search the range before expiry.

For example, at `amount` equal to `"65536"`, a seven-byte KAWPOW prefix
leaves only 256 attempts. The longest acceptable prefix is five bytes,
leaving 16,777,216 attempts.

### SHA-256d and Scrypt

`quai/sha256d-v1` and `quai/scrypt-v1` share the following `job.work` format.
All fields are required except `extraNonce2Prefix` and `maxTime`.

For Stratum, the adapter copies the `mining.notify` values unchanged and
adds `extraNonce1` and `extraNonce2Size` from the same subscription.
[Solo RPC adapters](#solo-rpc-encoding) convert display-order hashes first.

| Field                     | Rule                                           |
| ------------------------- | ---------------------------------------------- |
| `extraNonce1`             | Exactly 4 bytes                                |
| `extraNonce2Size`         | Integer `4`                                    |
| `extraNonce2Prefix`       | Optional [range assignment](#work-profiles)    |
| `previousBlockHash`       | Exactly 32 bytes in Stratum word-swapped order |
| `coinbase1`, `coinbase2`  | Even-length hex, at most 512 KiB combined      |
| `merkleBranches`          | At most 64 entries of 32 bytes each            |
| `version`, `bits`, `time` | Exactly 4 bytes                                |
| `maxTime` | Optional inclusive upper bound, encoded like `time`. The issuer MUST set it only if it exceeds `time` and the mining source permits every timestamp in the interval. |

No other fields are allowed.

For HTTP deployments, see [HTTP size limits](#http-size-limits).

The `solution` MUST contain exactly `extraNonce2`, `time`, and `nonce`, each
4 bytes. Version rolling is forbidden. Clients and facilitators MUST
enforce `time ≤ solution.time ≤ maxTime` as unsigned 32-bit Unix seconds,
with `maxTime` defaulting to `time` when absent.

When `min(current Unix time, maxTime)` exceeds the timestamp being searched,
clients SHOULD advance `solution.time` to that value to search a fresh nonce
space within the original solving window.

#### Candidate construction

`decodeHex` removes any required `0x` and decodes each pair of hex digits
to a byte in order. `uint32le` parses eight hex digits after any required
`0x` as an unsigned base-16 integer and writes it in little-endian order.
For example, `uint32le("20000000")` produces the bytes `00 00 00 20`.
`wordSwap32` reverses the bytes within each four-byte word.
`SHA256d` applies SHA-256 twice, using the raw first digest as input.

```text
coinbase =
  decodeHex(coinbase1) ||
  decodeHex(extraNonce1) ||
  decodeHex(solution.extraNonce2) ||
  decodeHex(coinbase2)

merkle = SHA256d(coinbase)
for branch in merkleBranches:
  merkle = SHA256d(merkle || decodeHex(branch))

header =
  uint32le(version) ||
  wordSwap32(decodeHex(previousBlockHash)) ||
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

#### Worked examples

Both examples use `quai:9`. To reproduce the seal hash, set the primary
coinbase of go-quai v0.57.1's `EmptyZoneWorkObject()` to the reward address
from the [offer](#paymentrequirements). The resulting seal hash is
`8ba1a1d643cf27a4a96cc95820490a89b75c3d7e60277aa87a80d683448f7197`.
The examples use the [default SHA-BCH and Scrypt templates](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/types/auxpow.go#L92-L139).

Each example gives the public `job.work`, the submitted `solution` and
expected outputs. The header is the 80-byte candidate in transmission order.
The scores and [fingerprints](#proof-fingerprint) use the full header.
These examples cover proof verification. Settlement also requires the
[issuer records](#issuer-records-and-trust).

##### SHA-256d example

Set `asset` to `"quai/sha256d-v1"` and `amount` to `"256"`.

```json
{
  "bits": "18012970",
  "coinbase1": "02000000010000000000000000000000000000000000000000000000000000000000000000ffffffff610365440e2cfabe6d6d8ba1a1d643cf27a4a96cc95820490a89b75c3d7e60277aa87a80d683448f719701000000000000002a",
  "coinbase2": "00000000000000000000000000000000000000000000000000000000000000000000043d7f7269ffffffff0161f5a212000000001976a914019ebfbe19264d1610b30c7a7ba12447a72f4e8d88ac00000000",
  "extraNonce1": "01020304",
  "extraNonce2Size": 4,
  "merkleBranches": [
    "e303cbf53c30d15ebc4aaa269b282eaada468136fc317a9f9fc9a36464f76f01",
    "760c3f4d9ec2c85bf0b00bcb584e6d6f7587cc08c73bd8de035eb3ec97866a51",
    "a0d434e23216579f0af9c1bcfb14b322f5050ac0def533a22d887b222958ad98",
    "21faa087d0fab1d354d6c98fc4f27ad373d6fedfced7eb7b7705777dbec2c280",
    "a93a23097bdad90164c1df3060a2ee23a1a18b42ee24f4e97b4a9232411d3321",
    "35b352bb90e346c6a3375e38fd0e36c5a235bc05db109d43492fe0df3cfd83a0",
    "5038ba88b5a4a86a99e05de69e0e2b1fba631efb783b35c30b6b2f2814080f16"
  ],
  "previousBlockHash": "36af301507bc620c726c2b3d4d60ca722d6185db000194170000000000000000",
  "time": "69727f3d",
  "maxTime": "69727f3e",
  "version": "20000000",
  "extraNonce2Prefix": "0000"
}
```

```json
{
  "nonce": "0x00000276",
  "time": "0x69727f3d",
  "extraNonce2": "0x00000001"
}
```

```text
header      = 000000201530af360c62bc073d2b6c7272ca604ddb85612d17940100000000000000000059dbe3566ecac4e0fb6b2cc7d3434c38b1fd759221c309607c13ec5c1ecc2a583d7f72697029011876020000
score       = 0x00f88bb2f7afa10a8134707ae7ee2ef48cbb7cb347b1818150d1006d72b715a0
fingerprint = 0xfc605d744b3d8a107f7fb92bf353275e2c8ffeba6d9228efeb6978346f94abbc
```

##### Scrypt example

Set `asset` to `"quai/scrypt-v1"` and `amount` to `"16"`. The source template's
Dogecoin hash is `26b838351add06b6698db20c97a785a844440febf36893fbf461896ef1722ece`.
The auxiliary root in `coinbase1` is
`a7e0824746745134694ef8dc0b1043d95131884963910b41318d84b3dce12db2`.

```json
{
  "bits": "192c02d5",
  "coinbase1": "02000000010000000000000000000000000000000000000000000000000000000000000000ffffffff6103306e2e2cfabe6d6da7e0824746745134694ef8dc0b1043d95131884963910b41318d84b3dce12db202000000000000002a",
  "coinbase2": "00000000000000000000000000000000000000000000000000000000000000000000043e7f7269ffffffff021b8a6c2500000000160014fa0ba4007c1559ca38fa168610197ae20061fe460000000000000000266a24aa21a9ed6fac31116caccfc9be34adc24257c32be068ed4702877e6f0cfdb8aa69b8387500000000",
  "extraNonce1": "01020304",
  "extraNonce2Size": 4,
  "merkleBranches": [
    "86400762beddc9c416f137aa5155eaf49f2e82ae4652337b1a2ec3e3878fac69",
    "03ba00b112a2881d0d276b59be225bbffb34b67205616a04329884cee193c1c7",
    "f72388989d72d4ec9610c68f2e327ddefa8324120809e75c042aa8a9a0f62092",
    "c310cdb04febb06813ca0bea59469973ed08a28ea0bccb9cc10e6c65290bc119",
    "1884d48f08eadc917f5c58be4dd7f9ac4604cc744751cccaf96516031726cee5",
    "4707d8047c2cfe839170556ee8969a5dd154e6c6664f741db1fb5db4420c6e5a",
    "a4b79f73420457750cc9dcb9ef04d02db435a7be4f2cb1c1e0cc35245cae06f3",
    "55bb30f30264f1a0df3ae9b59e5f1fd208eea789d323195ddbb3ebfc2ec3d1a9",
    "07c17bae1e07ee584250e9656ac64c8c2195666b10fa5b5bfcb80ea06a64d197",
    "d64c77fbb090928ea45935db792971e0bd3e50645d30fb9eb38e271e83561bc7"
  ],
  "previousBlockHash": "7c92cb4d4c387247e2ce57531c8161b47e4c99b16f9af673a583a58c23078228",
  "time": "69727f3e",
  "version": "20000000",
  "extraNonce2Prefix": "0000"
}
```

```json
{
  "nonce": "0x00000004",
  "time": "0x69727f3e",
  "extraNonce2": "0x00000001"
}
```

```text
header      = 000000204dcb927c4772384c5357cee2b461811cb1994c7e73f69a6f8ca583a528820723075461fffb5e2ca1868446314d514b029b1a34829dd7dddf429eea376c5bdaab3e7f7269d5022c1904000000
score       = 0x053a284fb3e19b56aa65f3b6cd1b35dee71eecd6e810b2e73589a3dd088a5d19
fingerprint = 0x7273343167dda0425e876554ee89065bc77f80bab94073e5dac7d6a4e51eaa41
```

### KAWPOW

The [example offer](#paymentrequirements) contains the two required
`job.work` fields, `headerHash` and `height`, plus the optional
[`noncePrefix`](#work-profiles). No other fields are allowed.
A Stratum adapter MUST copy `header_hash` and `height` from the same
`mining.notify` and use its `job_id` as `job.id`. The adapter keeps native
difficulty and submission targets private. The client derives the payment
target from `amount`.

The adapter MUST determine from the source protocol or configuration
whether the subscription reserves high-order nonce bytes. It MUST include
any reserved bytes in `noncePrefix` and MUST NOT treat a session identifier
as a reservation. For example, [go-quai v0.57.1](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/stratum/server.go#L1284-L1300)
returns a random byte solely to identify the session. In that case only
an issuer allocation can require `noncePrefix`. If the adapter cannot
determine the permitted range, the server MUST omit the offer.

`headerHash` is the exact 32-byte input passed to the Quai KAWPOW kernel. For a
Quai Ravencoin-style header, it is the byte-reversed SHA256d digest of the
80-byte KAWPOW input that excludes nonce and mix hash. A solver MUST use these
bytes directly and MUST NOT reverse them again. The adapter MUST preserve
the source-issued value.

`height` is the auxiliary header's donor height. For `quai/kawpow-v1` it
MUST be an integer from 0 through 14,000,000 inclusive, matching the
[go-quai v0.57.1 limit](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/consensus/kawpow/algorithm.go#L38-L43).
Issuers, clients and facilitators MUST reject heights outside this range
before deriving the seed or allocating epoch data. To derive the epoch seed,
start with 32 zero bytes and apply Keccak-256 once per completed epoch
(`floor(height / 7500)` times). The adapter MUST check any source-supplied
seed against this value. For the example at height 1,219,736 the seed is
`a92afa474bb50595e467a1722ed7a74fc00b3307de5022d5b76cf979490f2222`.

The [KAWPOW solution](#paymentpayload) MUST contain exactly two fields.
`nonce` is exactly 8 bytes and `mixHash` is exactly 32 bytes. Interpret `nonce`
as an unsigned 64-bit hexadecimal integer. Run Quai KAWPOW with the bytes of
`job.work.headerHash`, that nonce, and `job.work.height`. Let `digest` and
`result` be the raw KAWPOW outputs. The bytes of `solution.mixHash` MUST equal
`digest`. When using go-quai `VerifyKawpowShare`, reverse its returned
calculated mix hash before this comparison. Interpret `result` as an unsigned
big-endian integer to obtain the profile score.

The facilitator MUST check `headerHash` and `height` against the issuer
record before evaluating the proof. For the example the score is
`0x0000001bef594d44313b59781b0c1fb1bca3d48b3ec6da170df00d7a406520a4`.
The [receipt](#settlementresponse) gives the fingerprint.

## Facilitator Validation

The facilitator performs these checks during `/settle`. The `upfront` flow
omits a separate `/verify` call. The facilitator SHOULD perform structural
and replay checks before expensive proof evaluation.

### Issuer records and trust

The issuer and facilitator MUST operate in one trust domain or share
authenticated access to issuance records. Before offering a job, the issuer
MUST record the complete offer, source identity, template, session or RPC
request reference, reward evidence and any range assignment. The server
retains the operation binding. These records MUST be available through
expiry, including across failover. Source credentials remain with the adapter.

The public template alone cannot establish the beneficiary or reproduce
the session needed for submission. A replacement facilitator therefore
needs access to the issuer records and the [replay store](#atomic-consumption).
An unrelated facilitator cannot settle a job using the two `/settle`
arguments alone. Clients need no connection to either store.

### Job authenticity

The facilitator MUST match both `paymentRequirements` and `accepted`
exactly against the complete offer from a trusted issuer. A source can
reuse `job.id` across sessions, so the ID alone cannot identify the record.
The facilitator MUST reject missing, ambiguous or mismatched records.
An unavailable store is an infrastructure failure and MUST prevent settlement.

An issuer MAY authenticate private records with a hash-based message
authentication code (HMAC). The client carries no attestation. A record
still requires the [freshness check](#job-freshness) at claim time.

### Reward binding

The issuer and facilitator MUST agree on an evidence model for each
source before issuance. The issuer MUST retain the evidence described
below and the facilitator MUST check it against the offered job, network,
profile and `payTo`. The client cannot select the evidence model.

#### Solo mining with a trusted node

An external issuer MAY use the provider's own node if the provider and
facilitator trust it to set the primary coinbase to the requested address.
The adapter MUST use a local or authenticated connection to the configured
node. The facilitator MUST verify the node identity, network, zone and
one of the following records.

- **Stratum.** Record the subscription parameters, successful
  `mining.authorize` with `payTo` as the address portion of the worker
  name, and the subsequent `mining.notify` on that session. The facilitator
  MUST match the offered work to that notification and subscription.
  Reauthorization or reconnection requires a new association for later jobs.
- **RPC.** Record the `getBlockTemplate` request with explicit
  `coinbase` equal to `payTo`, the selected mining rule and the matching
  response. The facilitator MUST check the [RPC conversion](#solo-rpc-encoding)
  against the offer.

This model relies on the node to construct the commitment. A worker name,
a successful authorization from an arbitrary proxy or the six-byte
`quairoot` in a template cannot establish it independently. The standard
`getPendingHeader` RPC returns a ProgPoW header and cannot supply the
missing evidence for these profiles.

#### Solo mining with a full header

An issuer with access to the underlying Quai work header MAY instead
retain it and the auxiliary template for independent verification.
The facilitator MUST check that the primary coinbase equals `payTo`,
recompute the Quai seal hash and verify the commitment through the
auxiliary coinbase and its Merkle branch to the candidate header.

- **SHA-256d** commits the Quai seal hash directly in the coinbase.
- **Scrypt** commits an auxiliary Merkle root. With `reverse` reversing byte
  order, the root is `reverse(SHA256d(reverse(dogeHash) || reverse(sealHash)))`.
  The facilitator MUST check the nonzero 32-byte Dogecoin hash from the
  template, Merkle size 2 and Merkle nonce 0.
- **KAWPOW** commits the seal hash in the auxiliary coinbase. The facilitator
  MUST verify that the resulting Merkle root and retained header fields
  produce the advertised `headerHash`.

#### Pool mining

The provider trusts the pool to account for shares and pay the beneficiary.
The pool may mine to its own coinbase. The issuer MUST retain authenticated
evidence linking the job to a worker session, the session to a pool account
and that account to `payTo` at issuance. For example, the facilitator can
match the worker and account ID in the pool's authenticated session record
to the same account ID and payout address in a pool API response.
The operator specifies which authenticated sources it accepts. A worker
name alone is insufficient. If any link is missing, the issuer MUST omit
the offer and the facilitator MUST reject any submitted proof for it.

### Job freshness

This binding defines no early invalidation event. At the atomic claim the
facilitator MUST reject a job when the current Unix time is greater than
or equal to `expiresAt`. Issuance, reward binding and proof checks still apply.
A newer template, a Stratum `clean` flag or a disconnected session can end
native submission eligibility but MUST NOT revoke the payment offer.
The provider bears this risk and SHOULD choose the offer lifetime accordingly.

### Proof validation

The facilitator MUST reconstruct the candidate and verify the solution using
the [work profile](#work-profiles) identified by the issued `asset`.
It MUST reject invalid proofs and scores above the
[payment target](#amount-and-payment-target).

### Proof fingerprint

Compute the replay key using the issued `asset` and `network` strings and
the candidate bytes.

```text
fingerprint = SHA256(
  UTF8(asset) || 0x00 ||
  UTF8(network) || 0x00 ||
  candidate
)
```

For SHA-256d and Scrypt, `candidate` is the 80-byte header. For KAWPOW it is
`headerHash || uint64be(nonce) || mixHash`. `asset` and `network` MUST contain no
NUL byte. The fingerprint identifies the computed work across source sessions
and transport job identifiers. Job identity and reward binding are verified
separately.

## Settlement and Replay Protection

### Atomic consumption

The [proof fingerprint](#proof-fingerprint) is the sole consumption key.
After validation, the facilitator MUST atomically insert the fingerprint
into the replay store only if it is absent. Only a successful insert can
authorize settlement. If a preliminary check or the atomic insert finds
the fingerprint already present, the facilitator MUST return
`success: false` with `errorReason: "duplicate_settlement"`.

Changing the job ID or payment terms MUST NOT allow a second claim.
Distinct valid solutions to one job have separate fingerprints and can
settle independently.

Payment shares may never reach a pool or node, so there is no onchain record
from which to reconstruct spent proofs. All processes that can settle the
same work MUST share a durable replay store, including across facilitator
changes. They MUST retain the fingerprint for as long as the candidate could
be accepted under any job.

### Duplicate proofs on shared offers

`duplicate_settlement` means someone claimed the proof. The error does
not identify who claimed it. Before resuming work, the client MUST rule
out a successful or still-pending payment of its own for the same operation.
For example, a duplicate response to a retry after a timeout could mean
the original request succeeded. In that case the client MUST follow the
[lost response rules](scheme_work.md#lost-responses).

Once the client has ruled out its own payment, it MAY continue searching
the same job for a different solution within its assigned range and
original computation budget. It MUST stop at `refreshAfter` if present,
otherwise at `expiresAt`. The duplicate proof cannot authorize execution.

When using [`payment-identifier`](../../extensions/payment_identifier.md#idempotency-behavior),
the client MUST use a new `id` for a new solution. It MUST reuse the
original `id` when retrying the unchanged payload to recover a lost response.

### `SettlementResponse`

The server MUST wait for confirmed settlement success before executing the
handler. If the settlement response is lost, the proof may already be
consumed. The [lost response rules](scheme_work.md#lost-responses) apply.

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
waiting for the resource handler. It MUST submit through the original
source session or the node that issued the RPC template. A Stratum
adapter uses the following parameters.

| Profile            | Stratum `mining.submit` parameters             |
| ------------------ | ---------------------------------------------- |
| SHA-256d or Scrypt | `[worker, job.id, extraNonce2, time, nonce]`   |
| KAWPOW             | `[worker, job.id, nonce, job.work.headerHash, mixHash]` |

For the Stratum calls above, remove `0x` and send the full nonce values,
including assigned bytes exactly once. If the source protocol takes only
a suffix, the adapter MUST strip only the bytes restored by the source.
It MUST preserve any additional bytes assigned by the issuer.

An adapter MUST establish the current native workshare target independently
of the payment target. If the job remains eligible for native submission
and the score also meets the native target, the adapter SHOULD submit the
exact solution for `payTo`. It MUST NOT submit easier payment shares
merely because a source may return `true` for liveness.

Native source rejection, timeout, or disconnection does not invalidate an
otherwise valid x402 payment. An invalid native proof, reward mismatch,
expired job, or replay still fails settlement before any source submission.
The adapter MUST NOT send the payment target, price, resource URL, or other
x402 metadata to the mining source.

## Error Codes

Use these reasons in `errorReason` when settlement fails. For infrastructure
failures use the core `unexpected_settle_error`.

| Reason | Meaning |
| --- | --- |
| `invalid_work_payload` | Malformed payment, unauthenticated job, insufficient search space, prefix mismatch, invalid height or proof, or failed reward binding |
| `invalid_work_profile` | The facilitator does not support the selected profile |
| `invalid_work_stale` | The issuer's offer expired before the claim |
| `invalid_work_target` | The verified score does not meet the derived target |
| `duplicate_settlement` | The fingerprint was already consumed, including by a concurrent claim |

## Security Considerations

- **Unpaid requests.** Issuers SHOULD rate-limit offers and bound active
  sessions, outstanding jobs and range allocations. Exhausted capacity
  MUST NOT cause overlapping assignments for different operations or terms.
- **Untrusted offers.** Clients SHOULD bound memory and time for epoch
  setup and cap actual computation and elapsed time while solving.
  Solving a job can take more hashes than the advertised `amount`.
- **Untrusted proofs.** Implementations MUST bound parsing, memory and
  execution time. The facilitator MUST authenticate the job before
  allocating a KAWPOW epoch cache.
- **Concurrent retries.** Several requests can pass a preliminary replay
  check. Only a successful [atomic claim](#atomic-consumption) authorizes
  the server to execute the handler.

## Implementation Notes

### Mining source adapters

The adapter MUST preserve the underlying mining inputs when converting
source messages to the profile's wire encoding. The issuer MUST provide
all public values needed to solve the job. Credentials and private session
state MUST remain with the adapter.

### Solo RPC encoding

For go-quai `getBlockTemplate`, the adapter MUST request exactly one rule
in `rules` matching the profile (`sha256d`, `scrypt` or `kawpow`) and MUST
set `coinbase` to `payTo`. The response uses display order.
Let `reverse` reverse all bytes of one decoded hash and
`wordSwap32` reverse bytes within each four-byte word.

**SHA-256d and Scrypt.** Supply a four-byte `extranonce1` as unprefixed
hex and request `extranonce2len: 4`. Check both returned lengths are four.
The adapter MUST use the following mapping, encoding byte arrays as
lowercase hex.

| `job.work` field | Source or conversion |
| --- | --- |
| `previousBlockHash` | `wordSwap32(reverse(decodeHex(previousblockhash)))` |
| `merkleBranches` | `reverse(decodeHex(branch))` for each `merklebranch` entry, preserving list order |
| `coinbase1`, `coinbase2` | `coinb1`, `coinb2` unchanged. The response already includes padding. |
| `extraNonce1`, `extraNonce2Size` | Request's `extranonce1` and response's `extranonce2Length` |
| `version`, `time`, `bits` | Low 32 bits of `version`, `curtime` and `bits`, respectively, each as eight hex digits. The RPC already encodes `bits` in hex. |

**KAWPOW.** Use the returned `height` and compute `headerHash` from the
same response. Here `LE32` writes the low 32 bits of an integer in
little-endian order and `parseHex` parses the compact bits as base 16.

```text
input = LE32(version) || reverse(decodeHex(previousblockhash)) ||
        reverse(decodeHex(merkleroot)) || LE32(curtime) ||
        LE32(parseHex(bits)) || LE32(height)
headerHash = reverse(SHA256d(input))
```

Encode the result as lowercase hex. These conversions apply only to
RPC responses. A Stratum `header_hash` is already in solver order.

For KAWPOW the adapter MUST retain the 80-byte `input` and the exact
coinbase used to compute `merkleroot` for [submission](#solo-rpc-submission).
Decode and concatenate `coinb1`, the request's `extranonce1` and
`extranonce2`, and `coinb2` in that order. Right-pad each extra nonce with
zeros to its returned byte length, using all zeros for an omitted value.
Keep any padding already in `coinb2`. Before issuance the adapter
MUST check that the coinbase and converted Merkle branches reproduce
`reverse(decodeHex(merkleroot))`. Changing either extra nonce changes the job.

### Solo RPC submission

For [eligible native work](#native-work-submission), call the issuing
go-quai node with one `0x`-prefixed hex argument encoding
`header || 0x01 || coinbase`. The single byte `0x01` is the CompactSize
transaction count. Include the full serialized coinbase transaction.

| Profile | RPC method | Header and coinbase |
| --- | --- | --- |
| SHA-256d | `quai_submitShaBlock` | 80-byte header and coinbase from [candidate construction](#candidate-construction) |
| Scrypt | `quai_submitScryptBlock` | Same construction using the Scrypt job and solution |
| KAWPOW | `quai_submitKawpowBlock` | 120-byte header below and the retained coinbase |

For KAWPOW, append the eight-byte nonce in little-endian order and the
byte-reversed raw mix to the retained header input. The resulting header
differs from the [fingerprint candidate](#proof-fingerprint).

```text
header = input || reverse(decodeHex(solution.nonce)) ||
         reverse(decodeHex(solution.mixHash))
```

### Miner-facing adapters

A client MAY solve `job.work` locally or present it to a miner over a separate
Stratum session. The client adapter derives the payment target from `amount`,
presents the template as a fresh job, and translates `mining.submit` into
the profile's `solution`. It MUST keep the miner's session separate from the
issuer's source session. It MUST decline version rolling during negotiation
and reject submissions that change the version or assigned prefix or use
a timestamp outside the [permitted range](#sha-256d-and-scrypt).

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

## References

- [Network-independent `work` scheme](scheme_work.md)
- [x402 v2 payment flows](../../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models)
- [x402 v2 HTTP transport](../../transports-v2/http.md)
- [Quai network configurations](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/params/config.go#L57-L89)
- [Quai address ledger selection](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/common/address.go#L107-L115)
- [Solo RPC request and template encoding](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/internal/quaiapi/quai_api.go#L1186-L1420)
- [Solo RPC submission methods](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/internal/quaiapi/quai_api.go#L1422-L1479)
- [Native submission decoding](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/core.go#L590-L811)
- [KAWPOW header serialization](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/types/ravencoin.go#L88-L121)
- [Pending header RPC](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/internal/quaiapi/quai_api.go#L1536-L1545)
- [Stratum payout address authorization](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/stratum/server.go#L1391-L1527)
- [KAWPOW job construction](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/stratum/server.go#L1880-L1920)
- [SHA-256d and Scrypt job construction](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/stratum/server.go#L2068-L2117)
- [Quai seal hash and primary coinbase](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/types/wo.go#L1499-L1521)
- [Quai auxiliary commitment checks](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/headerchain_validation.go#L52-L100)
- [Scrypt auxiliary Merkle root](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/types/auxpow_coinbase_utils.go#L574-L631)
- [Quai KAWPOW header input](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/consensus/kawpow/kawpow.go#L569-L600)
- [Quai AuxPoW coinbase construction](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/core/types/auxpow.go#L487)
- [Quai KAWPOW share verification](https://github.com/dominant-strategies/go-quai/blob/v0.57.1/consensus/kawpow/kawpow.go#L518)
