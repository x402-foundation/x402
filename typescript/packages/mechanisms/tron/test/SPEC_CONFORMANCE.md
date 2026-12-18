# TRON exact specification conformance

Normative baseline: the [merged TRON binding](../../../../../specs/schemes/exact/scheme_exact_tron.md) from [#2076](https://github.com/x402-foundation/x402/pull/2076), merge commit `3dd8de4bf1dee27ca0f3b326e72adef8ce0fefdb`. This matrix records implementation and verification coverage; it is not a formal proof or independent contract audit.

| Binding requirement | Implementation | Verification |
| --- | --- | --- |
| Canonical decimal CAIP-2; no accepted-term rewriting | `validation.ts`, `constants.ts` | `spec-2076.test.ts`, `conformance.test.ts` reject aliases and changed accepted networks |
| Omitted method means TIP-3009; only authorization flow | `validation.ts`, exact server | Explicit omission and unsupported method/flow tests; USDT price construction explicitly chooses Permit2 |
| Server-selected terms bind method, recipient, token and exact amount | `validation.ts`, `typedData.ts` | Accepted-term and signed-field mutations; verify/settle reason parity |
| Base58Check at public boundaries; exactly 20-byte signed addresses | `utils.ts`, `validation.ts` | Bad checksums/encodings rejected; raw emitters beginning with `41` preserved |
| Configured chain, Permit2 and proxy only | `constants.ts`, `typedData.ts` | Real network/domain signature tests and configured proxy/token/spender mismatch cases |
| TIP-3009 domain name/version and truncated chain id; Permit2 has no version | `typedData.ts` | Three-network real signatures, wrong chain/contract rejection; live token domain check |
| Real secp256k1 recovery without personal-message prefix | `adapters.ts` | Actual TIP-712 signatures and both live Nile methods |
| 65-byte r/s/v, low-s; wallet-only recovery-bit normalization | `utils.ts`, `validation.ts` | Invalid r/s ranges, recovery bits and high-s rejected before recovery |
| uint256 bounds and exact decimal values; bytes32 TIP nonce | `utils.ts`, `validation.ts` | Overflow, malformed nonce, negative/fractional integers; no Number arithmetic for expiry/budgets |
| Fresh unpredictable nonce; client expiry equals signing time plus completion budget | exact client | CSPRNG construction, exact large-budget expiry cases, fresh authorizations |
| Documented finite S, M >= 6 and maximum chain-time age | `time.ts`, README | Strict bounds, stale/future/nonfinite observations, slow-state-read checks |
| Distinct TIP/Permit2 lower/upper boundaries | `time.ts` | Strict TIP lower bound, inclusive Permit2 lower bound and exact expiry margins |
| Resource gate requires t + S + B + M; settlement uses B=0 | exact server and facilitator | Seller-budget failures, post-store timing gate and settlement remaining-window cases |
| Payer balance sufficient; Permit2 allowance goes to Permit2, not proxy | facilitator `checkState` | Independent balance/allowance failures and live prior-allowance payments |
| Token authorization/cancellation state or unordered Permit2 nonce bitmap | facilitator `checkState` | Consumed/cancelled state, bitmap word/bit tests, malformed and failed reads; live nonce consumption |
| Activated, capable submitting account; no blanket payee activation check | `adapters.ts` | Owner-weight/readiness tests, explicit resource policy and independent live submitter |
| Ordinary signing only; permission multisignatures outside binding | `adapters.ts` | Owner threshold/key-weight checks, permission-id rejection and actual prepared-transaction signature recovery |
| Simulation uses intended call and actual submitting address | `adapters.ts`, `typedData.ts` | Raw simulation-response tests, actual TVM invalid signature/expiry/high-s/replay rejects |
| Definite simulation failure always rejects; unavailable simulation is not success evidence | `adapters.ts`, facilitator verify | Explicit REVERT with missing result data rejected; unavailable transport still requires successful mandatory reads |
| Construct only configured token/proxy call and original exact args | `typedData.ts`, `adapters.ts` | Independent selector/calldata/value/owner/fee-limit checks and wallet-tampering rejection |
| Reverify signature, terms, time and state immediately before submission | facilitator settlement | Consumed nonce during preparation, slow-state reads and final prebroadcast failures |
| Retain signed transaction and locally derived protobuf SHA-256 txID before broadcast | `adapters.ts`, `settlement.ts` | Independent txID derivation, raw-data mismatch and durable publication ordering tests |
| Unknown identity after possible submission is an infrastructure recovery failure | facilitator settlement | Preparing/store failures throw outside normal response; no empty-ID pending outcome |
| No replacement transaction or duplicate resource after timeout/retry | facilitator settlement, server delivery store | Concurrent workers, bounded broadcast/receipt timeouts, original-ID retry and delivery-claim tests |
| Inclusion and explicit TVM success plus exact Transfer required | `receipt.ts` | Missing inclusion/result, failed execution, absent/wrong/duplicate/partial transfers and actual Nile balances |
| Strict emitter/topic/address/data byte lengths; no summation or extra prefix stripping | `receipt.ts` | Malformed words, optional display prefixes/case, duplicate and contradictory transfer tests |
| No facilitator token debit or recipient reversal | `receipt.ts`, facilitator verify | Unexpected submitter debit, rotated signer identity and payer/submitter overlap rejected before broadcast |
| Configured FullNode inclusion vs SolidityNode solidification | `adapters.ts`, settlement cache | Node-view assertions, confirmation-level cache upgrade and real SolidityNode receipts |
| Unresolved evidence returns pending with original lowercase 64-hex txID | facilitator reconcile | Receipt/transport/confirmation timeouts, normalized IDs and same-ID retries |
| Confirmed execution or complete transfer contradiction is terminal, retaining txID | `receipt.ts`, facilitator reconcile | Explicit execution failures, no transfer, incorrect amount and contradictory evidence tests |
| Stable verify/prebroadcast reasons; success omits failure reason | `validation.ts`, facilitator | Reason-code mutation matrix for both stages, unknown exception masking and existing success cases |

## Evidence levels and operator responsibilities

- Offline unit/crypto/concurrency tests run without RPC. Integration tests are explicitly opt-in.
- Both Permit2 and TIP-3009 have real Nile signing, submission, exact balance deltas and SolidityNode success evidence. The official e2e harness also runs separate HTTP client/resource/facilitator processes for both methods; all-networks examples have completed a real payment.
- These tests do not establish a Mainnet payment or certify all possible TRC-20 semantics. Only configured exact-safe tokens are supported. A token allowlist entry remains an operator assertion, not a token audit.
- Default clock policy is S=5, M=6, observation age <=30 seconds. Public Nile tests explicitly configure S=10; neither verification nor receipt polling refreshes signed expiry.
- Production requires operator-provided durable, atomic stores shared across workers. Memory implementations and single-process test fixtures do not prove production database durability. Operators must bound B for the actual business route and reconcile uncertain business effects/transactions before releasing any claims.
- Receipt confirmation policy is explicit and the original submitting identities remain attached to stored outcomes. Custom signers must satisfy the same network/transaction identity guarantees as the bundled adapter.

## Deployment and dependency checks (2026-12-08)

Read-only Nile and Shasta checks matched the merged specification's complete runtime SHA-256, each proxy's PERMIT2 binding and each Permit2 domain separator. Mainnet's public TronGrid endpoint returned HTTP 429 on both attempts; its fresh runtime check is **unverified**, not passed. This does not substitute for Mainnet transaction acceptance.

The workspace lockfiles resolve axios 1.20.0's compatible follow-redirects range to 1.16.3, which fixes the following three credential-disclosure advisories. This is a lockfile repair; consumers with existing lockfiles must refresh their transitive resolution to at least 1.16.2.

- [GHSA-q3jh-wrc6-jgq8](https://github.com/advisories/GHSA-q3jh-wrc6-jgq8): array-form headers bypass credential stripping.
- [GHSA-8r9p-f939-6h3c](https://github.com/advisories/GHSA-8r9p-f939-6h3c): sensitive-header names containing regex metacharacters bypass credential stripping.
- [GHSA-mrwp-f3q8-3g9p](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p): cross-realm sensitive-header arrays bypass credential stripping.

[GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) remains open: TronWeb 6.5.2 pins ethers 6.17.0, which pins ws 8.21.0; the patched ws range begins at 8.23.0. Neither parent has a newer compatible published release. A workspace override would only repair that workspace and would not propagate to independently installed package consumers, so it is not represented as a package fix. No clean dependency-audit claim is made.

The bundled adapter uses TronWeb's object-header HTTP provider and does not construct a WebSocketProvider; this narrows observed reachability but is not a security dismissal of these advisories or of application-supplied transports. Other existing monorepo audit findings are outside this mechanism change and remain unresolved.
