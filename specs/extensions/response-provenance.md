# Extension: `response-provenance`

## Summary

The `response-provenance` extension lets a paid response carry a hash that **anyone can re-derive
offline** — upgrading "you paid for this URL" into "and here is proof of what came back." A resource
server attaches `responseHash = sha256(jcs(fixedPoint))`, a SHA-256 over the RFC 8785 (JCS) canonical
form of the closed fixed point `{endpoint, inputs, result, method, dataVintage}`. A buyer, auditor,
or indexer re-derives it with any off-the-shelf JCS library: no key exchange, no callback to the
issuer, no resolver, no trust in any party.

Scope of the claim: the extension proves the response is **reproducible** always, and **unaltered**
when the hash is bound inside a signed receipt (a bare extension block on an unsigned response can be
stripped or forged in transit and re-hashed — see [Signed carriage](#signed-carriage) and
[Security considerations](#security-considerations)). It deliberately does **not** prove the response
is *correct* — correctness is established only by reproduction against published golden vectors.
Keeping those claims separate is the design's load-bearing rule.

Proposed and reviewed in [issue #3234](https://github.com/x402-foundation/x402/issues/3234) (see
[Status](#status-and-prior-art)). **This file is normative.** Where any external document — including
the upstream fixed-point specification this design derives from — diverges from this file, this file
governs for x402 purposes.

---

## Motivation

A settlement receipt binds `resourceUrl`, `payer`, `network`, and `txHash` — it proves payment
settled, not what the server returned. Today sellers fill that gap with incompatible private
spellings (EIP-712 body attestations, bespoke `record_hash` / `verdict_hash` members, "SHA-256
fingerprint" prose). One shared, re-derivable field lets every relying party check every seller
identically — and lets the evidence outlive the seller, since verification requires nothing from
them.

---

## The fixed point

The hashed object is exactly five members — a **closed set**:

| Member | Type | Meaning |
|---|---|---|
| `endpoint` | string | the resource path the buyer called, per [Endpoint spelling](#endpoint-spelling) (binds the *question*, not just the answer) |
| `inputs` | any JSON value | the request inputs, per the [request mapping](#request--inputs-mapping) |
| `result` | any JSON value | the substantive answer |
| `method` | string | human-readable statement of the computation performed |
| `dataVintage` | string | the vintage of the data the result was computed from |

All five members are REQUIRED and no other member is permitted in the hashed object. A verifier
always recomputes over the five members, so an issuer cannot shrink the fixed point (e.g. drop
`inputs`) and remain internally consistent.

The types are part of the rule set under both versions below. An `endpoint`, `method` or `dataVintage`
that is not a string (`"endpoint": 123`, `"method": {}`) MUST be refused before hashing: an issuer emits
no claim over it, and a verifier reports `unverifiable`. It is never converted to a string, and never
hashed as it stands.

`fixedPointVersion` names the frozen rule set and travels **beside** the hash, never inside it —
including the hash, or any value derived from it, inside the hashed octets is a self-reference cycle
and is prohibited. Two versions exist; both hash the same five members identically:

- **`GVP-FixedPoint/1`** — the base rule set, frozen; a different member set would be a new
  identifier.
- **`GVP-FixedPoint/2`** — identical hashing; additionally, `dataVintage` MUST be an ISO 8601
  calendar date at reduced precision, exactly one of `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` (regex
  `^[0-9]{4}(-[0-9]{2}(-[0-9]{2})?)?$` over the whole string, and a real Gregorian calendar date at the
  stated precision, in years `0001` to `9999`; `0000` is refused). Precision
  is significant — `"2026"`, `"2026-07"`, and `"2026-07-01"` are three different vintages and hash
  differently. No time component, no timezone. Under this grammar, lexical comparison equals
  chronological comparison. A `/2` verifier MUST reject a fixed point whose `dataVintage` does not
  match the grammar (outcome: `unverifiable`).

### Agreement semantics (normative)

This extension compares `inputs` and `result` as the JSON values declared, under RFC 8785, with **no
normalization of any kind**: no Unicode normalization, no case folding, no numeric coercion, no
timestamp or whitespace reformatting, no key aliasing. Two inputs that a human would call the same
question but that differ in shape (`"2026-07-01"` vs `"2026-07-01T00:00:00Z"`, `"Café"` in NFC vs NFD,
`42` vs `"42"`) are **two different questions** and hash differently; a re-derivation across them is
`contradicted`, not a silent match. `fixedPointVersion` is the record's declaration of this semantics:
every `GVP-FixedPoint/*` rule set is byte-exact after JCS (pinned-class), and a rule set that
normalized any field would be a new identifier, never a reinterpretation of an existing one. A
verifier MUST NOT normalize any member before canonicalizing; an implementation that does is
non-conformant even when its hashes happen to agree.

### Member carriage — where a verifier finds each member

An issuer emitting this extension MUST make every fixed-point member recoverable as follows:

| Member | Carriage |
|---|---|
| `endpoint` | the path of the request target exactly as the buyer sent it, per [Endpoint spelling](#endpoint-spelling) (path only; see [Security considerations](#security-considerations) for issuer scoping) — also RECOMMENDED as a top-level response-body member `endpoint` |
| `inputs` | derived from the request per the [request mapping](#request--inputs-mapping) |
| `result` | per `resultCarriage` (below): `"member"` (default) — REQUIRED top-level response-body member `result`; `"body"` — the response body object itself with its top-level `extensions` member removed |
| `method` | REQUIRED member `method` of the extension object |
| `dataVintage` | REQUIRED member `dataVintage` of the extension object |

Carrying `method` and `dataVintage` in the extension object (beside the hash, not inside the hashed
octets) is permitted and required precisely because the self-reference prohibition covers only the
hash and values derived from it — hashed members restated outside the hashed object are inputs to
re-derivation, not cycles.

#### `resultCarriage` — declaring where `result` lives

Existing REST APIs overwhelmingly put the answer's fields at the root of the response body; requiring
a `result` wrapper would force every such seller into a breaking change or a duplicated payload. The
extension object therefore declares how `result` is carried, with an OPTIONAL member
`resultCarriage` whose absence means `"member"`:

| `resultCarriage` | `result` is recovered as |
|---|---|
| `"member"` (default) | the value of the top-level response-body member `result`, which MUST be present |
| `"body"` | the response body as parsed, which MUST be a JSON object, with its top-level `extensions` member removed and **nothing else** removed, added, or reordered (order is immaterial under JCS). Any other top-level member — including one named `result` — is part of `result` like any other |

This is a **wire-recovery declaration**, not a mode flag: the fixed point, the closure rule, the hash
definition, and the single claim `responseHash` carries are unchanged, and the same fixed point
produces the same hash under either carriage (the [worked vector](#worked-vector-normative) is
reproduced by both examples in [Envelope](#envelope)). A verifier reads `resultCarriage` before
recovering `result`; an unrecognised value (`null` included: only an absent member means
`"member"`), `"member"` with no `result` member, or `"body"` on a non-object body is `unverifiable` (see [Verification outcomes](#verification-outcomes-normative)).
Under [signed carriage](#signed-carriage) a non-default `resultCarriage` SHOULD be inside the signed
payload for the same reason `fixedPointVersion` is.

`extensions` is a **reserved name** at the top level of the response body: it is the extension
envelope, never answer data. Under `"body"` the whole member is removed, so answer data placed there
would be missing from `result` with no error. A seller whose answer has a top-level field of that name
MUST carry the answer inside `result`, using `"member"`. Other extensions' blocks inside `extensions`
are outside the fixed point under either carriage, so `responseHash` says nothing about them.

*Informative.* Under `"body"`, the [closure rule](#issuer-requirements) and `dataVintage`
completeness apply to **every** top-level member of the body, seller metadata included: a
consultation timestamp, an age or a window computed at request time, a freshness phrase. Such a
member is a hidden input to `result`. A seller whose envelope carries one removes it from the
route, makes its input explicit, or uses `"member"`. This already follows from "nothing else
removed"; it is stated because a reviewer found three such members on a real catalogue of routes
that were closure-safe by handler code, and the next seller should not have to discover it.

### Endpoint spelling

`endpoint` is the path component of the request target **exactly as the buyer sent it**, byte for
byte: everything before the first `?`. There is no percent-decoding or re-encoding, no case folding, no
removal of dot segments, no merging of slashes, and no adding or dropping of a trailing slash. An
empty path is `/`, which is what HTTP requires a client to send for it
([RFC 9112 §3.2.1](https://www.rfc-editor.org/rfc/rfc9112#section-3.2.1)).

- **Which form.** In HTTP/1.1 this is the path of the request line, and a request target in absolute
  form (`GET https://host/path`) first loses its scheme and authority. In HTTP/2 and HTTP/3 it is the
  path of the `:path` pseudo-header field.
- **Client side.** What counts is what was sent. Many HTTP clients normalize a URL before sending it
  (resolving `/../`, encoding non-ASCII characters); the buyer uses the path after that step. After a
  redirect, it is the path of the request that this response answers.
- **Server side.** An issuer whose router or proxy rewrites, decodes or strips part of the path MUST
  recover the path as the buyer sent it, and MUST NOT attach the extension if it cannot.
- **Malformed targets.** A request target never contains a fragment, and contains only the bytes 0x21
  to 0x7E. One with any other byte, or with `#`, in its path or its query is **malformed**: an issuer
  MUST NOT attach the extension, and a verifier reports `unverifiable`. Someone who holds a URL rather
  than a request target removes the fragment first. A `%` in the path is never interpreted, so one not
  followed by two hex digits is not an error there, unlike in the query.

Endpoint examples (normative):

| Request target | `endpoint` |
|---|---|
| `/v1/echo-sum?a=2&b=3` | `/v1/echo-sum` |
| `/v1/echo%2Dsum` | `/v1/echo%2Dsum` |
| `/v1/%7Euser` | `/v1/%7Euser` |
| `/v1/~user` | `/v1/~user` |
| `/v1//echo-sum` | `/v1//echo-sum` |
| `/v1/echo-sum/` | `/v1/echo-sum/` |
| `https://api.example.com/v1/echo-sum` | `/v1/echo-sum` |
| `https://api.example.com` | `/` |

Each distinct `endpoint` in this table is a different question and hashes differently, even where a
server answers two of them the same way. The [worked vectors](#worked-vector-normative) include one
with `%2D`.

### Request → `inputs` mapping

Two honest implementations must not disagree on what `inputs` is. The normative default mapping:

- **Request with a JSON body** (typically POST/PUT): `inputs` is the parsed JSON body, as a JSON
  value. The body MUST be [I-JSON](https://www.rfc-editor.org/rfc/rfc7493) (see
  [Canonicalization](#canonicalization) and [Numbers](#numbers-i-json)). A query string on such a
  request is in neither `endpoint` nor `inputs`, so the [closure rule](#issuer-requirements) forbids a
  claim on a `result` that depends on it.
- **Request without a body** (typically GET): `inputs` is a JSON object built from the URL query
  string. The decode grammar is the `application/x-www-form-urlencoded` parser of the
  [WHATWG URL Standard](https://url.spec.whatwg.org/#urlencoded-parsing) (§5.1), applied to the
  query component of the request target (everything after the first `?`). In the words of that parser:
  the query splits on `&` and on nothing else (`;` is an ordinary character); an empty sequence
  between, before or after separators is **skipped** and yields no member; each remaining sequence
  splits on its first `=`, and the name before it may be empty (a sequence with no `=` is a name with
  the value `""`); `+` decodes to U+0020 before percent-decoding; names and values are percent-decoded
  to bytes and then decoded as UTF-8, keeping a leading U+FEFF.

  Two tightenings apply where that parser is lenient, and a query violating either is **malformed**: a
  `%` not followed by two hex digits MUST be rejected (the parser would pass it through literally), and
  a decoded byte sequence that is not valid UTF-8 MUST be rejected (the parser would substitute
  U+FFFD). Apart from these two, the cited standard governs over this paraphrase. An issuer MUST NOT
  attach the extension to a response to a malformed query (whether the route serves the request
  without the extension or refuses it is route policy); a verifier that encounters one reports
  **`unverifiable`**.

  The parser's list of pairs becomes a JSON object. **Values remain strings** (`"42"`, never `42` — no
  type coercion); a name occurring more than once maps to an array of its values in order of
  appearance; name order is irrelevant (JCS sorts). Names are plain strings: `a[b]` and `__proto__`
  are members of those names, with no nesting and no special meaning. An empty or absent query
  yields `{}`.

Query-string examples (normative):

| Query | `inputs` |
|---|---|
| `?q=a+b` | `{"q":"a b"}` |
| `?q=a%2Bb` | `{"q":"a+b"}` |
| `?q=a%20b` | `{"q":"a b"}` |
| `?flag` | `{"flag":""}` |
| `?a=1&a=2` | `{"a":["1","2"]}` |
| `?a=1&&b=2` | `{"a":"1","b":"2"}` |
| `?a=1&` | `{"a":"1"}` |
| `?` | `{}` |
| `?&` | `{}` |
| `?=1` | `{"":"1"}` |
| `?a=1;b=2` | `{"a":"1;b=2"}` |
| `?a=b=c` | `{"a":"b=c"}` |
| `?x=%ZZ` | malformed — no claim issued; `unverifiable` if one is present |
| `?x=%FF` | malformed — no claim issued; `unverifiable` if one is present |

A seller whose route needs a different mapping MUST use a JSON body instead. No other mapping is
conformant under this extension.

### Canonicalization

Canonical JSON **is [RFC 8785 (JCS)](https://www.rfc-editor.org/rfc/rfc8785)**. This extension
defines no bespoke serialization. Implementations use any verified JCS library (RFC 8785 Appendix G
lists several). Four additional restrictions apply, and a fixed point violating any of them is
**`unverifiable`** (see [Verification outcomes](#verification-outcomes-normative)):

1. **Non-finite numbers** (NaN, ±Infinity) MUST be rejected, including a literal that overflows to
   one (`1e400`).
2. **Object member names MUST be unique**, compared after unescaping (`"a"` and `"\u0061"` are the same
   name).
3. **Strings and member names MUST NOT contain an unpaired surrogate**, escaped (`"\ud800"`) or not.
   I-JSON forbids it ([RFC 7493 §2.1](https://www.rfc-editor.org/rfc/rfc7493#section-2.1)), and common
   parsers disagree about it: some keep it, some fail on it later, some substitute U+FFFD. A surrogate
   pair is an ordinary character.
4. **Nesting depth** MUST NOT exceed 100: no value in the fixed point may be enclosed by more than 100
   arrays and objects (the fixed-point object itself is enclosed by none, so its members are enclosed
   by one). A verifier MUST NOT reject a fixed point for depth when it is within that bound.

**Checked while parsing.** A JSON request or response body MUST be UTF-8 with no byte order mark. That
rule and restrictions 1 to 3 are duties of the **parse step**: many parsers accept `NaN`, keep only the
last of two equal names, or replace what they cannot decode, and nothing in the parsed value shows it
afterwards. A verifier that reads JSON text MUST check them on that text, over the whole request body
and, when the extension member is present, the whole response body, not only the part that enters the
fixed point; a violation is `unverifiable`. A verifier that is given only parsed values cannot run these
checks and SHOULD say so in its report. An issuer MUST NOT emit a claim over a value that breaks a
restriction, and SHOULD run the same checks on the text of a JSON request body.

I-JSON also forbids Unicode noncharacters such as U+FFFF. An issuer MUST NOT emit a claim over a value
containing one. They encode the same way everywhere, so a verifier hashes them as they are and does
not reject them.

### Numbers (I-JSON)

RFC 8785 serializes numbers per IEEE-754 double precision. Fixed-point values MUST conform to
I-JSON ([RFC 7493](https://www.rfc-editor.org/rfc/rfc7493)): integers outside the exact-double range
(beyond ±2^53−1) — raw wei-denominated values being the obvious case in this ecosystem — MUST be
carried as strings, not JSON numbers, or precision is silently lost at the parse step the whole
design depends on. This is a duty of whoever writes the number: a verifier that meets such an integer
serializes the double it parses to, as RFC 8785 does, and does not reject the fixed point for it.

### Worked vector (normative)

A conforming implementation MUST reproduce this vector byte-for-byte. Fixed point:

```json
{
  "endpoint": "/v1/echo-sum",
  "inputs": { "a": 2, "b": 3 },
  "result": { "sum": 5 },
  "method": "sum = a + b, integer addition",
  "dataVintage": "2026-07"
}
```

JCS canonical form (134 bytes, one line):

```
{"dataVintage":"2026-07","endpoint":"/v1/echo-sum","inputs":{"a":2,"b":3},"method":"sum = a + b, integer addition","result":{"sum":5}}
```

`responseHash`:

```
sha256:81ea1f2227fd9df5b868954e6d26d091810352f148dade483b260844788ede03
```

**Second vector, endpoint spelling.** The same fixed point, with `endpoint` changed to
`"/v1/echo%2Dsum"`, has a JCS form of 136 bytes and this `responseHash`. An implementation that decodes
the path gets the first hash instead, and is non-conformant:

```
sha256:07711fc51429a9adc29f968e2a49389c4e7efe48f508a747678674b9e298498a
```

---

## Envelope

On a paid response body:

```json
{
  "result": { "sum": 5 },
  "extensions": {
    "response-provenance": {
      "responseHash": "sha256:81ea1f2227fd9df5b868954e6d26d091810352f148dade483b260844788ede03",
      "fixedPointVersion": "GVP-FixedPoint/2",
      "method": "sum = a + b, integer addition",
      "dataVintage": "2026-07",
      "spec": "https://github.com/SolomonisBlack/golden-vector-provenance"
    }
  }
}
```

- `responseHash` (REQUIRED): `"sha256:" + lowercase-hex` SHA-256 of the JCS bytes of the fixed point.
- `fixedPointVersion` (REQUIRED): `"GVP-FixedPoint/1"` or `"GVP-FixedPoint/2"`.
- `method` (REQUIRED), `dataVintage` (REQUIRED): the fixed-point members, restated for carriage.
- `resultCarriage` (OPTIONAL, default `"member"`): where `result` lives, per
  [`resultCarriage`](#resultcarriage--declaring-where-result-lives).
- `spec` (OPTIONAL): URL of the upstream fixed-point specification (informative; this file governs).

The same claim on an existing root-level API, without wrapping or duplicating the answer:

```json
{
  "sum": 5,
  "extensions": {
    "response-provenance": {
      "responseHash": "sha256:81ea1f2227fd9df5b868954e6d26d091810352f148dade483b260844788ede03",
      "fixedPointVersion": "GVP-FixedPoint/2",
      "resultCarriage": "body",
      "method": "sum = a + b, integer addition",
      "dataVintage": "2026-07"
    }
  }
}
```

Under `"body"`, `result` is `{ "sum": 5 }` (the body with `extensions` removed), so the fixed point
and the hash are identical to the first example and to the worked vector.

Because the hash is computed over the canonical form of the parsed JSON value, transport-layer
transformations (gzip, brotli, chunking, insignificant whitespace) do not affect it. The party that
**produces the result** computes the hash; an intermediary that did not produce the bytes cannot
honestly attest them.

### Signed carriage

When the seller also emits a signed receipt, the signed payload SHOULD include **both**
`responseHash` **and** `fixedPointVersion`, and `resultCarriage` whenever it is non-default. x402's
own signed receipt, the [`offer-receipt`](./extension-offer-and-receipt.md) extension, defines a
version-1 receipt payload with a fixed set of fields, none of them these members, so carrying them
there needs a later receipt payload version. Signing only the hash leaves the version rewritable: an
intermediary that alters `result` could also rewrite `fixedPointVersion` to an unimplemented value,
steering the verification outcome from `contradicted` to `unverifiable` — choosing which negative
state its tampering produces. An unsigned `resultCarriage` is rewritable the same way (flipping
`"body"` to `"member"` on a root-level body yields `unverifiable` instead of `contradicted`).

The same reasoning applies one layer up, to how the signature itself is checked. Whatever signature
format carries the provenance members, a verifier MUST take the **algorithm from the resolved key,
never from the receipt** (RFC 8725 §3.1). For `offer-receipt` that means the algorithm of the key that
`kid` resolves to (see [The key's algorithm](#the-keys-algorithm)), with the JWS `alg` header required
to match it. A verifier MUST also resolve the key from context it already holds, meaning the origin it
paid (for `offer-receipt`, the `did:web` document or other binding for the `resourceUrl` domain), never
from a receipt field. Every field is unauthenticated until the signature checks, so a `did:web` `kid` whose domain is not the
`resourceUrl` domain is `contradicted`, not something to go and fetch. The outcome then splits so that
a rewritten `kid`, `alg` or key cannot let an intermediary choose `unverifiable`. The `kid` and `alg`
outcomes below apply to JWS receipts. An EIP-712 receipt has neither member, and how its signer is
bound to the paid origin is left to the later receipt payload version noted above:

- **`unverifiable`**: the paid origin's key list (or DID document) cannot be fetched and no kept key
  covers the `kid`; or the resolved key does not determine an algorithm; or its algorithm is one the
  verifier does not implement and the signed `alg` matches it.
- **`contradicted`**: the key list, as read under [Looking up a `kid`](#looking-up-a-kid), does not
  contain `kid`, and no kept key holds it; or the published key's own `alg` does not fit its key
  material; or the signed `alg` differs from the key's algorithm, including an unknown string, whether
  or not the verifier implements either; or a `did:web` `kid` names a domain other than the
  `resourceUrl` domain; or the signature does not verify.

A post-quantum signature (ML-DSA-65: 3,309 bytes) does not fit a header-carried `PAYMENT-RESPONSE` once
encoded; such receipts SHOULD travel in the body or as a detached receipt object, with the key by
`kid`.

#### Looking up a `kid`

A `kid` missing from the published list is a contradiction, not a lookup failure, because an issuer
signing under this extension MUST keep every key it has signed with resolvable for the life of its
receipts (Issuer requirement 4); it cannot legitimately sign under a key missing from its own published
list. Without a bound on refetching, though, an intermediary injecting random `kid` values could force
a key fetch per response. Fetches MUST therefore be coalesced per origin and SHOULD be gated by a
minimum **freshness floor** (RECOMMENDED: 60 seconds). For a `kid` that no kept key holds, the first
rule below that applies decides:

1. **The cached list contains `kid`**: use that key. No fetch is needed.
2. **The last successful fetch is inside the floor**: the cached list is the fresh read. It lacks
   `kid`, so the outcome is `contradicted`, with no refetch.
3. **The last attempt failed and is inside the floor**: `unverifiable`, with no new attempt.
4. **Otherwise** (nothing fetched yet, or the floor has passed): make one fetch, conditional
   (`If-None-Match`) where supported. If it succeeds, a `304` included, the floor restarts from it, and
   the list it returns or confirms decides: with `kid`, use that key; without, `contradicted`. If it
   fails, `unverifiable`, even when an older cached list lacks `kid`. A response that is not a readable
   key list is a failed fetch.

A verifier that applies no floor always reaches rule 4 when rule 1 does not apply. Because of rule 2, an
issuer SHOULD publish a new key at least 60 seconds before it first signs with it.

#### The key's algorithm

`alg` is OPTIONAL in a JWK ([RFC 7517 §4.4](https://www.rfc-editor.org/rfc/rfc7517#section-4.4)), so a
legitimate `did:web` document can publish a key without one. The key's algorithm is:

1. the JWK's `alg`, when present. It MUST fit the key material: an `alg` that cannot be used with that
   `kty` and `crv` (`EdDSA` on a P-256 key) is `contradicted`, because the origin's own published key
   contradicts itself;
2. otherwise the algorithm its key type determines: OKP with `Ed25519` is `EdDSA`; EC with `P-256` is
   `ES256`, with `secp256k1` is `ES256K`, with `P-384` is `ES384`, with `P-521` is `ES512`. A key
   published in another encoding, such as `publicKeyMultibase`, is treated by its key type in the same
   way;
3. otherwise not determined (an RSA key with no `alg`, for example), and the outcome is
   `unverifiable`. A verifier MUST NOT fill the gap from the receipt's `alg`.

[RFC 9864](https://www.rfc-editor.org/rfc/rfc9864) deprecates the name `EdDSA` and registers `Ed25519`
for the same signatures. For an Ed25519 key a verifier MUST treat the two names as the same algorithm,
in the JWK and in the receipt.

#### Kept keys

A published binding never changes (Issuer requirement 4), so a verifier MAY keep the keys it has
resolved from an origin, first binding per `kid` winning, and keep using them after the origin stops
resolving (last-known-good). A kept key proves presence, never absence. While the origin is
unreachable, a `kid` the verifier holds is evaluated against the kept key; any other `kid` stays
`unverifiable`. A fetched binding that drops or rebinds a kept `kid` breaks Issuer requirement 4: the
kept key governs that `kid`, and the verifier MUST report the discontinuity, which shows that two
fetches disagree, not which one was honest. A result that rests on a kept key MUST be reported with the
time that key was last confirmed by a fetch. Kept keys are the verifier's own state, built only from
its own fetches from the paid origin. Without them, an origin that stops resolving leaves its signed
receipts `unverifiable`, and one that changes hands and publishes different keys leaves them
`contradicted`; re-deriving `responseHash` never depended on the origin and keeps working.

#### Scope of these rules

None of this touches the hash: `responseHash`, the fixed point and the worked vectors are unchanged.
The rules in this section are self-contained and do not depend on any upstream artifact.
*Informative.* The upstream project implements them for its own signed payload as `GVP-Attestation/3`,
with outcome-vector sets covering the key-list, `kid` and `alg` mismatch cases above
(`vectors/attestation-outcomes.json`) and kept keys (`vectors/attestation-kept.json`). Its keys are not
JWKs, so those files do not cover deriving an algorithm from `kty` and `crv`. They are at the git tag
`v0.15.0` (commit `68fed289327a3d708b915a8bd35b7a3c132235db`), not in the [conformance
pin](#conformance), so they are useful test material but not part of conformance.

---

## Issuer requirements

1. **Closure (normative).** An issuer MUST NOT emit a `responseHash` for a response whose `result`
   depends on any input not present in the fixed point. Cached model-derived answers, live-merge
   feeds, and routes with unenumerable sources MUST emit nothing rather than a hash that cannot be
   re-derived. Emitting no claim is the *compliant* output for such routes.
2. **`dataVintage` completeness (normative).** `dataVintage` MUST characterise **all** sources that
   contributed to `result`. Where contributing sources carry different vintages, the value MUST be
   the **oldest**, stated at its own precision. A seller who cannot enumerate the contributing
   sources MUST NOT emit a `responseHash` at all — an unenumerable source is a hidden input, and the
   closure rule already forbids issuing over one.
3. **No mode flags.** `responseHash` carries exactly one claim: re-derivable by anyone. An
   integrity-only claim for non-re-derivable content (e.g. "unaltered relative to what the issuer
   stored") is a different claim and MUST NOT be emitted under this field name.
4. **Keys stay resolvable (normative, signed carriage).** An issuer that signs the provenance members
   MUST keep every key it has signed with resolvable from the paid origin for the life of its receipts,
   including after rotation, and a `kid`, once published, MUST stay bound to the same key and
   algorithm. A binding that reflects only current keys (e.g. a `did:web` document that drops a
   rotated-out key) is not sufficient on its own. [Signed carriage](#signed-carriage) reports a
   `kid` missing from the published keys, and not kept, as `contradicted` and depends on this rule.

---

## Verification outcomes (normative)

Evaluating a response against this extension terminates in exactly one of **four** states.
Implementations MUST report which state obtained and MUST NOT collapse them:

1. **`verified`** — the member is present and the hash re-derives byte-for-byte. `verified` means
   *re-derives*, never *correct*.
2. **`no_claim`** — the extension member is absent. This is NOT a failure state and MUST NOT be
   scored as one: under the closure rule, absence is sometimes the *required* output. Treating
   absence as a defect pressures sellers of non-closed routes to emit hashes nobody can re-derive —
   manufacturing the false confidence this extension exists to remove.
   A response body that is not JSON at all carries no member. Where duplicate names leave the member
   in only one of two equal-named objects, it is present, and the outcome is `unverifiable`.
3. **`unverifiable`** — the member is present but cannot be evaluated: unparseable, wrong shape (a
   fixed-point member of the [wrong type](#the-fixed-point), or a `responseHash` that is not a string),
   a `fixedPointVersion` the verifier does not implement, a `/2` `dataVintage` failing the grammar, a
   request or response that fails the [canonicalization](#canonicalization) restrictions or parse
   checks (non-finite numbers, duplicate member names, unpaired surrogates, depth over 100, bytes that
   are not UTF-8), a malformed [request target](#endpoint-spelling), a body-less request whose query
   string is malformed under the [decode grammar](#request--inputs-mapping), or a `result` that cannot
   be recovered under the declared [`resultCarriage`](#resultcarriage--declaring-where-result-lives)
   (unrecognised value, `"member"` with no `result` member, `"body"` on a non-object body). Under
   [signed carriage](#signed-carriage), also: the paid origin's key list cannot be fetched and no kept
   key covers the `kid`, or the resolved key's algorithm is undetermined or is one the verifier does
   not implement.
4. **`contradicted`** — re-derivation ran and the hash does not match (compared as strings, so a
   `responseHash` in uppercase or cut short does not match). This finding is a
   **three-branch disjunction**: *the artifact was altered, or it was issued in violation of the
   closure rule, or the verifier's own implementation is defective on this input.* Before reporting
   it, a verifier MUST have reproduced the published conformance vectors (including this file's
   worked vector) with its own implementation. Self-proof shrinks the third branch but cannot
   eliminate it — vectors do not cover every input — so reports SHOULD state vector coverage and
   SHOULD NOT attribute a branch they cannot see. Under [signed carriage](#signed-carriage), a
   signature that fails the key-first rules there is also `contradicted`; that finding is about the
   signature, not the re-derivation, and reports SHOULD say which.

What a relying application **does** with a terminal state — complete, withhold, reconcile, dispute —
is caller policy, owned above this extension. The extension's contract ends at naming the state
precisely.

### Verifier roles

- A **requesting verifier** (the buyer re-checking its own paid response) MUST recompute over the
  `endpoint` and `inputs` it actually sent, never over a server echo.
- A **non-requesting verifier** (auditor, indexer, dispute desk) holds only recorded artifacts. It
  verifies over the `endpoint` and `inputs` **as recorded**, and MUST disclose that in its scope limit
  (e.g. "the artifact and inputs as given to us; we did not observe the original request"). Recorded
  inputs bind the verdict to a *claimed* question, not a witnessed one — that residual is inherent to
  the role, not a defect in the verdict.

### Consumable external verdicts

Local re-verification is the trust model: the check is one JCS pass and one SHA-256 over bytes the
relying party already holds, fully offline. A third-party verifier's `verified`, consumed without
re-running, replaces that model with trust in the verifier. Negative verdicts (`contradicted`,
`unverifiable`) are safe to consume conservatively; a consumed `verified` is a deliberate trust
shift. A verifier that publishes verdicts for consumption by others MUST:

1. **Be vector-proven and versioned** — publish its reproduction of the conformance vectors; each
   verdict cites verifier version and vector-set version.
2. **Bind the artifact, not a description.** For member-present outcomes (`verified`,
   `unverifiable`, `contradicted`): the verdict embeds the exact `responseHash` and
   `fixedPointVersion` evaluated. For `no_claim`, where no hash exists to bind: the verdict embeds the
   [`no_claim` binding](#the-no_claim-binding), so the absence claim is still about one specific
   artifact.
3. **Be auditable by the mechanism it reports on** — verdict documents are signed under a pinned,
   published key and carry their own fixed point and `responseHash`.
4. **Use the bounded vocabulary** — the four outcomes above, with the disjunction and scope-limit
   duties of the `contradicted` state and the role disclosure of [Verifier roles](#verifier-roles).

#### The `no_claim` binding

The binding is `"sha256:" + lowercase-hex` SHA-256 of the JCS form of exactly this object:

| Member | Value |
|---|---|
| `bindingVersion` | the string `"1"` |
| `endpoint` | the request's `endpoint`, per [Endpoint spelling](#endpoint-spelling) |
| `inputs` | the request's `inputs`, per the [request mapping](#request--inputs-mapping) |
| `response` | the **whole** parsed response body, including its `extensions` member if it has one |

If the response body is not JSON, or cannot be used as `response` because its text fails the
[canonicalization](#canonicalization) parse checks or the object above would be nested deeper than 100,
the member `response` is replaced by `responseBytes`: `"sha256:" + lowercase-hex` SHA-256 of the body's
bytes after any content coding (gzip, brotli) is removed. Exactly one of the two is present. If
`endpoint` or `inputs` cannot be formed (a malformed target, query or request body), there is no
binding, and the verifier MUST NOT publish the verdict. The object is not a fixed point and can never
be mistaken for one: a fixed point has no `bindingVersion`.

Vector (normative): `GET /v1/echo-sum?a=2&b=3` answered with `{"sum":5}` and no claim. JCS form (96
bytes), then the binding:

```
{"bindingVersion":"1","endpoint":"/v1/echo-sum","inputs":{"a":"2","b":"3"},"response":{"sum":5}}
```

```
sha256:d27253dc95581d4da7222ee1c179e318c1c4663187a095d65c40b575a364ca8d
```

The same request answered with the eight bytes `not json` has, in place of `response`, a
`responseBytes` of `"sha256:7ccfa1fbf3940e6f0c0375d87c0f9235a50514e14cb427bdfaf5077987b26ccf"`,
and the binding:

```
sha256:ecebcee9a2d29613d3fb6528ff1280f92ed073864ef5ee3e485cdb75141decb2
```

---

## Companion encodings (informative)

- **`responseArtifactId` (DID).** The generative method `did:artifact` (OMA3; listed in the W3C DID
  Extensions registry — the method spec itself is an unofficial draft) canonicalizes JSON artifacts
  with the same RFC 8785 and hashes with SHA-256: the CIDv1 multihash inside such a DID carries the
  byte-identical digest, verified concretely in the proposal thread. A `responseArtifactId` MAY sit
  beside `responseHash` as an optional companion; because the method is generative, any party can
  mint it from the fixed point after the fact. It is an encoding of the same primitive, not a new
  one.
- **Byte-exact attestation.** JCS re-derivation binds the parsed JSON *value* across heterogeneous
  runtimes. Sellers who need wire-level attestation of the exact bytes served (raw binary, payloads
  with non-canonical number spellings) may emit a raw-byte signature alongside `responseHash` as a
  complementary — and different — claim. Where the served text equals the ES6 serialization of the
  parsed value, the two claims agree on the payload's formatting; their scopes remain distinct — a
  raw-byte signature binds the served body, while `responseHash` binds the five-member fixed point,
  including `endpoint` and `inputs`, which the body may not contain.

---

## Conformance

This file is self-sufficient for implementation: the fixed-point definition, member carriage,
request mapping, canonicalization restrictions, `/2` grammar, and a complete worked vector are
normative above, as is a second vector for endpoint spelling. The upstream project
[golden-vector-provenance](https://github.com/SolomonisBlack/golden-vector-provenance) provides
additional conformance vectors, JSON Schema, JS + Python reference implementations, and a
byte-equivalence gate against an independent RFC 8785 implementation — pinned exactly:

- Release **v0.7.0**, tag commit `91c12c101a30a2cfa8eb756fc83fa20130677d88`; normative spec file
  `spec/gvp-0.2.md` at that commit, SHA-256
  `c48f3272ad2a39d15c70ec2eaa0f40fae20d4c0241ef4353943b2da133301551` (28,426 raw bytes as
  published, LF line endings — hash the blob as served, not a checkout that may have rewritten line
  endings).

On any divergence between that project and this file, **this file governs** for x402 purposes. One is
known: the reference code at that pin predates this file's type and unpaired-surrogate rules, and hashes
a non-string `endpoint` or an unpaired surrogate instead of refusing it. No published vector at the pin
depends on that.

## Security considerations

- The hash binds the **question and the answer** (`endpoint` + `inputs` are required members), so
  *within a single issuer's namespace* a response cannot be replayed as the answer to a different
  question without changing the hash. `endpoint` is a path and does not bind the origin: identical
  path + inputs served by two different hosts re-derive identically. Cross-issuer identity is bound
  at the signature layer — the signed receipt names the issuer — not by the hash alone.
- The extension is payment-rail-agnostic and adds no network surface to re-derivation: it is
  offline, so there is no resolver, callback, or fetch to attack. The only fetch is under signed
  carriage: the signer's key list, from the origin the verifier paid, coalesced and floored as
  [Signed carriage](#signed-carriage) requires.
- A bare (unsigned) response's extension block can be stripped, or altered and **re-hashed** — a
  forger who changes `result` can recompute a consistent `responseHash`. The unaltered claim
  therefore holds only under signed carriage, with `fixedPointVersion` inside the signed payload
  (see [Signed carriage](#signed-carriage)).
- The hash proves nothing about correctness. Sellers remain able to compute wrong answers
  reproducibly; golden vectors and reproduction are the correctness mechanism, and consumers MUST
  NOT present `verified` as an accuracy claim.

## Status and prior art

Shaped by public review on [#3234](https://github.com/x402-foundation/x402/issues/3234) (opened
2026-08-09; reviewed there through 2026-10-21, and on the pull request since). Adoption and implementation evidence — independent vector
reproductions, a production conformance consumer, sellers evaluating pending this text — is
maintained with dates and links in the PR body and the thread rather than in this file, where it
would rot. **Affiliation disclosure:** the live reference issuer (x402toll.com) and the upstream
conformance repository are operated by this extension's author.

Reviewer-driven normative rules in this text credit: **whawk46** (standalone-vs-receipt layering,
JCS cross-check; key-first dispatch and the bounded key-list refetch in Signed carriage),
**0xsims / TenPrint** (`alg` under the signature; the post-quantum carriage sizes), **giskard09** (anchored preimages; the never-collapse failure-mode discipline; the dead-origin
case behind kept keys),
**kopko13 / Sirenic** (`dataVintage` completeness — "a freshness field naming three of four sources
reads as complete"; the two-claims/no-flag resolution —
[sirenic-eu/sirenic-examples#2](https://github.com/sirenic-eu/sirenic-examples/issues/2)),
**cv-scvd / SCVD** (production verdict shape: finding-not-policy, the mismatch disjunction),
**0rkz / PayPerByte** (byte-exact attestation as a distinct complementary claim; the
implementability review that produced the carriage, request-mapping, I-JSON, four-state, role-split,
and authority rules in this revision), **minia2auk** (endpoint spelling, the full query grammar, member
types and parse-time checks, the `kid` lookup order, the key's algorithm, and the `no_claim` binding),
**alftom / OMA3** (`did:artifact` companion encoding),
**postdvk** (the terminal-states question the outcomes section answers).
