# Paid Delivery Recovery Conformance Vectors (`V6-01`–`V6-06`)

Self-contained, offline, tests-only conformance vectors for paid delivery recovery under the `payment-identifier` extension ([`specs/extensions/payment_identifier.md`](../../../../../specs/extensions/payment_identifier.md)).

## Scope

This suite covers only the six portable delivery-recovery cases below using synthetic inputs and no network calls, wallets, or onchain transactions. The built-in reference simulator models in-memory storage and simulated response loss (it does not claim disk or cross-process durability). In-flight settlement recovery, chain finality rules, retention policies, and live observation records remain out of scope here.

| Case | Scenario | Primary Check | Requirement Tags |
| --- | --- | --- | --- |
| `V6-01` | Modeled dropped paid response + two exact retries | Identical receipt digest and artifact bytes; `1` settlement, `1` execution | `existing_spec`, `proposed_invariant` |
| `V6-02` | Identical request terms + fresh authorization after completion | `0` additional settlements/executions; declared `strict-conflict` (`409`) or proposed `stored-answer` (`200`, entitled caller only); original retry preserved | `existing_spec`, `proposed_invariant`, `declared_profile` |
| `V6-03` | Same identifier + changed raw body (including caller-supplied stale digest) | `409` conflict from recomputed body digest; stored binding immutable; original recovery still works | `existing_spec`, `proposed_invariant` |
| `V6-04` | Canonical equivalence + single-field mutations | Equivalent representations match; mutating each required bound field (12 fields) and optional profile field (`settlementStep`, `sealingKey`) returns `409` | `existing_spec`, `proposed_invariant`, `declared_profile` |
| `V6-05` | Same authorization under another identifier (pending & settled) + separate authorized step | `0` additional original settlements graded independently from HTTP status, reason, and repay hint; bare `402` flagged for fresh-signing risk; separate authorized step settles once | `proposed_invariant`, `declared_profile` |
| `V6-06` | Entitled buyer vs sponsor, unrelated buyer, other tenant, absent order, and public tx hash probe | Only entitled buyer recovers; unauthorized probes never disclose existence, headers, receipt, or artifact bytes; exact opaque `404` header/body parity graded when declared | `existing_spec`, `proposed_invariant`, `declared_profile` |

### Existing Guidance vs Proposed Rules

- `existing_spec`: Grounded in current [`specs/extensions/payment_identifier.md`](../../../../../specs/extensions/payment_identifier.md) (`id` format, same-id cached replay, same-id different-payload `409 Conflict`, binding `scheme`, `network`, `asset`, `amount`, `payTo`, route/method, operation ID, and tenant/merchant scoping).
- `proposed_invariant`: Proposed safety invariants for discussion, pending Foundation agreement (byte-identical artifact recovery, ignoring caller-supplied stale digests, grading `0` extra settlements independently from HTTP status, flagging bare `402` fresh-signing hazards, and strict non-disclosure across body, headers, and evidence fields).
- `declared_profile`: Proposed optional behaviors and canonicalization details that vary across valid implementations and must be declared ahead of grading (query sorting/encoding rules, tenant/merchant metadata binding separation, specific reason codes, `strict-conflict` vs proposed `stored-answer`, `V6-05` reuse timing profiles, `opaque-404` parity, and optional `settlementStep`/`sealingKey` fields).

### Request Canonicalization (`V6-04`)

`computeRequestBinding` computes `sha256:<hex>` over `x402-payment-identifier-request-binding-v1:` concatenated with compact sorted-key JSON of:

- `method` (ASCII trimmed, uppercase), `path` (collapsed slashes, leading `/`, no trailing `/` except root), `query` (percent-decoded, sorted by `(key, value)`, RFC 3986 encoded), `rawBodySha256` (exact UTF-8 octet SHA-256)
- `scheme`, `network`, `asset`, `amount`, `payTo`, `tenantScope`, `merchantScope`, `operationId`
- Optional profile fields when `bindOptionalProfileFields: true`: `settlementStep`, `sealingKey`

## Running Offline from a Fresh Checkout

From `typescript/`:

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @x402/core build
pnpm --filter @x402/extensions test -- test/delivery-recovery/delivery-recovery.test.ts
```

Run the standalone CLI simulator or replay recorded JSON observations from an external implementation (flags missing values or unknown flags exit `1`):

```bash
# Run reference simulation and print JSON report (exits 0 on pass, 1 on mismatch/undecided)
pnpm --filter @x402/extensions exec tsx test/delivery-recovery/cli.ts

# Export reference observation shape to inspect or adapt
pnpm --filter @x402/extensions exec tsx test/delivery-recovery/cli.ts --dump-reference /tmp/observations.json

# Grade recorded observations from an external implementation (`executionMode: "external-replay"`)
pnpm --filter @x402/extensions exec tsx test/delivery-recovery/cli.ts --replay /path/to/observations.json
```

Implementations can also pass a `DeliveryRecoveryAdapter` directly to `runAdapter(pack, adapter, declaredProfiles)` in `evaluator.ts`.

### Local Replay Grading Rules

The rules below are local conformance-harness grading choices (not x402 wire-protocol fields):

- **Unobserved counters (`null`):** Must be recorded as `null` rather than `0` and are graded `undecided` (preventing an overall pass and exiting `1`).
- **Authorization denial vs unavailable service:** For `V6-02` `freshAuthUnauthorized` and `V6-06` unauthorized probes, explicit authorization denials are locally graded as HTTP `401`, `403`, or `404` (with exact `404` required under `opaque-404`). HTTP `429` and `5xx` responses supply no evidence that entitlement was evaluated and are graded `undecided` (or `fail` when an exact status such as `404` is required); any disclosed order data on a `429`/`5xx` response is still a hard `fail`. Independent `409` checks for binding conflicts (`V6-02` `strict-conflict`, `V6-03`, `V6-04`) and declared `V6-05` reuse timing profiles are preserved.
- **Header-map validation:** Every step observation must provide a plain string-to-string `headers` object. Malformed header maps fail the case with case/probe diagnostics, skip header normalization, and keep `opaque404ParityChecked: false`.
- **Traceable replay metadata:** Recorded runs require non-empty string `implementation.name` and `implementation.revision` before grading so external replay reports stay attributable.
