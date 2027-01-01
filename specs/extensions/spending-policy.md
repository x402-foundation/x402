# Extension: `spending-policy`

## Summary

The `spending-policy` extension bounds what an agent may spend. Each paying account carries a policy — a per-transaction cap, a cap over a trailing window, payee allow and deny lists, an expiry and an optional co-signer — and accounts form a tree. A spend is checked against the paying account's policy *and every ancestor's*, and recorded in its own window and every ancestor's, so a principal is bounded in aggregate across many agents rather than one agent at a time.

The policy object is chain-agnostic and independent of how payments settle; §§2–6 specify it and the evaluation an implementation MUST perform. §7 binds it to the x402 `exact` scheme, where every payment is a spend, and to schemes in which committing a deposit is the spend. The policy can be enforced by the wallet that signs, the facilitator that verifies, or the ledger that settles; this extension specifies the facilitator binding, and the conformance vectors (§10) are the test that the three agree.

**Status:** draft 0.1, for comment. **Vectors and schema:** [`vectors.json`](https://github.com/gazoy/foliant/blob/main/docs/spec/vectors.json) and [`spending-policy.schema.json`](https://github.com/gazoy/foliant/blob/main/docs/spec/spending-policy.schema.json), versioned with this draft.

---

## `PaymentRequired`

A resource server whose facilitator supports the extension advertises the registry that holds the account tree:

```json
{
  "extensions": {
    "spending-policy": {
      "info": {
        "registry": "eip155:84532:0x1234567890abcdef1234567890abcdef12345678",
        "version": "0.1",
        "limits": {
          "maxWindowSecs": 2592000,
          "maxListLength": 256,
          "maxTreeDepth": 8
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "required": ["info", "schema"],
        "additionalProperties": false,
        "properties": {
          "info": {
            "type": "object",
            "required": ["registry"],
            "additionalProperties": false,
            "properties": {
              "registry": { "type": "string", "minLength": 1 },
              "account": { "type": "string", "minLength": 1 },
              "version": { "type": "string", "const": "0.1" },
              "limits": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "maxWindowSecs": { "type": "integer", "minimum": 1 },
                  "maxAmount": { "type": "string", "pattern": "^(0|[1-9][0-9]*)$" },
                  "maxListLength": { "type": "integer", "minimum": 0 },
                  "maxTreeDepth": { "type": "integer", "minimum": 1 }
                }
              }
            }
          },
          "schema": { "type": "object" }
        }
      }
    }
  }
}
```

`registry` is a CAIP-2 network id and the address of the account registry, or the URL of a policy service. `limits` states the bounds this facilitator applies to a policy (§2); each member is optional, and an absent member means no bound beyond the wire form's. A server MUST declare the extension only when its facilitator lists `spending-policy` among the extensions it supports, since a facilitator that does not implement it ignores it.

---

## `PaymentPayload`

The client echoes the extension and names the paying account:

```json
{
  "extensions": {
    "spending-policy": {
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "required": ["info", "schema"],
        "additionalProperties": false,
        "properties": {
          "info": {
            "type": "object",
            "required": ["registry"],
            "additionalProperties": false,
            "properties": {
              "registry": { "type": "string", "minLength": 1 },
              "account": { "type": "string", "minLength": 1 },
              "version": { "type": "string", "const": "0.1" },
              "limits": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                  "maxWindowSecs": { "type": "integer", "minimum": 1 },
                  "maxAmount": { "type": "string", "pattern": "^(0|[1-9][0-9]*)$" },
                  "maxListLength": { "type": "integer", "minimum": 0 },
                  "maxTreeDepth": { "type": "integer", "minimum": 1 }
                }
              }
            }
          },
          "schema": { "type": "object" }
        }
      },
      "info": {
        "registry": "eip155:84532:0x1234567890abcdef1234567890abcdef12345678",
        "account": "0xab11b6bdceae89bde9cb3ac4fbfa1c88d9a09e21ef8f422fd7205586814477ac",
        "version": "0.1"
      }
    }
  }
}
```

`info.account` is advisory. The facilitator MUST resolve the paying account from the payload's payer address through `registry` and MUST NOT trust `info.account` alone; a disagreement is `payer_mismatch`.

---

## Facilitator Behavior

For a payment to a server that declared this extension, a facilitator that implements it MUST:

1. Extract the spend from the payment as §7.2 specifies, reporting that section's codes in its precedence order.
2. Resolve the paying account from the payer address through `info.registry` (`payer_mismatch`, at its §7.2 position, if it disagrees with `info.account`).
3. Apply the checks §7.2 and §7.3 make over the whole chain (`records_unavailable` while §7.3's wait applies, then `validity_exceeds_window`, then `asset_not_covered` for every policy in the chain), then `escalation_invalid`; then evaluate the spend against the account's policy and every ancestor's (§4.2), reporting the first failing §3 code walking from the account to the root.
4. Record the spend in the account's window and every ancestor's (§4.2) if and only if it accepted the payment, store the record as §7.3 requires before returning the verification, and release the record only as §7.3 allows.
5. Return the reason code in `invalidReason`.

A server that declared the extension MUST reject payments that omit it. A payment to a server that does not declare the extension is never evaluated against the policy, so this binding bounds an account only across the servers that declare it (§9).

---

## Error Codes

Every code this extension defines, with the section that specifies it.

Codes marked * are defined by the core specification and reused here rather than redefined.

| Code | Raised when | Section |
|---|---|---|
| `policy_invalid` | A policy document is not valid on the wire, or exceeds a bound the evaluator has made known. | §2 |
| `negative_amount` | The amount is negative (signed representations only). | §3 |
| `policy_expired` | `now >= expiry`. | §3 |
| `payee_denied` | The payee is on `denyList`. | §3 |
| `payee_not_allowed` | `allowList` is set and the payee is not on it. | §3 |
| `per_tx_exceeded` | The amount exceeds `perTxMax` without escalation. | §3 |
| `per_window_exceeded` | The window sum would exceed `perWindowMax`. | §3 |
| `child_per_tx_wider` | A child's `perTxMax` exceeds its parent's. | §4.1 |
| `child_per_window_wider` | A child's `perWindowMax` exceeds its parent's. | §4.1 |
| `child_allow_wider` | A child's `allowList` admits a payee its parent's does not. | §4.1 |
| `child_deny_narrower` | A child's `denyList` omits an entry of its parent's. | §4.1 |
| `child_expiry_later` | A child's `expiry` is later than its parent's. | §4.1 |
| `payee_in_tree` | The payee is an account in the paying account's own tree. | §4.3 |
| `escalation_invalid` | The spend is escalated but the paying account's policy has no co-signer, or the co-signature is not from the escalation key, does not bind the spend, is expired or is replayed. | §5 |
| `invalid_x402_version` * | `x402Version` is not 2. | §7.2 |
| `invalid_payload` * | The payment's shape, fields or grammar are invalid. | §7.2 |
| `unsupported_scheme` * | The scheme is not `exact`. | §7.2 |
| `unsupported_asset_transfer_method` | The asset transfer method is outside this binding (e.g. `erc7710`). | §7.2 |
| `requirements_mismatch` | `accepted` disagrees with separately supplied requirements. | §7.2 |
| `spender_mismatch` | The authorized spender is not the expected one. | §7.2 |
| `asset_mismatch` | The payment's asset disagrees with the requirements. | §7.2 |
| `asset_not_covered` | The policy binds an `asset` and the spend is in another. | §2, §7.2 |
| `invalid_exact_evm_payload_recipient_mismatch` * | The payment's payee disagrees with `payTo`. | §7.2 |
| `invalid_exact_evm_payload_authorization_value_mismatch` * | The authorized value disagrees with `accepted.amount`. | §7.2 |
| `payer_mismatch` | The payer does not resolve to the claimed account. | §7.2 |
| `validity_exceeds_window` | The payment could still settle after the shortest window in the paying account's chain stops counting it. | §7.3 |
| `records_unavailable` | The evaluator may have lost records and is refusing until none of them can still count in a window of the account's chain. | §7.3 |
| `copy_stale` | The evaluator cannot read the account's copy, or the copy is older than a bound it documents. | §7.4 |
| `authority_unreachable` | A reservation authority could not be reached. | §7.4 |

---

## 1. Terms

- **Account.** A payer identity with a `signer` key and a `policy`. Accounts may have a `parent` account; the parent relation forms a tree.
- **Spend.** Value leaving the tree: a transfer to an address outside the tree, or a deposit committed to a channel, pool, escrow or other settlement construct in favor of an outside payee. Moving value between accounts in the same tree is not a spend (§4.3).
- **Payee.** The address that a spend benefits. For a channel or pool deposit it is the channel's payee or the pool's coordinator, not the contract holding the deposit.
- **Window.** The trailing period of `windowSecs` seconds ending at evaluation time, over which spends are summed.
- **Amount.** An unsigned integer in the smallest unit of the asset being spent (see §8.1 on assets).

Requirement words (MUST, SHOULD, MAY) are as in RFC 2119.

## 2. Data model

```json
{
  "perTxMax": "500000000",
  "perWindowMax": "2000000000",
  "windowSecs": 3600,
  "allowList": null,
  "denyList": [],
  "expiry": null,
  "escalation": null,
  "asset": null
}
```

| Field | Type | Meaning |
|---|---|---|
| `perTxMax` | uint, decimal string | Largest single spend. |
| `perWindowMax` | uint, decimal string | Largest sum of spends in any window. |
| `windowSecs` | uint32, ≥ 1 | Window length in seconds. An evaluator MAY bound it above and MUST make the bound known (§2; a facilitator as `limits.maxWindowSecs`). |
| `allowList` | array of address, or `null` | If not `null`, the only payees that may be paid. `[]` means no payee. |
| `denyList` | array of address | Payees that may never be paid. Checked before `allowList`. |
| `expiry` | uint64 unix seconds ≥ 1, or `null` | The policy permits nothing at or after this time. `null` means never. `0` is invalid on the wire: a binary encoding MAY use 0 for `null` internally, so a wire-form `0` MUST be rejected by the decoder rather than passed through. |
| `escalation` | address or key, or `null` | A co-signer whose signature over a spend lifts `perTxMax` (§5). The all-zero address is invalid for the same reason as `expiry` 0. |
| `asset` | CAIP-19 asset type, or `null` | The asset the policy's amounts are denominated in. When set, a spend in any other asset is refused (`asset_not_covered`), and an evaluator that cannot tell which asset a spend is in MUST refuse the policy when it is loaded, rather than ignore `asset`. The policy is still valid, so the refusal is not `policy_invalid`: it marks a limit of the evaluator, not of the policy, and carries no reason code. `null` leaves the policy nominal, and its caps bound units rather than value (§8.1, §9). |

Amounts are decimal strings matching `^(0|[1-9][0-9]*)$` (no sign, no leading zeros, ASCII digits only), so that JSON implementations without 64-bit integers are safe. The largest amount the wire form allows is 2¹²⁸ − 1; a larger one makes the policy invalid. An evaluator MAY bound amounts lower and MUST reject, never truncate, what it cannot represent. A policy that fails any rule in this section is **invalid**, reported as `policy_invalid` at the point it is loaded; it is never evaluated. An evaluator MAY also bound tree depth and list length.

An evaluator that applies any of these bounds MUST make them known: a facilitator by advertising them as `limits` in the extension's `info` (see `PaymentRequired`), any other evaluator by documenting them. An absent `limits` field, or an absent member of it, means that evaluator applies no bound beyond the wire form's: a server MUST NOT advertise, and a client MUST NOT assume, a bound the evaluator has not stated. `limits` members: `maxWindowSecs` bounds `windowSecs`; `maxAmount` bounds `perTxMax`, `perWindowMax` and a spend's amount, escalated or not, inclusive; `maxListLength` bounds each list separately; `maxTreeDepth` is the most accounts on a path from a root, the root counted as 1. A policy whose fields exceed a bound is invalid (`policy_invalid`) at load. A delegation that would exceed `maxTreeDepth` is refused when the child is created; that is a property of where the policy is installed, not of the policy, so it is not a policy result and carries no reason code. A bound that is never made known lets one evaluator in a tree accept a policy that another refuses.

**2.1 Addresses.** An address is a string. Two addresses are equal when their canonical forms are equal. For EVM addresses the canonical form is `0x` followed by 40 lowercase hex digits; other chains define their own. Implementations MUST canonicalize every address on input — policy lists when a policy is loaded, and the payee when a spend is evaluated — and compare canonical forms. (Vectors `check-030` and `check-031` give a payee and a list entry in mixed case for this reason.) `asset` is a CAIP-19 asset type, `<namespace>:<reference>/<asset namespace>:<asset reference>`, in CAIP-19's grammar (so its namespaces are lowercase) and with no token id; anything else makes the policy invalid. Where the namespace is `eip155` and the asset namespace is `erc20`, the asset reference MUST be an EVM address and is canonicalized as above; other asset references are compared as written. (Vector `id-006` gives an `erc20` reference in mixed case.)

**2.2 Canonical encoding and policy id.** The canonical encoding is the JSON object with exactly the eight fields above (a `null` field is present, not omitted), keys sorted bytewise, no whitespace, `perTxMax`/`perWindowMax` as strings, `windowSecs`/`expiry` as integers, `asset` in its canonical form (§2.1) or `null`, addresses in canonical form, `allowList` and `denyList` sorted bytewise on their canonical strings and duplicate-free, and a key-form `escalation` as `{"key": <lowercase hex>, "scheme": <name>}`. The **policy id** is the lowercase hex SHA-256 of that encoding's UTF-8 bytes (vectors of kind `id`). Two policies with the same id are the same policy. An implementation that hashes a binary struct instead is exempt from this id but MUST provide a deterministic id with the same equality property.

## 3. Evaluating a single policy

`check(policy, amount, payee, now, spentInWindow, escalated) → ok | reason`

Inputs: the policy; the spend's `amount` and canonical `payee`; the evaluation time `now`; the sum `spentInWindow` of the account's spends recorded in the window ending at `now` (§6); and whether a valid escalation co-signature accompanies the spend (§5).

The checks MUST be applied in this order, and the first failure is the result. The order matters only for the reason reported; any failure rejects.

| # | Condition | Reason code |
|---|---|---|
| 1 | `amount < 0` (only possible in signed representations) | `negative_amount` |
| 2 | `expiry` is not `null` and `now >= expiry` | `policy_expired` |
| 3 | `payee ∈ denyList` | `payee_denied` |
| 4 | `allowList` is not `null` and `payee ∉ allowList` | `payee_not_allowed` |
| 5 | `amount > perTxMax` and not `escalated` | `per_tx_exceeded` |
| 6 | `spentInWindow + amount > perWindowMax` | `per_window_exceeded` |

Notes. `escalated` MUST be false when `escalation` is `null`; an evaluator handed a co-signature for such a policy refuses the spend before the policy check, with `escalation_invalid` (§5). Expiry is inclusive at the boundary: a policy with `expiry = T` permits nothing at `now = T`. A zero amount passes checks 5 and 6 trivially but is still subject to 2–4; an implementation MAY refuse zero-amount spends before the policy check as a matter of ledger hygiene, which is not a policy result and has no reason code here. Escalation never relaxes check 6: the window cap is the ceiling on loss even with the co-signer's cooperation. Arithmetic in check 6 MUST NOT overflow; implementations using fixed-width integers MUST reject rather than wrap. An amount a binary implementation cannot represent is rejected at decode time, like an invalid policy, and is not a policy result; vectors never carry such an amount.

## 4. Trees

**4.1 Delegation.** An account's signer MAY create a child account with its own signer and a policy that is *within* the parent's. `within(child, parent)` fails, with the first applicable reason, when:

| # | Condition | Reason code |
|---|---|---|
| 1 | `child.perTxMax > parent.perTxMax` | `child_per_tx_wider` |
| 2 | `child.perWindowMax > parent.perWindowMax` | `child_per_window_wider` |
| 3 | `parent.allowList` is not `null` and (`child.allowList` is `null` or `child.allowList ⊄ parent.allowList`) | `child_allow_wider` |
| 4 | `parent.denyList ⊄ child.denyList` | `child_deny_narrower` |
| 5 | `parent.expiry` is not `null` and (`child.expiry` is `null` or `child.expiry > parent.expiry`) | `child_expiry_later` |

`windowSecs`, `escalation` and `asset` are deliberately not compared: a child may meter over a different window than its parent (the parent's window still binds the subtree by 4.2), a child's co-signer lifts only the child's own `perTxMax` (§5), and §7.2 checks `asset` on every policy in the chain. An implementation SHOULD enforce `within`, and one that does MUST apply it both when a child is created and whenever a policy is replaced (`setPolicy`), MUST use the conditions and reason codes above, and MUST reject rather than adjust a policy that fails. An implementation that does not enforce it is still bound by 4.2, and skips the `within` vectors, and any `tree` operation that expects a §4.1 code, under the rule in 10; what it gives up is only that a child's stated caps may exceed anything the child can actually spend. `within` is a convenience for administrators, not the safety property. The safety property is 4.2.

**4.2 Every ancestor checks and records.** A spend from account *A* with ancestors *P₁ … Pₙ* (parent first, root last) is evaluated as:

1. For each of *A, P₁, …, Pₙ* in that order: `check(policy, amount, payee, now, spentInWindow_of_that_account, escalated_for_that_account)`. The first failure rejects the spend and nothing is recorded.
2. If all pass: record `amount` at `now` in the window of each of *A, P₁, …, Pₙ*.

`escalated_for_that_account` is true only for *A* itself (§5). The two steps together MUST be atomic: an implementation MUST NOT record in some windows and not others, and MUST NOT let a concurrent spend observe a partially recorded state. This is the property the tree provides — *no subtree ever spends more in any window than any ancestor's `perWindowMax`, whatever its own policies say* — and it holds even if a child holds a policy wider than its parent's (for example after the parent was tightened).

**4.3 Internal moves are not spends.** Funding a child from its parent and recalling a descendant's balance to an ancestor MUST NOT be checked against any policy and MUST NOT be recorded in any window. Only value leaving the tree passes through a policy. An implementation MUST prevent a spend from naming an in-tree account (or the contract that holds tree balances) as its payee, or MUST treat such a payment as an internal move; otherwise a member could launder value out through a sibling. An implementation that refuses such a spend MUST report `payee_in_tree`; one that reroutes it as an internal move raises nothing, because the move never reaches a policy.

**4.4 Ancestors administer descendants.** The signer of any ancestor MAY set a descendant's policy, rotate its signer, revoke its escalation and recall its balance, from any depth. Descendants have no authority over ancestors, and an account's own signer MUST NOT change its own policy: a policy is set from above (by an ancestor's signer) or by the account's owner, never by the key it binds. The owner (if the implementation distinguishes one) has the same authority over the whole subtree it owns.

## 5. Escalation

If `escalation` is set, a spend accompanied by a signature from that key over *that exact spend* is evaluated with `escalated = true` for the paying account only. The signature MUST bind, at minimum: the account, the payee, the amount, the asset (where the settlement construct distinguishes assets), a replay guard and a deadline after which it is void. A spend without a co-signature is evaluated with `escalated = false`. A co-signature that is present but is not from the `escalation` key (or the policy has none), does not bind this spend, is past its deadline, or whose replay guard has been consumed MUST cause the spend to be refused with `escalation_invalid`. Implementations SHOULD let the signer, the co-signer and any ancestor invalidate an outstanding co-signature before its deadline. An implementation MAY bind the co-signature with a dedicated message carrying the account, asset, payee, amount, nonce and deadline, or by having the co-signer sign a spend envelope that already carries a nonce and a deadline. Escalation lifts check 5 (`per_tx_exceeded`) only; checks 2, 3, 4 and 6 still apply, and ancestors are never escalated from below.

## 6. Window accounting

**6.1 Exact definition.** A spend recorded at time `t` counts in `spentInWindow(now)` if and only if it has not aged out under any window in force between `t` and `now`: for every `u` with `t < u ≤ now`, `t > u − windowSecs(u)`, where `windowSecs(u)` is the length in force at `u`, and at the instant of a change both the outgoing and the incoming length are in force (so a spend must survive the outgoing length as of the change time). With a fixed window this is the sum over `now − windowSecs < t ≤ now`; a spend stops counting at `t + windowSecs`. The definition depends only on the spend log and the policy history, never on when evaluations happened to run. Because the window is piecewise constant, an implementation obtains it exactly by pruning under the outgoing length *as of the time the change took effect* — not as of the time an evaluator learns of it, which may be later — and under the current length at each evaluation, and never restoring a pruned spend; so shortening drops at once and lengthening never brings back what has already aged out (vectors `window-004`, `window-005`, `window-006`). This is the conservative reading — a longer window can only keep spends, never revive them — and it is the only reading an implementation approximating the window under §6.2 can also guarantee.

**6.2 Approximation.** An implementation MAY approximate 6.1 to bound storage or gas, subject to two rules:

- **Never under-count.** For every `now`, the approximated sum MUST be ≥ the exact sum. Under-counting would let more than `perWindowMax` leave in a window.
- **Bounded over-count.** The approximated sum MUST be ≤ the sum of every spend recorded in the last `windowSecs + B` seconds for a documented bound `B`; that is, the implementation may hold a spend for at most `B` seconds longer than 6.1 requires. After a change of `windowSecs` the bound may widen by one further window plus `B` per change (an implementation that does not prune at the change may keep, until the window in force when the slot is next reused, a spend that 6.1 has dropped); this MUST be documented.

For example, `S` fixed buckets of length `⌈windowSecs / (S − 1)⌉`, as in the EVM reference implementation, satisfy both rules with `B` equal to the bucket length. The exact definition is what the vectors assume.

**6.3 Cost of recording.** Bucketing under §6.2 makes the cost of *recording* a spend depend on when it is recorded: the first spend to land in a bucket initialises that bucket, while a later spend in the same bucket only adds to it. Where recording happens inside a transaction whose resource limit is fixed before the transaction executes, that cost can rise between the moment the limit is set and the moment the transaction runs. A limit taken from a simulation against the state current at the time of the simulation is then too low whenever a bucket boundary falls in between.

No spend escapes the window and no cap is exceeded, so this is a liveness and cost failure rather than an accounting one. Where a ledger charges a failed transaction its whole limit, the payer is charged in full and the spend does not happen.

A client that sets a transaction's resource limit from a simulation MUST carry headroom for one bucket initialisation **per account the spend is recorded against** — the account and each of its ancestors (§4.2) — and not for one. A flat allowance is wrong below the root, and silently so: it is sufficient for a root account and insufficient exactly for the delegated accounts a tree exists to create. Only an account with buckets not yet written is exposed, so a newly created account begins in the exposed state and leaves it as it is used.

An implementation MAY remove the cliff rather than cover it, by making the recording cost uniform — writing every bucket when the account is created — at the price of charging every account for storage it may never use.

A transaction may also fail after a successful simulation because a §3 condition changed in between: a policy expiry or an escalation deadline passing. That failure leaves resources unspent, and no headroom prevents it. Implementations SHOULD distinguish the two when reporting a failure, since only the first is a defect in the client.

## 7. Bindings

**7.1 Schemes where a deposit commits value.** The policy bounds committed value. Opening a channel or joining a pool is a spend of the deposit, with the channel's payee or the pool's coordinator as payee. Offchain updates that draw on the deposit are not spends and are not checked: they cannot exceed the deposit, so they cannot exceed the policy. A refund on close or exit returns value to the account and is not "un-spent"; the window keeps the deposit until it ages out. Escalation, if used, is attached to the open or join.

**7.2 x402 `exact`.** In the plain x402 `exact` scheme each payment transfers a fixed amount to `payTo`, so each payment is a spend. This binding covers two of the `exact` scheme's EVM asset transfer methods: `eip3009` (`authorization`) and `permit2` (`permit2Authorization`). The `erc7710` method is out of scope for draft 0.1 and MUST be reported as `unsupported_asset_transfer_method` rather than as a malformed payment: an `erc7710` payload is well formed, but a delegation under it may be multi-use, so one authorization can yield spends an evaluator never sees, which this binding's premise that each payment is a spend does not admit. The method is declared in `extra.assetTransferMethod` and defaults to `eip3009`; a payment whose declared method is any other string MUST be reported as `unsupported_asset_transfer_method`, while a payload that does not match its declared method is `invalid_payload`. The binding is:

| Policy input | From the x402 payment |
|---|---|
| `amount` | `accepted.amount`. Amount strings MUST match `^(0|[1-9][0-9]*)$`, else `invalid_payload`. MUST equal the payload's authorized value (`authorization.value` for EIP-3009, `permit2Authorization.permitted.amount` for Permit2); otherwise `invalid_exact_evm_payload_authorization_value_mismatch`. |
| `payee` | `payTo`, canonicalized. MUST equal the payload's recipient (`authorization.to` or `permit2Authorization.witness.to`); otherwise `invalid_exact_evm_payload_recipient_mismatch`. |
| spender (Permit2 only) | `permit2Authorization.spender` MUST be the x402 Permit2 proxy for the network; otherwise `spender_mismatch`. A permit naming any other spender grants that contract the tokens whatever `witness.to` says, so the payee would be meaningless. |
| asset | `asset`, canonicalized; MUST equal the Permit2 token where present (`asset_mismatch`). Where the policy binds an asset (§2), a spend in any other asset MUST be refused with `asset_not_covered`. A spend's asset is `<network>/erc20:<token>` with the token canonical, and it is covered when that equals the policy's canonical `asset`. See §8.1. |
| payer | `authorization.from` / `permit2Authorization.from`, canonicalized. An evaluator that knows which account it is evaluating MUST reject a payer that is not that account's payment address (`payer_mismatch`); otherwise a payer could charge another account's window, or escape its own. |
| `now` | The evaluator's clock at evaluation. Not `validAfter`/`validBefore`, which bound the settlement transaction, not the decision. |

Shape errors are `invalid_payload`, where the shape is that v2 `accepted` is an object and separately supplied requirements, when present, are an object; every other malformation, a missing `payload` and (v2) a `network` outside the `eip155` namespace included, is a field error, reported at the "fields and grammar" position, except where the precedence below places it earlier (a missing or non-`exact` scheme is `unsupported_scheme`; a non-object `extra` or a non-string method is reported at `unsupported_asset_transfer_method`'s position); a scheme other than `exact` is `unsupported_scheme`; `accepted` disagreeing with separately supplied requirements is `requirements_mismatch`, where "disagreeing" compares `scheme`, `network`, `asset`, `amount`, `payTo` and `extra` (which carries the EIP-712 domain, so it changes what the signature covers; an absent, `null` or empty `extra` declares nothing, so the three are equal) and ignores `maxTimeoutSeconds` and resource metadata. Precedence, first failure reported: `invalid_x402_version` → `invalid_payload` (shape) → `requirements_mismatch` → `unsupported_scheme` → `unsupported_asset_transfer_method` (an absent or `null` `extra` declares nothing, so the method defaults; any other non-object `extra`, or a non-string method, is `invalid_payload` at this position) → `invalid_payload` (fields and grammar) → `spender_mismatch` → `asset_mismatch` → `invalid_exact_evm_payload_recipient_mismatch` → `invalid_exact_evm_payload_authorization_value_mismatch` → `payer_mismatch` → `copy_stale` (§7.4, only where the evaluator reads a copy) → `records_unavailable` (§7.3, only while an evaluator that may have lost records is waiting) → `validity_exceeds_window` → `asset_not_covered` → `escalation_invalid` → the §3 codes. A payment that is not a well-formed exact payment is never evaluated against the policy. The `exact` payload has no field for a §5 co-signature, so in draft 0.1 an evaluator learns out of band whether a spend is escalated. The checks from `validity_exceeds_window` to `asset_not_covered` apply over the whole chain, `asset_not_covered` to every policy in it, before `escalation_invalid` and before any §3 code; only the §3 codes are found walking from the account to the root (§4.2).

Where the check runs:

- *Wallet / signer side* (the account decides whether to sign the authorization). The wallet holds its own window and its ancestors' policies, or asks a policy service that does. This is where an agent framework's budget middleware belongs. A signer that evaluates only its own policy leaves the ancestors to the ledger.
- *Facilitator side* (the facilitator decides whether to verify/settle). The extension envelope, the registry and the facilitator's obligations are specified above, under `PaymentRequired`, `PaymentPayload` and Facilitator Behavior; the JSON schema is [`spending-policy.extension.schema.json`](https://github.com/gazoy/foliant/blob/main/docs/spec/spending-policy.extension.schema.json), versioned with this draft.
- *Ledger side* (settlement itself is policy-checked). This is the contract path and is not available to plain `exact` settlement, which is why the other two exist.

**7.3 Recording.** Whichever side evaluates, the spend MUST be in its windows if and only if the payment was accepted at that side (signed, or verified): record on acceptance, or record provisionally before releasing the signature or verification and roll back on rejection; a spend that was merely evaluated MUST NOT remain recorded. A record MUST be stored before the signature or verification is released, so a concurrent evaluation sees it, and in a way that survives a restart of the evaluator; a record whose signature or verification may have been released before a restart is kept, not rolled back. An evaluator that may have lost records (after a restart, a failover to another instance or a restore from a backup, for example) MUST refuse every spend from an account, with `records_unavailable`, until a record made at the last moment at which a lost one could have been made would have stopped counting in every window in that account's chain (§6.1): for an evaluator that stopped and restarted, with no `windowSecs` in the chain changed since, that is no later than when the longest of them has passed since the restart. No lost record counts in any of those windows after that wait, so the evaluator's sums are complete again. A later restart does not end the wait: the evaluator keeps the start of the wait as it keeps a record, or begins the wait again. `records_unavailable` is retryable and distinct from a policy result. A record made before settlement MUST NOT be released while the payment can still settle. For `exact` it is held until the payment can no longer settle: until `validBefore` for EIP-3009, whose `validBefore` is exclusive, and until after `deadline` for Permit2, whose `deadline` is inclusive. It MAY be released earlier only on an observed onchain cancellation of the authorization — EIP-3009 `cancelAuthorization`, or the owner invalidating the Permit2 nonce. A record whose payment is observed to settle becomes a confirmed spend and is not released. A handler that declines a verified payment therefore does not return the capacity, and neither does a failed settlement: the authorization is still live, anyone holding the signature can settle it (§9), and releasing the record would let the same window be authorized again before the first payment lands. This is the rule §7.4 (c) states for reservations; the two are one mechanism. Holding a record is not enough on its own, because §6.1 stops counting a record `windowSecs` after it was made: a payment whose validity outlasts that would leave the window while it can still settle. An evaluator therefore MUST refuse, at acceptance, a payment that could settle at or after `now + W` (less the skew allowance of §9), where `W` is the smallest `windowSecs` among the paying account and its ancestors; each meters on its own window, and §4.1 does not constrain `windowSecs` between parent and child. For `exact` that is `validBefore > now + W` (with the allowance, `now + W − s`) for EIP-3009, whose `validBefore` is exclusive, and `deadline ≥ now + W` for Permit2, whose `deadline` is inclusive; either is reported as `validity_exceeds_window`. Every accepted record then outlives its payment, so, given a clock no further ahead of chain time than that allowance, a payment can never settle after its record has stopped counting. §7.4 sets a reservation's deadline.

**7.4 One account across several ledgers.** This subsection covers one account whose spends land on more than one ledger: several networks, or a chain plus an offchain rail. It does not cover several funders over one pool, which conserves value differently and is out of scope here. §4.2 bounds an account by checking and recording every spend in one window, but an evaluator on one ledger sees only that ledger's spends unless something gives it the others. Giving each ledger its own copy of the policy does not bound the account: with `perWindowMax` of 3 on each of three ledgers, the account can spend 9 in a window, and no single evaluator can see it.

*Arrangements.* An implementation MUST use one of the following, and MUST say which:

- **(a) Partitioned.** Each ledger *i* gets its own budget *bᵢ*, with Σ *bᵢ* ≤ `perWindowMax`, enforced as an ordinary policy on that ledger. While the partition is fixed this is exact and needs no cross-ledger traffic, but capacity left on one ledger can't be spent on another. Moving capacity between ledgers is a policy change from above (§4.4), not a spend. Because each ledger meters only its own spends, a re-partition that takes effect inside a window is not exact: raising *bⱼ* while ledger *i* has already spent against the *bᵢ* being withdrawn lets the account authorize more than `perWindowMax` in one window, even though Σ *bᵢ* ≤ `perWindowMax` holds throughout. An implementation MUST therefore either let a raised *bⱼ* take effect only once every spend that ledger *i* recorded before the change has aged out on ledger *i*'s clock (§6.1; at most `windowSecs` after the change while the length is unchanged), or, when checking Σ *bᵢ* ≤ `perWindowMax`, count each lowered *bᵢ* as no less than what ledger *i* has already recorded in its current window, so that only the unspent part of *bᵢ* can move. The second option means reading ledger *i*'s state at the time of the change, and so gives up (a)'s property of needing no cross-ledger traffic.
- **(b) Authority with copies.** One authority holds the account's spend log and evaluates and records under §4.2. Each other ledger holds a *copy* of the authority's state, and evaluators on that ledger check against the copy. Copies lag the authority, so this arrangement bounds the account only approximately; the bound is stated below. Arrangements (b) and (c) bind an account's evaluators to one shared store, which §6.1 makes unavoidable: a window is a function of one spend log, and an account whose spends land on several ledgers has no such log unless one party keeps it. The binding is to the account's own authority, named by the account's owner and reachable by any evaluator, not to a particular facilitator; (a) is available to an implementation that will not accept a shared store at all.
- **(c) Reservation.** Before an evaluator on any ledger releases a signature or a verification, it reserves the amount at the authority, which evaluates and records it provisionally (§7.3). This closes the race in (b). It costs a round trip to the authority for every payment, and it holds capacity for every payment in flight until that payment settles or its reservation expires (see *Reservation* below).

*The authority (b, c).* The authority MUST record every spend it observes being settled on any ledger, not only the spends an evaluator reported or reserved. A key used outside its wallet can pay through an evaluator that never checks (§9), and a log that misses those payments under-counts for every copy downstream. Observing a payment nobody authorized needs an observer the authority trusts on each ledger: a node it runs, an event relay, or an attested inbox for a ledger it cannot watch directly. The authority MUST document, for each ledger, how it observes that ledger and the longest delay between a payment settling there and the authority recording it. That delay is part of *L* below.

*Copies (b).* A copy is correct if, given the states it has received, its evaluator gives the answer an evaluator at the authority would have given at that state, judged at the copy's own `now`. In particular:

1. **Each account ages out on its own log.** A copy MUST compute `spentInWindow` for every account in the chain from that account's own recorded spends (§6.1). It MUST NOT infer that an ancestor's window has rolled over from the paying account's spends, or from when the paying account last synced. A copy that does this reads an ancestor as empty whenever the paying member has been idle, even though a sibling has spent. (Vector `copy-001`.)
2. **Time-bounded state lapses on the copy's clock.** Anything with an end time, such as `expiry`, an escalation deadline, or a temporary limit if a later draft adds one, MUST be judged at the copy's `now`, not at the time of the last sync. A copy MUST NOT need a sync to stop honouring state that has ended. (Vector `copy-002`.)
3. **Copies never go back.** Delivery between ledgers can reorder. A copy MUST NOT apply a state older than one it has already applied, and each state MUST carry something that orders it, such as a version or the index of the last spend it includes. (Vector `copy-003`.)
4. **Discovery doesn't depend on what the payer sends.** An evaluator MUST locate the copy from the payer's identity, through state on its own ledger that only the account's owner or an ancestor can set. It MUST NOT locate it from anything in the payment. This is the §7.2 payer mapping, applied to each ledger.

A copy SHOULD carry the time of the state it reflects. An evaluator MAY refuse when that state is older than a bound it documents, and an evaluator that cannot read the copy at all MUST refuse rather than treat the account as unbounded; either way it reports `copy_stale`. `copy_stale` is not a policy result: it means the evaluator could not evaluate, and a client MAY retry once the copy has been updated, whereas a §3 code such as `per_window_exceeded` will not change on retry. Under §7.2 it is reported immediately after `payer_mismatch`, because the account must be resolved before the evaluator knows which copy to read, and every later check reads the policies from that copy.

*What arrangement (b) does not bound.* Let *k* be the number of places that can accept a spend without asking the authority first: every ledger whose evaluators check a copy, plus the authority's own ledger if spends are also accepted there against the authority's state. Let *L* be the longest time from a payment settling on any ledger to every copy reflecting it, including the authority's observation delay. Until a spend has reached every copy, each of the *k* places can accept spends up to the remaining budget *R* it sees, so value authorized in a window can reach `perWindowMax` + (*k* − 1)·*R*, and at worst *k* · `perWindowMax`. *L* does not appear in that bound: it sets how long each spend stays exposed, not how much can slip through, so shortening it narrows the period in which concurrent spends can race without changing the worst case. Two further bounds limit the excess in practice: the payer's balance on each ledger, and re-checking the copy immediately before settlement, which narrows the race but doesn't close it. This adds to the settlement-lag bound in §9; the two don't overlap. An implementation using (b) MUST document *k*, which sets the size of the exposure, and *L*, which sets how long it lasts. Where the excess matters, it SHOULD cap what the payer holds on each ledger, which bounds the excess by those balances, or use (c).

*Reservation (c).* A reservation names the account, the amount, the ledger and a deadline. The authority evaluates it under §4.2 and records it provisionally, as in §7.3. It becomes a spend when the authority observes the payment settle, and it is released at the deadline if the payment hasn't settled. The deadline MUST be no earlier than the time the payment can no longer settle (for `exact`, `validBefore` for EIP-3009 and `deadline + 1` for Permit2); otherwise a payment could settle after its reservation was released. The authority's duty to record observed settlements still applies to a payment whose reservation was released. If the authority can't be reached, the evaluator MUST refuse with `authority_unreachable`, which is retryable and distinct from a policy result; under §7.2 it is reported at `copy_stale`'s position, immediately after `payer_mismatch` (an evaluator uses one arrangement, so at most one of the two applies). Because a reservation holds its full amount until the payment settles or the deadline passes, the capacity held at any moment is the sum of the payments in flight, each for up to its validity (§9). For an account making many small payments, that held capacity can refuse more than (b)'s excess would let through, so an implementer choosing between (b) and (c) should weigh the two.

*Vectors.* `copy-001` to `copy-003` in [`copy-vectors.draft.json`](https://github.com/gazoy/foliant/blob/main/docs/spec/copy-vectors.draft.json), exercise rules 1 to 3 under a new vector kind, `copy`, whose format the file states. They are outside the conformance set in §10 while §7.4 is a draft.



## 8. Open issues in this draft

**8.1 Assets.** Setting `asset` binds a policy to one asset, which makes its caps a bound on value. A policy that leaves `asset` as `null` compares `amount` without regard to the asset it is in, so its caps bound units and are meaningful only for an account that spends one asset, or several with the same decimals and comparable value. What draft 0.1 does not provide is a single policy carrying different caps for different assets; that requires budgets keyed by network and asset, with the asset's decimals pinned, and is the subject of draft 0.2. In the reference implementations `asset` is enforced only by the §7.2 binding: the Python ledger names assets locally rather than by CAIP-19, so it refuses a policy that sets `asset` (§2), and the EVM reference's policy struct has no asset field.

**8.2 Non-monetary units.** The same object can bound tokens, compute-seconds or API calls if `amount` is read in that unit. The reference implementations do not do this yet.

**8.3 Streams.** A rate-based channel update (`rate × elapsed`) is a spend that grows with time; how the window should account for it is not specified here.

**8.4 The record lifecycle is unvectored.** §7.3 is normative, but every vector kind in §10 tests policy evaluation; none covers when a provisional record is made, held or released. Neither reference implementation runs a plain-`exact` facilitator: the Python reference implements §7.2 as an evaluation library run against the vectors, so neither implements the record lifecycle or the advertisement of `limits`, and nothing tests them. A `record` kind — a sequence of accept, decline, settle, expiry and restart events against an expected window — would close that, and is not in this draft. Among its cases: a payment that fills the window is accepted and the evaluator restarts; a spend of 1 before that payment's validity ends is refused, with `records_unavailable` if the record was lost and `per_window_exceeded` if it was kept; and an evaluator that lost the record still refuses after the validity has ended, while that record would still count in the longest window in the chain.

## 9. Security considerations

- The window cap is the loss bound for the asset the policy covers. `perTxMax` limits the size of one mistake; `perWindowMax` limits the total, and nothing lifts it. Where `asset` is `null` the caps bound nominal units rather than value, so an account that spends in more than one asset is not bounded in value by this policy (§8.1); an owner who needs a value bound MUST set `asset`. Set `perWindowMax` from what the operator can afford to lose in a window, not from expected usage.
- Approximate windows over-count, never under-count; an operator sees at most `B` seconds of extra denial, never extra spend.
- A tightened parent binds its descendants from the next spend, without touching them (4.2). A widened child does not widen anything (4.2). On the ledger path (§7.2) these two facts mean a compromised worker's key can lose at most what its ancestors allow, because the policy sits between the key and the value. Under the x402 `exact` binding (§7.2) the policy bounds what a *policy-respecting* signer will authorize: a key used outside its wallet can sign `transferWithAuthorization` directly, the facilitator-side check is opt-in per server, and anyone holding the signature can settle it. The ledger path is the only one where the bound holds against a compromised key.
- The window bounds *authorized* value by authorization time. Settlement of an `exact` payment may lag by up to its validity, and §7.3 refuses a payment whose validity outlasts the shortest window in its account's chain and makes an evaluator that may have lost records wait until none of them can still count, so the value actually leaving in any wall-clock interval of `windowSecs` can reach twice `perWindowMax` and no more. Without that refusal the multiple grows with the ratio of validity to `windowSecs`; without that wait, each loss of records inside a window adds up to another `perWindowMax`. The refusal is made against the windows in force at acceptance. An administrator who later shortens `windowSecs` on the account or an ancestor drops older records at once (§6.1), including records whose payments can still settle, so shortening a window while payments are in flight reopens the excess for up to one old window.
- Escalation signatures MUST be bound to a specific spend, nonce and deadline; an escalation that merely says "allow more" is a second key with no bound.
- Internal moves being unchecked (4.3) is safe only because value still has to leave through a policy; an implementation that lets an in-tree account be named as an outside payee breaks it.
- Clock: `now` is the evaluator's clock. A ledger uses block time; a wallet or facilitator uses its own and SHOULD tolerate skew by treating `expiry` conservatively (rejecting slightly early is safe; accepting late is not). The same holds for the §7.3 refusal: an evaluator whose clock runs `d` seconds ahead of chain time leaves `d` seconds in which a payment can settle after its record stops counting, so it SHOULD refuse a payment that could settle at or after `now + W − s`, for a skew allowance `s` it documents.

## 10. Conformance

An implementation conforms to this draft if it passes every vector in [`vectors.json`](https://github.com/gazoy/foliant/blob/main/docs/spec/vectors.json) whose `kind` it implements: `policy` (§2 validity), `id` (§2.2), `check` (§3), `within` (§4.1), `window` (§6.1, or §6.2 with the implementation's bound), `tree` (§4.2-4.4) and `x402-exact` (§7.2). The vector file format is described at its head. The `copy` vectors for §7.4 are in [`copy-vectors.draft.json`](https://github.com/gazoy/foliant/blob/main/docs/spec/copy-vectors.draft.json) and are not part of this set while §7.4 is a draft. An implementation that skips a vector MUST state why; the reasons this draft anticipates are that it has no counterpart to the construct the vector exercises, that it checks windows against the §6.2 bounds rather than an exact figure, or that it refuses an encoding before the policy is reached, where the rejection belongs to its decoder rather than to this specification. This extension is defined for x402 v2, so an implementation of it skips the v1 vectors (`x402-020` to `x402-023`, `x402-052` and `x402-055`). The requirement in §6.3 is not covered by any vector: it concerns what a client does with a transaction's resource limit, which the vectors do not model, so it is a requirement on implementations rather than a conformance test.

## 11. Relation to other work

Within x402 itself: the `upto` scheme bounds a single authorization (spend up to X; the facilitator settles no more than that) and the `batch-settlement` scheme settles many payments from a deposit with vouchers and claims, which is the deposit-is-the-spend model of §7.1 rather than per-payment spends. Neither carries a per-account policy, a window or a tree; both could sit under one (a `batch-settlement` deposit is a spend under §7.1; an `upto` authorization's cap could be the spend under a §7.2-style binding, which draft 0.1 does not define — `upto` payments are `unsupported_scheme` here). Smart-wallet session keys and spend permissions bound one key on one chain, and can be the signer of an account under this policy. This draft makes no claims about systems beyond the comparison above.
