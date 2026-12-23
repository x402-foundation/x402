# Go payout manifest verifier

Offline conformance tool for [#4574](https://github.com/x402-foundation/x402/issues/4574), implementing the signed payout manifest proposal in [#4564](https://github.com/x402-foundation/x402/issues/4564). This is experimental tooling for specification review, not an approved SDK extension or a payment authorization policy.

## Run

Requires Go 1.26.10 or newer. From this directory:

```sh
go mod download
go run .
```

The runner checks all 41 v1.3.0 vectors, including each verdict and client-state transition in the three-step case. It prints every case and exits with `0` for a complete pass, `1` for a conformance failure, or `2` for invalid arguments or fixtures. No cases are skipped, including ML-DSA-65.

The verifier also passes all 79 cases in the proposed v1.4.0 suite at `f80b4f1` (SHA-256 `efcd371f8ece325496a8818c7e68e8b9043b283067f49163b71e759dbf238008`). That candidate is not yet released, so the bundled fixture remains v1.3.0.

To check another compatible suite:

```sh
go run . -vectors /path/to/manifest-vectors.json
```

After dependencies and the Go toolchain are installed, verification and tests use only local inputs. They perform no DNS resolution, HTTP requests, RPC calls, or payments.

## Scope and behavior

`internal/manifest.Verify` takes the resource/payment tuple, manifest text, joined DNS TXT records, client state, and an optional already-verified `payout_proof_4524` result. It returns the full verdict and a new state. It does not modify any input.

- `binding` and `rollback` remain separate, alongside the summary outcome, reasons, and freshness.
- Signature verification precedes floor comparison. Missing keys cannot authenticate a sequence, advance state, or create a rollback refusal.
- A valid manifest that passes all floors advances `highest_seen`, including a cold result, an exclusion, or an incomplete listing. Failed checks preserve the prior state.
- State is scoped to one resource origin. A caller must store the returned state and serialize updates for that origin; this tool does not provide a persistence backend.
- Plain #4524 proof verification is supplied by the caller. `wallet_sig` is covered by the manifest signature but is not separately verified by this tool.
- A #4524 mismatch remains a mismatch even if the manifest verifies or refuses. This follows the proposed combination rule in #4564; local regression tests cover it pending published vectors.
- Unknown members remain in the signed canonical form. Ed25519 uses `crypto/ed25519`; ML-DSA-65 uses CIRCL with an empty context. No cryptographic primitives are implemented here.

The parser rejects invalid UTF-8, lone surrogates, duplicate JSON names, and non-integer number tokens before signature verification. It follows the reference verifiers' nonnegative safe-integer policy throughout the document and the Node verifier's 32-level nesting bound. Manifest bodies are limited to 65,536 bytes.

Beyond the published fixtures, tests enforce exact asset equality as specified, full EVM-address comparison, case-sensitive addresses on other networks, strict unpadded base64url, unambiguous DNS fields, CAIP-19 asset syntax, and valid UTC timestamps. These checks intentionally do not inherit permissive parsing or blanket asset case-folding from another verifier. Resource URLs must use an ASCII host (IDNA ASCII form for international domains).

## Tests

```sh
go test ./... -coverprofile coverage.out
go test -race ./...
go test -tags=purego ./...
go vet ./...
go build ./...
go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@v2.15.0 run --config ../../go/.golangci.yml ./...
go test ./internal/manifest -run '^$' -fuzz '^FuzzStrictJSON$' -fuzztime=30s
go test ./internal/manifest -run '^$' -fuzz '^FuzzVerifyDoesNotTrustUnauthenticatedState$' -fuzztime=30s
```

The race detector requires a compatible 64-bit C compiler on Windows.

The mutation test compiles three isolated source copies with deliberately broken logic. It requires the exact four failing case IDs for each mutation: `collapse-rollback`, `missing-key-as-min0`, and `unverified-record-accuses`. The production verifier has no sabotage flags. Temporary builds disable network dependency resolution and use the test process's Go toolchain.

The separate module keeps the experimental verifier and its crypto dependency out of the production SDK. Integration into an SDK follows specification approval.

## Fixture provenance

`testdata/manifest-vectors.json` is copied byte-for-byte from:

- Repository: [johnInarti/x402-payto-manifest-vectors](https://github.com/johnInarti/x402-payto-manifest-vectors)
- Release: [v1.3.0](https://github.com/johnInarti/x402-payto-manifest-vectors/releases/tag/v1.3.0)
- Commit: `538436b3574a337161a4a791a5c6c0e5af301f68`
- Profile: [PROPOSAL.md at that commit](https://github.com/johnInarti/x402-payto-manifest-vectors/blob/538436b3574a337161a4a791a5c6c0e5af301f68/PROPOSAL.md)
- SHA-256: `5f33a7c6a88225701fb8bc46c0ac3c680fec4b75aee2dfefc81858a961fa3522`
- License: Apache-2.0, reproduced in `testdata/LICENSE`.

All fixture keys are public test keys. The test suite pins the digest and count; `.gitattributes` prevents Git from rewriting the fixture's line endings. The Go verifier consumes the fixtures directly and does not invoke the Node or Python implementations.
