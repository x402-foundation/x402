# Method pinning worked example — census fetch harness (Python toolchain)

draft-2 §3 pins an acquisition method with `{uri, sha256}`. The draft's own
worked example pins `observe-http.mjs` from the Node toolchain. This is a
second worked example from a **different toolchain**: the fetch harness that
produced the census-stress population, written against the Python standard
library.

## The pin

| Member | Value |
| --- | --- |
| `uri` | `https://raw.githubusercontent.com/DSHCorrectover/mcp-registry-census/49c42fd9f4f363e6a472b64622eea2e76487a18c/tools/census_probe_py.py` |
| `sha256` | `16cdfb435827af6ea894b497b4099f12bc91fa17321fac2eedcc2350a3dd9669` |

## Why this is a method pin, not decoration

`census_probe_py.py` is the executable that performed the acquisition: it
issues the registry queries, applies the retry/timeout policy and writes the
endpoint records that became the frozen population. Anyone re-running the
census under the same method must execute these bytes. Pinning them means:

1. The acquisition policy (endpoints queried, request shape, failure
   handling) is reconstructable, not just described.
2. The `{uri, sha256}` pair is commit-anchored: the URI embeds the commit, so
   the bytes at that URI are immutable.
3. Verification is offline and independent: fetch the bytes, recompute
   SHA-256, compare. No trust in the URI host beyond transport integrity.

## Verification

```sh
curl -sL "https://raw.githubusercontent.com/DSHCorrectover/mcp-registry-census/49c42fd9f4f363e6a472b64622eea2e76487a18c/tools/census_probe_py.py" \
  | sha256sum
# expected: 16cdfb435827af6ea894b497b4099f12bc91fa17321fac2eedcc2350a3dd9669
```

(If the raw host is unreachable from your network, the same bytes are
available through the GitHub contents API at the same commit.)

## What this example does not claim

The pin establishes which bytes defined the method. It does not establish
that the operator executed those bytes at the recorded time, nor that the
resulting census is correct — those are covered by the census repo's own
reproducible CI verification (`tools/verify.py`, data-lock in
`MANIFEST.sha256`), which is the same separation draft-2 §4 draws between
record validity and evidence reconstruction.
