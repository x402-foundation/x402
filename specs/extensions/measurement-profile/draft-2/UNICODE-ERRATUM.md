# Reference checker correction: Unicode scalar values and exact counts

8 December 2026 — proposed implementation correction in the existing #4563 review. This does not change the x402 HTTP method, the historical fixture bytes, or the meaning of the draft-1 and draft-2 check tables.

## Independently reported defect

DSHCorrectover's [review](https://github.com/x402-foundation/x402/pull/4563#issuecomment-7473574722) and [pinned fixture pair](https://gist.github.com/DSHCorrectover/2587dda1577c4f3c0674c9c2da30a999/06d08ac95a24ff2809b0e010af9dd92d8c5b800c) identified a real divergence at head b76540bb5ff7b60c2504bab6ab63e0d7142f1a55. Both input records contain an escaped, unpaired UTF-16 surrogate in the population URI. Before this correction the Node implementation accepted the Node-signed/pinned fixture and rejected the other digest; Python raised UnicodeEncodeError on both. We reproduced those outcomes locally using the exact two supplied files:

| Fixture | SHA-256 |
| --- | --- |
| surrogate-uri-node-valid.json | 6836405b441531e55655f9f5e2d1d5541a141f2d2f1b2e034a2bd765377804f6 |
| surrogate-uri-python-digest.json | c5765fa8e6d0035a375d2956e6f11e411a375290fa72dd5905b4a42362bcc8b5 |

The issue is input-domain validation, not a SHA-256 collision. [RFC 8785 §3.2.2.2](https://www.rfc-editor.org/rfc/rfc8785.html#section-3.2.2.2) requires failure on invalid Unicode such as lone surrogates. [RFC 7493 §2.1](https://www.rfc-editor.org/rfc/rfc7493.html#section-2.1) also excludes Unicode noncharacters from I-JSON strings and property names. Both implementations now reject these before serialisation/digest/signature checks using the explicit reason invalid_unicode. Valid supplementary characters remain valid. No normalization is applied: canonically equivalent Unicode spellings remain distinct bytes. Counts are restricted to the nonnegative safe-integer domain to align JavaScript with the existing Python check; a large count is malformed, not rounded into another count.

## Reproduce

From this directory:

    node check-fixtures.mjs
    node check-fixtures.mjs --fixtures draft-2/fixtures
    node --test draft-2/observe-http.test.mjs
    node draft-2/replay.mjs
    node draft-2/cross-check.mjs
    node draft-2/unicode-cross-check.mjs

The last command exercises 16 record inputs and 7 direct canonicalization inputs, with a second Python implementation. To replay DSHCorrectover's exact inputs too, save both JSON files from the pinned gist in a separate directory and pass its path as the command's argument. The test checks both file hashes before using them. Both must now return invalid_unicode; the originals are not repinned or re-signed. The supplementary positive controls are signed with the public test keys, not production keys.

Original fixtures: 10/10 draft-1 and 8/8 draft-2; existing HTTP/evidence tests: 25/25; existing cross-language replay: 18 signed records and 17 HTTP observations agree. New cross-language checks: 18 record inputs (including two external inputs) and 7 direct serialization inputs agree. Local runs on Council-controlled infrastructure are not independent verification of the fix.

## Limits

This correction concerns the parsed measurement-record domain. It is not a general-purpose RFC 8785 library or full I-JSON parser audit. Raw invalid UTF-8, duplicate object names before parsing, generic number serialization outside the measurement schema, untrusted key-set construction, resource exhaustion, and live HTTP term parsing are separate boundaries. Remaining review items (complete check accounting, positive denominators, probe/terms-source semantics, permission basis, client versus seller idempotency) need separately versioned normative decisions and fixtures. No wallet, payment, delivery, settlement, or upstream acceptance is claimed.
