# Extension: `payout-proof`

## Summary

The `payout-proof` extension lets a seller prove that the addresses it quotes in `accepts[].payTo` belong to
the domain serving the resource, so a client can check before it pays. The proof lives where an attacker who
controls only the HTTP response can't change it: a DNS TXT record on the seller's domain, optionally signed by
the payout wallet itself.

Nothing in core x402 ties `payTo` to whoever runs the endpoint. If the server, its deployment, a proxy in front
of it, or a catalog listing is compromised or wrong, clients pay a stranger, and the payment is final. With a
payout proof published, a hijacked endpoint can no longer silently redirect payments: the quoted address won't
be in the domain's record.

The extension is opt-in for sellers and for clients. It needs no change to the payment flow, no registry and no
transaction. A seller that publishes nothing is unaffected, and an absent proof is never a verdict against it.

---

## Proof locations

### DNS (primary)

One TXT record per payout address at `_x402-payto.<domain>`:

```
_x402-payto.example.com.  300  IN  TXT  "v=x402payto1; a=0x1234567890AbcdEF1234567890aBcdef12345678; d=2026-11-19; s=0x62d8…1c"
```

| Field | Required | Meaning |
|---|---|---|
| `v` | yes | `x402payto1`. Records with any other value MUST be ignored. |
| `a` | yes | The payout address, exactly as it appears in `payTo`. |
| `d` | with `s` | Issue date, `YYYY-MM-DD` (UTC). Used in the signed message; not an expiry. |
| `s` | no | Signature over the message in [Signed message](#signed-message), hex with `0x`. |

- Fields are separated by `;`; keys are case-insensitive; surrounding whitespace is ignored.
- Clients MUST join a TXT record's character strings before parsing (a signature exceeds 255 bytes).
  DNS-over-HTTPS resolvers differ in printing TXT data (quoted strings or bare text); normalize to the joined,
  unquoted strings before parsing or comparing answers.
- A domain MAY publish several records, one per address (per network, or old and new during a rotation).
- A record on `example.com` covers its subdomains. Clients SHOULD look up the resource's host and each parent,
  stopping before the registrable suffix.
- Clients MUST NOT read records on a shared-hosting parent (the private section of the Public Suffix List, for
  example `workers.dev`, `vercel.app`, `onrender.com`): one tenant's record says nothing about another's.
- `_x402-payto.<domain>` MAY be a CNAME, for sellers whose zone someone else runs: they point that one label at
  a zone they control and publish the records there. Clients MUST follow the chain (up to 3 links) and evaluate
  the TXT records at its end. A chain ending at a name with no `x402payto1` record is `absent`; a chain whose
  target doesn't exist is `unchecked`, never `absent`, and SHOULD be reported to the seller. Cache for the
  shortest TTL in the chain.

### Well-known file (fallback)

For sellers who can't publish DNS (shared hosting), `https://<host>/.well-known/x402-payto.json`, served from the
exact host of the paid resource:

```json
{
  "version": 1,
  "domain": "api.example.com",
  "payTo": [
    { "address": "0x1234567890AbcdEF1234567890aBcdef12345678", "issued": "2026-11-19", "signature": "0x62d8…1c" }
  ]
}
```

- `domain` MUST equal the host the file is served from; the file covers only that host.
- Clients MUST NOT follow redirects and SHOULD cap the response at 64 KB.
- **DNS decides when it exists.** If a domain publishes any DNS proof, only DNS addresses count and file entries
  for other addresses are ignored: whoever takes over the web server can rewrite the file and sign it with a
  wallet of their own, but can't change the domain's DNS.

---

## Signed message

The signature shows that the holder of the payout wallet agrees it serves this domain. UTF-8, lines separated by
`\n`, no trailing newline:

```
x402 payout verification

Domain: <domain, lowercase>
Pay-to: <address, lowercase for 0x addresses>
Issued: <YYYY-MM-DD>
```

`<domain>` is the name the proof is published on (the TXT record's owner name without `_x402-payto.`, or the
file's `domain`).

- **EVM:** EIP-191 `personal_sign`. Valid if `ecrecover` returns the address, or, for a contract wallet,
  `isValidSignature` (ERC-1271) on the payout network returns `0x1626ba7e`.
- **SVM (proposed):** Ed25519 over the same message, base58, verified against the address.

The signature is made once, offline, by the payout wallet. Receiving x402 payments never needs that key on the
server.

---

## `PaymentRequired`

A server MAY advertise that it publishes a proof:

```json
{
  "extensions": {
    "payout-proof": {
      "info": {
        "version": "x402payto1",
        "dns": true
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "version": { "const": "x402payto1" },
          "dns": { "type": "boolean" },
          "wellKnown": { "type": "string", "format": "uri" }
        },
        "required": ["version"]
      }
    }
  }
}
```

The advertisement is a hint only. It comes from the same server whose `payTo` is being checked, so:

- Clients MUST derive the domain to look up from the resource URL's host, never from the advertisement.
- Clients MUST NOT treat a missing advertisement as a missing proof; a compromised server would simply omit it.
- `wellKnown`, if present, MUST be on the resource's host.

`PaymentPayload` carries nothing for this extension.

The same record also covers MPP payees: there the address checked is the `recipient` in a
`WWW-Authenticate: Payment` challenge. A seller paid at one address on both protocols publishes one record.

---

## Client verification

Given a `PaymentRequired` with `payTo = P` for a resource on host `H`:

1. Collect the proofs for `H` (DNS, and the well-known file only if no DNS proof exists).
2. Report exactly one outcome:

| Outcome | When | Client action |
|---|---|---|
| `verified` | A proof lists `P` | Pay. MAY show the level and `Issued` date |
| `mismatch` | Proofs exist and `P` isn't in them, after a live re-check (step 3) | SHOULD NOT pay without explicit confirmation |
| `malformed` | An `x402payto1` record or file exists but can't be parsed or names another domain | Decide as if `absent`; MAY report to the seller |
| `absent` | No proof published | Normal policy. MUST NOT be treated as `mismatch` |
| `unchecked` | The check didn't run or couldn't finish | Normal policy. MUST NOT be reported as `absent` or `verified` |

3. **Caching.** Clients SHOULD cache a domain's proof set for min(record TTL, 24 h). The well-known file has no
   TTL: cache it for at most 24 h, revalidate only with a strong `ETag` (`If-None-Match`), never by date, and
   record when it was last fetched successfully. When `P` is in the cached set, no lookup is needed. When it
   isn't, clients SHOULD re-check DNS live before deciding, rate-limited per domain (for example once a
   minute), so a hostile server quoting random addresses can't make them hammer DNS. A failed lookup is
   `unchecked`, never `mismatch`.

4. **Signature status** is reported beside the outcome, not as one: `valid`, `invalid`, `unverifiable` (a
   contract wallet without chain access) or `none`. The outcome is decided on the address list, because the
   binding comes from whoever controls the domain. A `valid` signature raises the level; an `invalid` one leaves
   it unsigned and SHOULD be reported. Clients without chain access MUST report a contract wallet's signature as
   `unverifiable`, never `invalid`.

Levels, strongest first: `dns_signed`, `site_signed`, `dns`, `site`.

5. **Age is information, not an outcome.** Sellers are never required to re-sign an unchanged address, and
   clients MUST NOT downgrade the outcome or level for age alone. A client MAY apply its own maximum age, measured
   from its last successful fetch (never from `Issued`); past it the proof is treated as `absent`, never as
   `mismatch`. In the other direction, age MUST NOT soften a `mismatch`: a stale-looking rotation and a hijack
   look the same, and the hold below is what lets honest rotations pass.

---

## Rotation and the hold for new addresses

- To rotate: add the new address **alongside** the old one, wait until clients have it (one TTL for DNS; the
  24 h cache cap for a file-only seller) and out the hold below, switch `payTo`, then remove the old one.
  Replacing instead of adding causes a `mismatch` on both sides of the switch.
- When different people run the DNS and the site, change DNS first. Because DNS decides when it exists, the
  file never overrides it, so the file's timing doesn't matter; a `payTo` switched before DNS lists the new
  address is a `mismatch` whatever the file says. Publishing any DNS proof is a commitment: from then on
  file-only addresses stop counting.
- TTL: 300 s is the suggested default. It bounds how long a revoked address can still match, and a
  compromise gives no warning to lower it first.
- Verifiers that keep history (a monitor, or a client with persistent state) SHOULD remember the addresses a
  domain has proven, trust on first use, and hold a newly listed address for a period before it counts (the
  reference implementation uses 72 hours), treating quotes of it as `mismatch` meanwhile and alerting anyone
  watching the seller. A planned rotation never hits the hold.
- A domain's first proof SHOULD be held the same way when it names an address the endpoint wasn't already
  quoting, since a hijacker could swap the address and publish a "first" proof in one move.

---

## Security considerations

- **Server, deployment or proxy compromise:** defeated by DNS proofs. The well-known file is only as strong as the
  web server, which is why DNS takes precedence.
- **Registrar or DNS compromise:** an attacker can publish a record for their own wallet and sign it with that
  wallet; a signature proves agreement, not continuity. The hold for new addresses is what catches it. Registrar
  lock and 2FA remain the seller's first defense.
- **Replay across domains:** the signed message names the domain.
- **Lookalike domains:** a proof binds an address to a domain, not to a brand.
- **Per-payment addresses:** sellers that quote a fresh address per payment can't use this extension as defined;
  verifiers SHOULD only flag a mismatch for an address that is stable across checks.
- **Revocation lag:** after a seller removes an address, a client may still match it until its cached copy
  expires (bounded by the TTL and 24 h).
- **Resolver trust:** clients SHOULD use DNSSEC-validating resolvers or DNS-over-HTTPS to a resolver they trust.
- **Rollback:** a wallet signature stays valid after the seller retires that address, so anyone who can write the
  record or the file can restore an old, honestly signed entry, and the most tempting one to restore is an
  address retired because its key leaked. A client that remembers a domain's addresses catches a restore it has
  already seen superseded; a client with no prior state can't. A signed manifest with a sequence floor, proposed
  as a separate profile in #4320, addresses this.

---

## Relationship to other extensions

`offer-and-receipt` binds a server's **signing key** to its domain so offers and receipts can be verified. That
shows the terms came from the server's key, not that the `payTo` inside them belongs to the domain's owner: a
compromised server key can sign an offer naming the attacker's address. `payout-proof` binds the address itself,
with the wallet's own signature. The two compose, and a client MAY require both.

---

## Implementations

- [x402-trust-guard](https://www.npmjs.com/package/x402-trust-guard): client hook for `x402Client` that runs the
  check before paying (outcomes, caching, signature status, the hold).
- [teppi-check](https://www.npmjs.com/package/teppi-check) 0.6.0+: `--payout-proof` reports the outcome per `payTo`.
- [Settle Watch](https://settlewatch.com/proofs.html): monitor that keeps the history behind the hold, and a
  self-serve page for sellers to create a proof.

Full draft with rationale and open questions:
[payout-proof-spec.md](https://github.com/benmcalillycreative/x402-trust-board/blob/main/docs/payout-proof-spec.md).
Discussion: [#4320](https://github.com/x402-foundation/x402/issues/4320).
