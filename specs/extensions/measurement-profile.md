# Measurement Profile

**Version history:** this page defines `draft-1`. The proposed [draft-2 HTTP revision](measurement-profile/draft-2.md) adds explicit availability/challenge definitions and header/body provenance, and [draft-3](measurement-profile/draft-3.md) adds full check-table accounting, non-vacuous counts, terms/probe guards, reviewer-asserted permission pins and split retry-idempotency checks. Earlier signed fixtures remain unchanged; the checker selects rules by profile version.

**Status:** draft for discussion in the Measurement & Trust workstream proposed in [#4127](https://github.com/x402-foundation/x402/issues/4127). Member names, check ids and reason codes are drafts. Nothing here changes how payments are made, verified or settled.

## 1. Summary

A measurement record says what a publisher observed about x402 resources: which checks ran, at which probe level, over which population, and with what result. This profile states four requirements a record must meet before a reader can rely on it or compare it with another record:

1. Name the signing key.
2. Pin the bytes.
3. Say what was not measured.
4. State the definition.

A record describes what was observed. It is not a rating, an approval or a certification.

Each requirement has fixtures in [`measurement-profile/fixtures/`](measurement-profile/fixtures/): one valid record, and invalid records that each differ from it by one edit, so that edit is the only thing a validator can reject.

## 2. Record

| Member         | Type   | Requirement | Meaning                                                                                 |
| -------------- | ------ | ----------- | --------------------------------------------------------------------------------------- |
| `profile`      | string | 4           | `x402-measurement-profile/draft-1`. Selects the check table in §4.                      |
| `kid`          | string | 1           | DID URL of the key that signed the record.                                              |
| `definition`   | object | 3, 4        | What the figures mean (§3.4).                                                           |
| `checks`       | array  | 3           | Checks with a result: `{ id, level, checked, failed }`.                                 |
| `not_measured` | array  | 3           | Checks the record names but did not measure: `{ id, level }`.                           |
| `signature`    | string | 1, 2        | `ed25519:` followed by the base64 (RFC 4648 §4) Ed25519 signature.                      |

`checked` is the number of units in the population the check reached, and `failed` is how many of those failed. Numbers MUST be non-negative integers, so a record carries counts rather than shares and every number has one serialisation. A record MUST NOT carry members this profile does not define.

Example (the valid fixture, signature shortened):

```json
{
  "profile": "x402-measurement-profile/draft-1",
  "kid": "did:web:publisher.example#test-key-1",
  "definition": {
    "probe_level": "unpaid_request",
    "unit": "resource",
    "population": {
      "uri": "https://publisher.example/populations/2026-12-01.json",
      "sha256": "dacf3eac782c9b6075d7c24624506c7c8d4176fbcd4ea5873adf5e68c1fc1f85",
      "size": 3
    },
    "as_of": "2026-12-01T00:00:00Z",
    "terms_source": "payment_required"
  },
  "checks": [{ "id": "x402.payto-nonzero", "level": "passive", "checked": 3, "failed": 0 }],
  "not_measured": [
    { "id": "x402.replay-protection", "level": "permissioned" },
    { "id": "x402.settle-idempotency", "level": "permissioned" },
    { "id": "x402.payto-key-storage", "level": "permissioned" }
  ],
  "signature": "ed25519:+mD0eA9V…BYkuDQ=="
}
```

## 3. Requirements

### 3.1 Name the signing key

Raised by logout2login ([lesson 1](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6624760257), [conventions](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6955172504)).

- A record MUST name the key that signed it in `kid`, a DID URL.
- `kid` MUST resolve through the publisher's key set to exactly one public key, for example a `verificationMethod` in a `did:web` document as in [offer-and-receipt §4.5.1](extension-offer-and-receipt.md).
- A verifier MUST verify the signature with that key and no other. A verifier that tried each key in the set would accept a record that names the wrong key.

Fixtures: `key-not-named.json` (`key_not_named`), `key-not-in-set.json` (`key_unresolvable`), `wrong-key-named.json` (`signature_invalid`).

### 3.2 Pin the bytes

Raised by cv-scvd ([RFC 8785](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6633410539)) and logout2login ([lesson 2](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6624760257)).

- The `sha256` that references a record (for example in `measurement.records[]`) MUST be the lowercase hex SHA-256 of the record's RFC 8785 (JCS) serialisation, `signature` included.
- A publisher SHOULD serve the record as exactly those bytes. A reader that hashes the response and a reader that re-serialises it then reach the same digest, and the party holding the data produces the pin ([hristovdimitri2-hub](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7252202043)).
- The signature is over the JCS serialisation of the record without its `signature` member. Which bytes the signature covers was asked by llm-9-to-5 ([28 Nov](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7237021563)), and DSHCorrectover asked for the answer to be normative ([28 Nov](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7237058716)).
- Every `uri` in a record MUST have beside it the `sha256` of the bytes it serves, whatever the host. A URI alone is not a pin ([romeoreynolds](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7330641340)).

Fixtures: `digest-not-canonical.json` (`digest_mismatch`), `population-not-pinned.json` (`not_pinned`).

### 3.3 Say what was not measured

Raised by romeoreynolds ([15 Nov](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6903484164)). The three fixtures are romeoreynolds's cases as written ([21 Nov](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7055352302)), encoded as described in [#4127](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7056511861).

- Each check has a fixed level in §4: `passive` (observable from outside) or `permissioned` (needs operator permission or code access).
- A record MUST state `definition.probe_level`: `listing`, `unpaid_request` or `paid_call` (from meloliva14's [agreement table](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6937683810)), `chain_read` (reading public chain data; asked by [romeoreynolds](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7180400728) and adopted by [logout2login](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7181152944)), or `permissioned` ([romeoreynolds](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6964073418)).
- Each check a record names appears once: in `checks` with a result, or in `not_measured`. Either way the record repeats the check's level, and that level MUST match §4.
- A record whose probe level is not `permissioned` MUST NOT report a result for a `permissioned` check.
- For each check, `size − checked` units of the population were not measured. A reader MUST NOT count them as passed. A count carries its own missing figure ([llm-9-to-5](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7238301405)).

Fixtures: `pass-not-measured.json` (valid), `mislabelled-check.json` (`level_mismatch`), `overclaiming-record.json` (`result_above_probe_level`).

### 3.4 State the definition

Raised by meloliva14 ([agreement table](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6937683810)): the same signed census day gives very different broken shares depending only on the definition used, so a figure without its definition cannot be compared with another.

A record MUST state the five things that decide what its figures mean:

| What                              | Where                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------- |
| The unit counted                  | `definition.unit`: `host`, `resource`, `payment_option`, `payment` or `wallet`                          |
| The population and its date       | `definition.population` (`uri`, `sha256`, `size`) and `definition.as_of` (when the probes ran, RFC 3339 UTC) |
| The probe                         | `definition.probe_level` (§3.3)                                                                         |
| What counts as failed             | The definition of each check id in §4                                                                   |
| Where the payment terms were read | `definition.terms_source`: `payment_required` (the 402 response), `listing` (a discovery listing) or `none` |

A record MUST NOT name a check that is not in §4, or report a result for a check whose failure is not defined there.

Fixtures: `undefined-check.json` (`definition_missing`), `population-undated.json` (`definition_incomplete`).

## 4. Checks

The passive check and the three permissioned checks are romeoreynolds's examples ([15 Nov](https://github.com/x402-foundation/x402/issues/4127#issuecomment-6903484164)).

| Id                        | Level        | Fails when                                                                        |
| ------------------------- | ------------ | --------------------------------------------------------------------------------- |
| `x402.payto-nonzero`      | passive      | A `payTo` in the resource's `accepts` is the zero address of its network.         |
| `x402.replay-protection`  | permissioned | A payment payload that has already settled is accepted for settlement again.      |
| `x402.settle-idempotency` | permissioned | A request retried after a lost settlement response settles a second payment.      |
| `x402.payto-key-storage`  | permissioned | Not defined in this draft. The check can only be listed under `not_measured`.     |

## 5. Validation

A validator applies these rules in order and reports the first that fails, so each record gets one reason code. The pin is checked before the signature, following the verification order in #4127: fetch, match `sha256`, verify the signature, read.

| Reason code                | Requirement | The record fails when                                                                                   |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------------------- |
| `malformed`                | —           | A member has the wrong type or an unknown name or value, a number is not a non-negative integer, `failed > checked`, `checked > size`, or a check id appears twice. |
| `not_pinned`               | 2           | There is no `sha256` (64 lowercase hex) for the record, or a `uri` has none beside it.                  |
| `digest_mismatch`          | 2           | The record's `sha256` is not the digest of its JCS serialisation.                                       |
| `key_not_named`            | 1           | There is no `kid`.                                                                                      |
| `key_unresolvable`         | 1           | `kid` does not resolve to exactly one key.                                                              |
| `signature_invalid`        | 1           | The signature does not verify under the named key.                                                     |
| `definition_incomplete`    | 4           | One of the five definition members is missing.                                                          |
| `definition_missing`       | 4           | A check id is not in §4, or a result is reported for a check whose failure is not defined.              |
| `level_mismatch`           | 3           | A check's level differs from §4.                                                                        |
| `result_above_probe_level` | 3           | A `permissioned` check has a result at a probe level other than `permissioned`.                         |

## 6. Fixtures

Each file in `measurement-profile/fixtures/` holds a `pointer` (`uri`, `sha256`), a `record`, and `expect` (`verdict`, and `reason` when invalid), with `summary`, `credit` and `signed_with` for readers. `key-set.json` stands in for the publisher's key set.

```bash
node specs/extensions/measurement-profile/check-fixtures.mjs
```

The script uses Node.js 18+ built-ins only and exits non-zero if any fixture does not reach its stated verdict. After a fixture is edited, `--write` re-signs it and recomputes its `sha256`. The signing keys are test keys derived from public strings in the script and must not be used for anything else. `population.sha256` in the fixtures is the digest of the JCS serialisation of `["https://seller.example/news","https://seller.example/quotes","https://seller.example/weather"]`; the script checks that it is present, not that it matches.

## 7. What this profile does not do

- It does not rate, rank, approve or certify. A record says what was observed, under which definition, and who signed it.
- It does not say where records are referenced from (402 response, receipt, header or well-known path). That is Layer 1 in #4127.
- It does not show that a record's figures are correct. A valid signature shows who published the bytes ([llm-9-to-5](https://github.com/x402-foundation/x402/issues/4127#issuecomment-7237021563)); correctness needs the pinned source data.
- It does not establish that a key is authorized for a publisher beyond resolving `kid`; see offer-and-receipt §4.5.1.
- It does not define how the permissioned checks are carried out.
- It does not define record types for particular measurements, such as the sales-integrity schema logout2login authored in #4127. A record type can meet these requirements alongside its own rules.
