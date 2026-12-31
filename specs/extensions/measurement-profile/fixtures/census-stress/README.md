# census-stress — out-of-domain stress fixture

**This is NOT an x402 conformance result and MUST NOT be cited as one.** The
population is drawn from a different domain (MCP registry census), and every
x402 check in the record is unmeasured.

## What this is

A signed `x402-measurement-profile/draft-2` record whose population is the
frozen MCP registry census (T22 snapshot, 6,423 unique registry
listing endpoint URLs, `listing`-derived; see the operational unit
definition below). The record deliberately reports **zero** x402 checks:
`checks` is empty and all six defined checks sit in `not_measured`. This
exercises the profile's own discipline — a record from a foreign domain must
stay valid while reporting nothing, and the denominator
(`population.size - checked = 6,423`) must remain visible rather than being
invented as coverage.

## Operational unit definition (denominator)

`definition.unit: "host"` in the signed record is an **operational label for
one registry listing endpoint URL string** — not a canonical DNS hostname and
not an independently probed live server. The frozen population contains 6,423
distinct URL strings. Parsing them into hostnames yields fewer distinct
values: 5,460 distinct hostnames via Python `urllib.parse.urlsplit`, 5,459 via
Node WHATWG `URL` (which rejects one string), and 68 URL strings contain
`{...}` template braces (34 of them inside the hostname). Therefore 6,423 is
not a count of unique parsed DNS hostnames, and the fixture makes no such
claim. The signed record is unchanged by this clarification — the count is
correct for the declared unit; only prose wording is corrected here
("unique hosts" → "unique listing endpoint URLs"). First-party Council review
(2026-12-10) byte-exactly reconstructed the population against the SHA-256
pin and requested this clarification; the reconstruction itself is recorded
as independent verification.

## Expected output, stated in advance

Running either runner must print exactly:

- `verdict`: `valid` (signature and all structural rules pass)
- `x402_checks_measured`: `0`
- `x402_checks_unmeasured`: `6` (all six defined checks in `not_measured`)
- `population_size`: `6423`
- `size_minus_checked`: `6423` (visible, not folded into any pass count)
- `denominator_invented`: `false`

Any deviation is a failure.

## How to run

From the repository root:

```sh
node specs/extensions/measurement-profile/fixtures/census-stress/run-census-stress.mjs
python3 specs/extensions/measurement-profile/fixtures/census-stress/run-census-stress.py
```

Both runners import the reference implementations (`check-fixtures.mjs`,
`draft-2/check-python.py`) **unmodified** and only add pre-registered
expectation assertions. The Python runner needs the same environment as the
draft-2 Python checker (Python 3.12, `cryptography`; tested with 50.0.0 and
51.0.0).

## Pins and provenance

| Item | Value |
| --- | --- |
| Population file (in this PR) | `specs/extensions/measurement-profile/fixtures/census-stress/population.json` |
| Population SHA-256 | `c70d4a92d61f01052190350d5ffd0602d27262d43191b30b7d568af64b6d5241` |
| Population size | 6,423 unique listing endpoint URLs (sorted; 6,423 records, 0 duplicates) |
| Upstream snapshot | `DSHCorrectover/mcp-registry-census` @ commit `49c42fd9f4f363e6a472b64622eea2e76487a18c` |
| Upstream batch files | `endpoints-t22full-b2.txt` … `b8.txt` (1,000+1,000+1,000+1,000+1,000+1,000+423 = 6,423), digests pinned in that repo's `MANIFEST.sha256` |
| Fetch harness | `tools/census_probe_py.py` @ same commit, SHA-256 `16cdfb435827af6ea894b497b4099f12bc91fa17321fac2eedcc2350a3dd9669` |
| Fetch harness commit | `49c42fd9f4f363e6a472b64622eea2e76487a18c` |
| Snapshot date (`as_of`) | 2026-12-04 |
| Signing key | `did:web:correctover.com#x402-census-stress-2026` (public half added to `fixtures/key-set.json`) |

Reconstruction: fetch the seven batch files at the pinned commit, concatenate,
strip empties, deduplicate (no-op), sort, serialise as a JSON array — the
result's SHA-256 equals the population pin above. The record's
`definition.population.uri` points at the in-repository copy; the reference
checker never dereferences URIs (§4), so verification is always recomputation
against the pinned digest.

## Second worked example of `{uri, sha256}` method pinning

See [method-pinning-example.md](method-pinning-example.md): the census fetch
harness itself is pinned `{uri, sha256}` from a different toolchain (Python
standard-library fetch pipeline) than draft-2's Node `observe-http.mjs`.

## Provenance and credit

Census collection and freezing: DSHCorrectover (Guigui Wang),
`github.com/DSHCorrectover/mcp-registry-census` (CI data-lock verify). The
record is signed with a dedicated Ed25519 key held by the same operator. This
fixture stresses profile behaviour; it does not measure any x402 server, and
no x402 server is contacted.
