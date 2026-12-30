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

**What it doesn't prove.** `verified` means the domain declares this address, and nothing more. It doesn't say who
the business is, whether it is entitled to the money, or that a payment is approved. Those are separate checks (seller
onboarding, an approved beneficiary, the payer's own limits and compliance rules). This extension sits beside them and
replaces none of them.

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
| `n` | for non-`0x` | The address's chain family, a CAIP-2 namespace (`solana`, `algorand`, ...). |
| `c` | no | The payout network, a full CAIP-2 chain ID (`eip155:8453`). Scopes the proof to that one network. |

- **Chain family.** Every new proof for an address that isn't a `0x` address SHOULD carry `n`. Clients infer a
  family in one case only: a `0x` address with 40 hex digits is `eip155`. `n` MUST match `[-a-z0-9]{3,8}`, and a
  record with `n=eip155` whose `a` isn't a `0x` address is `malformed`. Records published before `n` keep their
  earlier behaviour (see [Client verification](#client-verification)).
- **Network scope.** `c` MUST be a CAIP-2 chain ID: a namespace as for `n`, a colon, and a reference matching
  `[-_a-zA-Z0-9]{1,32}`. Its namespace is the proof's family; a record whose `c` doesn't parse, or whose `n` names
  a different family, is `malformed`. A proof with `c` counts only for a quote whose `network` is exactly `c`; for
  any other quote, including one with no `network`, it is as if not published. A proof without `c` counts across
  its family, as before. A seller paying out to a contract wallet SHOULD set `c`, one record per network: the same
  address on another chain of the family can be undeployed, or deployed by someone else, and funds have been lost
  that way.

- Fields are separated by `;`; keys are case-insensitive; surrounding whitespace is ignored.
- Clients MUST join a TXT record's character strings before parsing (a signature exceeds 255 bytes).
  DNS-over-HTTPS resolvers differ in printing TXT data (quoted strings or bare text); normalize to the joined,
  unquoted strings before parsing or comparing answers.
- A domain MAY publish several records, one per address (per network, or old and new during a rotation).
- A record on `example.com` covers its subdomains. Clients SHOULD look up the resource's host and each parent,
  stopping before the registrable suffix, computed from the full Public Suffix List (ICANN and private
  sections). A hand-maintained list fails open: it misses suffixes and reads records on a parent the seller
  doesn't control.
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
- An entry's `network`, a CAIP-2 chain ID, scopes it the same way as `c`. Its `namespace` is the entry's chain
  family, with the same rules as `n`; without one, the family is the part of `network` before the colon, and a
  `namespace` that disagrees with `network` makes the entry `malformed`.
- Clients MUST NOT follow redirects and SHOULD cap the response at 64 KB.
- On a platform's subdomain (`<name>.onrender.com`) the file is the only option, because only the platform can create
  the DNS label. A seller there that wants a DNS proof needs its own domain.
- The file MUST be free to read. A client that gets a 402, a 429 or a 5xx for it, or no answer, hasn't learned
  whether the seller publishes one: with no DNS proof the outcome is `unchecked`, never `absent`.
- **DNS decides when it exists.** If a domain publishes any DNS proof, only DNS addresses count and file entries
  for other addresses are ignored: whoever takes over the web server can rewrite the file and sign it with a
  wallet of their own, but can't change the domain's DNS. The file's `forwarded` list (below) is still read: it
  counts only when a DNS-proven address signed it, so taking over the server isn't enough to forge one.

#### Forwarded addresses

A host that serves 402s on behalf of others (a marketplace or relay whose listings pay their publishers) quotes
addresses it doesn't own. It declares them in the file under one signature from a wallet the domain already
proves:

```json
"forwarded": {
  "addresses": ["0x1111…", "0x2222…"],
  "issued": "2026-12-05",
  "signer": "0x1234567890AbcdEF1234567890aBcdef12345678",
  "signature": "0x…"
}
```

- `signer` MUST be an address the domain proves at its deciding level: a DNS proof when any exists, otherwise one
  of the file's own `payTo` entries. Only `0x` signers are defined (EIP-191).
- A list with no signature, a signature that doesn't verify, or an unproven `signer` MUST be ignored, and SHOULD be
  reported. At most 256 addresses, counted as listed: a longer list is invalid as a whole, checked before any address in it is read and
  never cut short by the client, and an
  address a relay leaves out reads as if no list named it.
- The host's own addresses are its proof set at the deciding level (DNS proofs when any exist, otherwise the
  file's `payTo` entries), not every wallet it holds. An address in both that set and the list is the host's own.
- A relay SHOULD re-sign the list when its membership changes. The age rule (Client verification, step 5) applies to lists as to
  proofs: never ignored for age alone, and past a client's own maximum age the listed addresses read `absent`,
  never `mismatch`.
- `forwarded` says the host's signer declared this address as one it pays on someone's behalf. It doesn't say that the
  seller behind it was vetted, is owed the money or is still approved. A marketplace stays responsible for checking its
  sellers and for keeping the list current.
- There is no host-wide relay flag: the relay's own routes keep the full check, and only listed addresses are
  treated differently.

---

## Signed message

The signature shows that the holder of the payout wallet agrees it serves this domain. UTF-8, lines separated by
`\n`, no trailing newline:

```
x402 payout verification

Domain: <domain, lowercase>
Pay-to: <address, lowercase for 0x addresses>
Network: <CAIP-2 chain ID>
Issued: <YYYY-MM-DD>
```

The `Network:` line is present only for a network-scoped proof (`c`, or a file entry's `network`), so an
unscoped proof's message is unchanged.

`<domain>` is the name the proof is published on (the TXT record's owner name without `_x402-payto.`, or the
file's `domain`).

- **EVM:** EIP-191 `personal_sign`. Valid if `ecrecover` returns the address, or, for a contract wallet,
  `isValidSignature` (ERC-1271) on the network the proof names (`c`, or the entry's `network`) returns
  `0x1626ba7e`. A proof without a network names no chain to check on: clients MUST report a contract wallet's
  signature on it as `unverifiable`, and MUST NOT check it on the quote's network, which a hijacked server
  chooses.
- **Forwarded list:** EIP-191 over `x402 payout forwarding\n\nDomain: <domain>\nIssued: <YYYY-MM-DD>\nForwarded:`
  followed by one address per line, built in this order: lower-case the `0x` addresses (others stay exact), remove
  duplicates, then sort by UTF-8 bytes (checksummed addresses can sort differently, so lower-casing comes first).
  Removing duplicates is normalization, not a validity rule: a list that repeats an address verifies against the
  same signature as the list without the repeat. No trailing newline. Any change to the list means re-signing it.
- **SVM (proposed):** Ed25519 over the same message, base58, verified against the address.

The signature is made once, offline, by the payout wallet. Receiving x402 payments never needs that key on the
server.

---

## Wire format

This extension adds no fields to `PaymentRequired`, `PaymentPayload` or `SettlementResponse`. Everything a client
needs comes from the resource URL's host and from DNS (or the well-known file). A server-side advertisement would
come from the same server whose `payTo` is being checked, so a client could neither rely on its presence nor
treat its absence as anything.

---

## Client verification

Given an `accepts` entry with `payTo = P` and its `network`, for a resource on host `H`:

The input is one `accepts` entry, not the whole 402. A document that offers several networks or addresses gets one
outcome for each entry the client is willing to pay. A `verified` on one entry says nothing about another, and a
`mismatch` on an entry the client won't use doesn't block the one it will.

`H` is the host the client sent its request to. It MUST NOT be taken from the 402 itself (`resource.url` or anything
else in the response): whoever swapped `payTo` on a hijacked server can also name a host that publishes no proof. When
the request was redirected, `H` is the host it was first sent to, and clients SHOULD also check the host that answered.

1. Collect the proofs for `H` (DNS, and the well-known file only if no DNS proof exists). "No DNS proof" means
   every name looked up gave a clean answer with no `x402payto1` record (NOERROR with no matching record, or
   NXDOMAIN). Any inconclusive lookup (SERVFAIL, REFUSED, a timeout, an unparseable answer, a dangling CNAME) is
   `unchecked` and MUST NOT trigger the file fallback. Compare `0x` addresses case-insensitively (all 40 hex
   digits) and other addresses as exact strings. An address that matches a listed one only in its leading and
   trailing characters, all a shortened display such as `0xabc…1234` shows, is a different address: `mismatch`,
   never `verified`.
2. Report exactly one outcome:

| Outcome | When | Client action |
|---|---|---|
| `verified` | A proof that counts for the quote lists `P`. A verifier that keeps history adds `held` while `P` is inside the hold (see Rotation and the hold for new addresses) | This check doesn't stop the payment, unless `held`: then SHOULD NOT pay without explicit confirmation. MAY show the level and `Issued` date |
| `mismatch` | Proofs that count for the quote exist (same family, and unscoped or scoped to the quote's network) and `P` is neither in them nor in a valid forwarded list, after a live re-check (step 3). A listed address inside the hold is never a `mismatch` | SHOULD NOT pay without explicit confirmation |
| `forwarded` | `P` isn't one of the host's own addresses but is in its validly signed forwarded list | Normal policy, as for `absent`. MUST NOT be shown as `verified` |
| `malformed` | An `x402payto1` record or file exists but can't be parsed or names another domain | Decide as if `absent`; MAY report to the seller |
| `absent` | No proof published, or none that counts for this quote (another family or network). Reported with `uncovered` when the domain has proofs | Normal policy, except `uncovered: network` (below). MUST NOT be treated as `mismatch` |
| `unchecked` | The check didn't run or couldn't finish | Normal policy. MUST NOT be reported as `absent` or `verified` |

   **Chain family.** Only proofs in `P`'s family count toward a `mismatch`. `P`'s family is the namespace of the
   quote's CAIP-2 `network`; without one, a `0x` address is `eip155` and anything else is unknown. A proof's
   family is its `n` (or `namespace`), else `eip155` for a `0x` address, else unknown. An untagged non-`0x` proof
   counts for every quote, as before `n` existed, and a quote of unknown family counts every proof. A multi-chain
   seller's quote on a chain it hasn't proven reads `absent`, not `mismatch`; a swapped address in a proven family
   is still a `mismatch`.

   **Network scope.** A proof with `c` (or a file entry with `network`) counts only for a quote on that network.
   On any other network it is as if not published: it doesn't verify `P` there, even though it lists `P`, and it
   never counts toward a `mismatch` there. A quote whose only proofs are scoped to other networks reads `absent`.

   **Uncovered quotes.** When the domain publishes proofs but none counts for the quote, the outcome is `absent` and
   a verifier SHOULD report `uncovered` beside it. `network`: a proof in the quote's family exists, but it is
   scoped (`c`, or a file entry's `network`) and the quote names another network or none. The buyer's key can sign
   on every network of its family, so a hijacked server can quote its own address on a network the proof leaves out,
   and any buyer can pay it. A client SHOULD NOT pay without confirmation. It isn't a `mismatch`: the seller said
   nothing about this network. `family`: the proofs are all for other families. Normal policy, and a client MUST NOT
   treat the seller worse than one that published nothing. When both apply, report `network`. `uncovered` changes no
   outcome, so a verifier that doesn't report it still agrees on the outcome.

   **Confirmation** means a person, or a rule the client's operator set in advance for this case, says yes. When
   there is no one to ask and no such rule, as with an agent running unattended, it means don't pay.

   Every result also reports `history`, the verifier's mode: `none` (no record of the domain's earlier
   addresses to consult), `local` (its own record) or `monitor` (a monitor's). `held` only appears with `local`
   or `monitor`, so a consumer comparing two results can tell "the address is in a hold" from "this verifier had
   no history to consult".

   Results that rest on DNS also report `dnssec`: `validated` when every DNS answer the outcome rests on was
   validated by a DNSSEC-validating resolver (the AD bit, which DNS-over-HTTPS resolvers return), `insecure` when
   any of them came back unvalidated from such a resolver, and `unknown` when the resolver doesn't say. Like
   `history`, it changes no outcome: it lets a consumer weigh a `dns` result resting on a signed zone differently
   from one resting on an unsigned zone.

3. **Caching.** Clients SHOULD cache a domain's proof set for min(record TTL, 24 h). The well-known file has no TTL:
   cache it for at most 24 h, revalidate only with a strong `ETag` (`If-None-Match`), never by date, and record when
   it was last fetched successfully; a `304 Not Modified` counts as a successful fetch, here and for a client's
   maximum age (step 5). When the server sends no strong `ETag`, fetch the whole file again: it is at
   most 64 KB. A seller that wants cheaper revalidation has to serve one. When `P` is in the cached set, no lookup
   is needed. When it isn't, clients SHOULD re-check DNS live before deciding, rate-limited per domain (for example
   once a minute), so a hostile server quoting random addresses can't make them hammer DNS. A failed lookup is
   `unchecked`, never `mismatch`. A failed lookup is never stored as `absent`: the next payment looks again, or one
   bad resolver answer would hide the seller's proof.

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

6. **Tie the result to the payment.** An outcome is for one `payTo` on one `network`. Clients MUST rely on it only
   for a payment to that address on that network: compare both with the payment about to be signed or sent, and
   check again if either has changed since (a new 402, a retry with fresh requirements, an intermediary that
   supplies the destination). The proof doesn't cover the amount. A client that approves an amount SHOULD tie that
   approval to the same payment.

7. **An outcome isn't an approval.** When software such as an AI agent drives the payment, an outcome SHOULD NOT by
   itself add a payee to an approved list or change one already on it. That stays with whoever set the agent's
   limits.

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
  domain has proven, trust on first use, and hold a newly listed address for a period before it counts (for
  example 72 hours), reporting quotes of it as `verified` with `held` meanwhile and alerting anyone watching
  the seller. The address is bound to the domain; the hold, not a failed binding, is what stops the payment, so
  a held address MUST NOT be reported as `mismatch`. A planned rotation never hits the hold. A client without
  history can't apply the hold and reports `verified` without `held` for the same address: the answers differ
  because one verifier knows more, and a stateless client gets the hold by checking against a monitor that keeps
  history.
- A domain's first proof SHOULD be held the same way when it names an address the endpoint wasn't already
  quoting, since a hijacker could swap the address and publish a "first" proof in one move.
- **The hold buys time. It doesn't prove the address is right.** It gives a seller or a monitor the chance to notice
  a wrong one. On a domain taken over before any verifier had history, the first address seen may already be the
  wrong one, and staying published for the length of the hold doesn't change that. A payer that onboarded the seller
  SHOULD check the first payout address against the details it collected then, and rely on the hold for later
  changes.

---

## Security considerations

- **Server, deployment or proxy compromise:** defeated by DNS proofs. The well-known file is only as strong as the
  web server, which is why DNS takes precedence.
- **Registrar or DNS compromise:** an attacker can publish a record for their own wallet and sign it with that
  wallet; a signature proves agreement, not continuity. The hold for new addresses is what catches it. Registrar
  lock and 2FA remain the seller's first defense.
- **Forwarded lists:** someone with only the web server can't extend a list signed by a wallet the domain proves.
  A relay that keeps that wallet on the server gets nothing from it, the same limit as any site-signed proof.
  Binding each publisher's address to its own domain is the end state; the signed list keeps `mismatch` working on
  the relay's own routes until then.
- **Unproven chain families:** a quote in a family the seller hasn't proven reads `absent` (`uncovered: family`), so
  an attacker with the server can move a route to such a family. Sellers close this by proving every family they
  quote; verifiers with history SHOULD alert when a host starts quoting a new family.
- **Contract wallets across chains:** an EOA's key controls its address on every chain of the family; a contract
  wallet's address on another chain can be undeployed, or deployed by someone else. Without `c`, a hijacked server
  that moves a route to another chain can quote the seller's own proven address and read `verified`. A
  network-scoped proof reads `absent` with `uncovered: network` there instead, and verifiers with history SHOULD
  alert when a proven address starts being quoted on a new network.
- **Replay across domains:** the signed message names the domain.
- **Lookalike domains:** a proof binds an address to a domain, not to a brand.
- **Addresses copied from transaction history:** a proof protects a client that checks the quoted `payTo` against
  it, not an agent, cache or script that takes an address from past transfers. Address poisoning fills those
  histories with look-alikes (same leading and trailing characters, often the same amount, sent minutes after a
  real payment). An hourly reading on Base found them at 46 of 117 listed sellers that received $10 or more, in
  the seven days to 12 December 2026, with no payment to a copy found
  ([rule](https://agenticfinancegraph.com/def/poison.watch.extra.v2); the live count is
  `poison_sellers_targeted_7d` in https://agenticfinancegraph.com/api/state; see #4320). An address seen before is
  not a verified one: payment destinations, including a seller's own payouts, SHOULD come from a proof or another
  verifiable source.
- **Per-payment addresses:** sellers that quote a fresh address per payment can't use this extension as defined;
  verifiers SHOULD only flag a mismatch for an address that is stable across checks.
- **Revocation lag:** after a seller removes an address, a client may still match it until its cached copy
  expires (bounded by the TTL and 24 h).
- **Resolver trust:** clients SHOULD use DNSSEC-validating resolvers or DNS-over-HTTPS to a resolver they trust,
  and report whether the answers were validated (`dnssec`).
- **Key custody:** a proof says an address is the seller's, not how its key is kept. The rollback note below
  handles a key that has leaked; how it is kept before that is outside what any outside check can see.
- **Rollback:** a wallet signature stays valid after the seller retires that address, so anyone who can write the
  record or the file can restore an old, honestly signed entry, and the most tempting one to restore is an
  address retired because its key leaked. A client that remembers a domain's addresses catches a restore it has
  already seen superseded; a client with no prior state can't. A signed manifest with a sequence floor, proposed
  as a separate profile in #4320, addresses this.
- **A valid signature isn't a current one.** It shows that the key holder signed, not that this is the latest
  address the seller approved. A verifier with no history can't tell the two apart, so on a first check `verified`
  means the address is bound to the domain in the record as served now. `history: none` is how a consumer sees that
  this is all it has.

---

## Relationship to other extensions

`offer-and-receipt` binds a server's **signing key** to its domain so offers and receipts can be verified. That
shows the terms came from the server's key, not that the `payTo` inside them belongs to the domain's owner: a
compromised server key can sign an offer naming the attacker's address. `payout-proof` binds the address itself,
with the wallet's own signature. The two compose, and a client MAY require both.

---

Discussion: [#4320](https://github.com/x402-foundation/x402/issues/4320).
