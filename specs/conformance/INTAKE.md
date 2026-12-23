# x402 Conformance Intake (INTAKE)

A minimal, spec-level intake path for third-party conformance cases. Drafted
neutrally so the WG can adopt, amend, or reject it. Provenance: x402-foundation/x402#4510
(blocker identified in #4127), normative semantics confirmed in the #4510 thread.

## 1. Location & ownership

This directory (`specs/conformance/`) holds the intake procedure. Adoption,
ownership, and maintenance sit with the WG / `@x402-foundation/core` per
CODEOWNERS. Dataset authors contribute cases; they do not own the intake.

## 2. Acceptance criteria for a conformance case

A PR adding cases must satisfy **all** of:

1. **Fixed and synthetic** — no real per-seller data; vectors are constructed
   fixtures whose inputs and expected outcomes are pinned before any run.
2. **Content-addressed** — every file carries a `sha256` digest over its exact
   canonical bytes; the case index carries a `digest_value` + `digest_scope`
   declaration (§3) so a third party can recompute the aggregate without
   guessing the formula.
3. **Verdict-explicit** — each case names its expected outcome
   (`valid` / `invalid` / non-verdict) and the reason vocabulary, decided
   before the run (pre-registered).
4. **Replayable offline** — a party that does not ship the implementation
   ("independent operator") can re-run every case from the pinned bytes alone,
   with no credentials, no network calls to the dataset author, and no trust
   anchor beyond the pinned public key.

**Category note.** These criteria apply to *conformance cases* only.
Evidence datasets — e.g. the seller-side settlement rows named in #4510 —
are a separate category with their own provenance and criteria, and are not
admissible as conformance cases unless re-derivable as synthetic fixtures
under the rules above.

## 3. Digest declaration rule

Aggregates over sets of files MUST be declared as a pair:

- `digest_value` — the aggregate hash.
- `digest_scope` — the exact formula: which files are included, the sort order,
  the byte construction (e.g. `path + NUL + lowercase hex sha256 + LF`),
  the **canonicalisation applied to each file's bytes before hashing**
  (`raw as served` or a named canonical form such as `RFC 8785 JCS` — a
  canonicalising hash and a raw hash of the same file are two different,
  both-correct values), and which artifacts are excluded (index, runners,
  signatures).

A bare checksum without `digest_scope` is "a checksum with a footnote" and is
not accepted as a content-addressed aggregate. An undeclared canonicalisation
is the same failure mode: one file can legitimately have several correct
hashes (raw, JCS, per-file, aggregate), and a reader who recomputes a
different one concludes the set is broken when nothing is wrong.

Two further declarations are required for a third party to distinguish a
complete replay from a partial one, and the replayed runner from the intended
one:

- `expected_counts` — the number of vectors and of checks a full replay of the
  frozen set must report. Without a declared count, a replay that stops early
  is indistinguishable from a complete one, and a stopped replay can exit
  zero.
- `runner` — the pinned runner(s) by URL **and** sha256. An operator who
  records the counts a runner printed but not the runner's hash establishes
  fetchability, content addressing, offline replay and internal consistency —
  not that the runner used is the runner the corpus intended.

Neither field makes the verifier itself correct; that is not a property any
intake checklist can confer.

## 4. First-class non-verdicts

Cases may have outcomes other than pass/fail. These are recorded explicitly,
not collapsed into `invalid`:

- `not_checked` — the case does not exercise this property; recorded with a
  reason.
- `absent` — the evidence needed to decide does not resolve (e.g. a
  well-formed reference to no provider record); recorded with a reason.
  An unresolvable reference is an evidence-completeness outcome, not an
  integrity failure.

## 5. Freeze discipline

A case set is frozen before independent runs: pinned commit, per-file digests,
and expected outcomes are declared, then operators replay. Any post-run change
to inputs or expected outcomes starts a new frozen revision (new commit, new
digest declaration). Results recorded against a superseded revision are
labeled as such.

## 6. Provenance

- Blocker: #4127 (`verifier_absent` field, x402-schema v3.3.4.3 authors' grep).
- Proposal thread: #4510 (independent measurement contributions from
  @hristovdimitri2-hub, @romeoreynolds, @llm-9-to-5; day-one three-way replay
  dry run on the AER-1 corpus: 72/72 evaluated files hash-matched, aggregate
  recomputed from the declared formula).
- Normative semantics (digest_scope split, freeze discipline, non-verdicts)
  confirmed by the v3.3.4.3 schema authors in the #4510 thread, 2026-11-29.
