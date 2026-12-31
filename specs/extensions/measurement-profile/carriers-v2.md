# Carrier comparison erratum and method draft-2

**Status:** proposed, 15 December 2026. This is an additive correction to
[carrier method draft-1](carriers.md), not an adopted x402 standard. It changes
the offline observation method only. It sends no request, constructs no payment
and changes no SDK or settlement behaviour.

## 1. Correctness issue and scope

Section 7 of draft-1 ASCII-lowercases every `payTo` and `asset` before comparing
offer sets. That rule can equate different values in a case-sensitive encoding.
Draft-1 already states the limitation. The executable counterexample now shows
its consequence: two distinct 32-byte Solana-style base58 recipient values are
reported as `terms_agree: offer`, and the challenge check returns `pass`.

The constructed pair in [counterexample.json](carriers-v2/counterexample.json) is:

| Value | Base58 text | Decoded hex |
|---|---|---|
| A | `7AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` | `5b7eb425f863f4f57ee2d212e296903291ef24802802e6060488b2f286bca1af` |
| B | `7aAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` | `61a4a4a3a7c075b034cb9544d1ac39767a3daf370e680b6fac9012f286bca1af` |

Both decode to 32 bytes. Their exact text and decoded bytes differ; their ASCII
lowercase strings are equal. Solana's [account documentation](https://solana.com/developers/docs/core/accounts)
defines an address as 32 bytes. These are constructed syntax examples, not
observed seller addresses. Account existence, curve membership, control of keys,
spendability and transfer outcomes are not established by this test.

The defect is a false agreement in an offline measurement. It is not evidence
that a transfer occurred, that an implementation used this method to authorize
a payment, or that the published census has a particular number of affected
responses. No historical population count is recomputed here.

## 2. Separate versions, preserved evidence

This correction introduces:

- method ID `x402-http-carriers/draft-2`;
- map version `network-map/v2`;
- separate Node and Python reducers under `carriers-v2/`;
- a replay entry point that requires the new method ID and exact pinned bytes.

The signed record profile remains `x402-measurement-profile/draft-2`: no signed
member is added. As in carrier draft-1, observation fields and aggregates are
derived outputs, not new signed record members. A future change to that record
member list requires its own profile version.

All 56 existing profile files at
`14e4309cc142280d749af8a61638d5b6cb160bd1` retain their bytes. The
[base manifest](carriers-v2/base-files.json) and regression enforce this,
including the old map, methods, captures, records, key set, reducers and tests.
The old signed carrier fixture still reproduces under draft-1. The new replay
rejects that fixture with `definition_missing`; it never relabels it draft-2.

An operator using new measurements must declare and pin the new method and map,
retain the original captures, and produce a distinct result. Preserve any old
result beside it with its original method identity. Do not overwrite historical
signatures, pointers or expected values. This patch issues no new signed
measurement record and makes no claim of independent outside acceptance.

## 3. Encoding policy

The first two comparison rungs remain exact decoded bytes, then JSON value
equality. At the offer rung, each nonempty offer key is still `(payTo, amount,
asset, network)`. Amount text is unchanged; no numeric coercion is introduced.

The map resolves an exact alias to its canonical network identifier. Each map
entry MUST explicitly declare `payTo` and `asset` policies. Canonical identifiers
use the same policy as their aliases. An alias must not redirect an already
declared canonical identifier to a different network.

| Network policy | Required address syntax | Offer-key comparison |
|---|---|---|
| `evm-hex20` | `0x` followed by exactly 40 hexadecimal characters | ASCII-lowercase both address fields after syntax validation |
| `solana-base58-32` | Base58 alphabet, decoded length exactly 32 bytes | Exact case-sensitive text for both address fields |
| `exact` / undeclared network | Nonempty strings only; encoding is unknown | Exact text, including case; no address-validity inference |

The v2 parser requires `evm-hex20` for declared `eip155:<decimal>` targets and
`solana-base58-32` for declared `solana:<base58>` targets. Other declared targets
use `exact`. Unsupported policy values make the map `network_map_unsupported`.
The map contains the same ten alias targets as the old pinned map; those targets
are retained historical mappings, not fresh network observations. An unlisted
network, even an unlisted `eip155:` string, gets no implicit policy.

Invalid known address syntax or a missing offer-key member makes the offer
relation `unmeasured` with `offer_key_unreadable`. A map that is absent, altered
or unsupported retains the existing distinct reason codes. No map URI is
followed. A valid map is checked against the SHA-256 in the method file before
it supplies any policy.

For the constructed case-only Solana pair, the new relation is `differ` /
`disjoint`, and `challenge_correctness` is `not_measured: carriers_disjoint`.
The method has observed incompatible carriers; it has not established which
carrier states the payment terms. Identical Solana values still agree, and
equivalent valid EVM hex case variants still agree.

### Address syntax is a separate observation

The new derived `address_syntax` field has these values:

| Value | Meaning |
|---|---|
| `checked` | Both carriers reached the offer rung and every address field satisfied a declared known encoding policy |
| `unmeasured` | The rung was not reached, a policy/offer could not be read, or at least one network encoding was unknown |
| `null` | A known-method response is outside the 402 population |

`unmeasured.address_syntax` supplies the reason. In particular, unknown-network
text can compare equal while `address_syntax` remains `unmeasured` with
`unknown_network_encoding`. Byte or JSON equality leaves address syntax
unmeasured with `offer_comparison_not_reached`. The derived source aggregates
count these states separately.

Even `checked` means syntax only. EIP-55 checksum correctness, chain state,
token-contract status, account existence, control of keys and payment success
remain outside this method. Exact byte/JSON agreement is also not a claim that
an address is valid or that a payment is safe.

## 4. Reproduction and regression

Run, offline:

```bash
node --test specs/extensions/measurement-profile/carriers-v2/observe-carriers.test.mjs
```

The suite checks:

- the constructed 32-byte case collision in the old reducer and its separation
  in the new reducer;
- recipient and asset case, identical and unrelated Solana controls, zero
  prefixes, EVM case variants, unknown encodings and malformed encodings;
- byte/JSON equality without an address-syntax claim;
- rejection of missing, modified, old-version and incompatible-policy maps;
- method separation and reproduction of the unchanged old signed fixture;
- independent Node/Python agreement on 16 new vectors and all 53 retained
  synthetic captures, plus five map failure controls;
- byte preservation of all 56 historical profile files.

The retained captures are unit-test inputs for compatibility checks; these
tests do not replace the historical signed run or reinterpret its result.
The two implementations are separate code paths run by the same operator,
not independent external verification.

`carriers-v2/replay.mjs` exports `verifyCarrierRecord(fixture, keySet, bytes)`.
Its supplied-byte and signature checks retain the earlier replay contract,
but it accepts only the new method ID and map version. The Python CLI accepts
the local test packet on stdin; it does not open the URIs it receives.

### Existing baseline test failure

The older `draft-2/observe-http.test.mjs` contains a key-set byte guard that
predates the already-merged census key addition (353 expected bytes versus 531
present). That existing failure is preserved. This correction does not change
the key set, the old expectation or any historical fixture pin, and does not
claim the entire repository test suite is green.
