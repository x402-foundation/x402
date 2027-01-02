# Authorization Evidence Extension

Pre-payment authorization evidence for agent-originated payments. Before a
payment is verified (or, on a route whose scheme verifies locally and skips
facilitator verification, right after that local verification and before
the payment is accepted), the resource server checks an operator-signed spend
mandate through an [External Verifier Contract v1](https://github.com/bolyra/bolyra/blob/main/spec/external-verifier-contract-v1.md)
(EVC) verifier and fails closed on every abnormal path: a funded, signed
payment can still be denied because the agent was never authorized to spend
that amount with that payee.

Boundary versus adjacent extensions: `sign-in-with-x` authenticates *who* the
caller is; `offer-receipt` proves *what the server committed and delivered*;
`authorization-evidence` proves *what the caller's agent was allowed to
spend, before execution*. The three compose.

The verifier is a pluggable subprocess speaking the EVC: one JSON request on
stdin, one fail-closed verdict on stdout. Any conformant implementation works
(the reference is `bolyra verify` from `@bolyra/cli`); this extension's host
boundary passes the contract's published host conformance suite
(`npx @bolyra/evc-conformance --host "<command>"`). EVC is an independent
third-party contract and is not part of x402.

## Replay state and shared storage

The extension records two kinds of nonce, through two hooks with different
shapes. A multi-instance server that keeps both in one durable store needs a
small adapter for each.

- **Challenge nonces** use `nonceStore` on the extension options:
  `reserve(nonces, retainUntilUnix)`. The extension calls it with the one
  challenge nonce a payment echoes and that challenge's expiry. Every
  deployment uses it; the bundled store is in-memory and per-process.
- **Verifier nonces** use `reserveNonces` on `createCommandVerifier`:
  `(entries: EvcNonceEntry[]) => boolean | Promise<boolean>`, where each
  entry is `{ issuer_key, nonce, retain_until }` with its own retention time.
  It is called only for a verifier in EVC host nonce mode, which returns
  `consume_nonces` on an allow. Without the callback such an allow is denied.
  A verifier that records nonces itself needs no callback.

Both must record atomically and return `false` when any nonce was already
present.

See the [documentation](../../../../../docs/extensions/authorization-evidence.mdx)
and [`specs/extensions/authorization_evidence.md`](../../../../../specs/extensions/authorization_evidence.md)
for the full protocol description.
