# Extension: `buyer-requirements`

## Summary

The `buyer-requirements` extension lets a resource server state facts the person behind the paying client must prove (for example, that they are an adult) and which kinds of proof it accepts. It does not define a proof format. Each proof type is its own extension (for example [`concordium-buyer-proof`](extension-concordium-buyer-proof.md)) and is listed in `accepted`.

The requirement sits in the top-level `extensions` of `PaymentRequired` and covers every entry in `accepts`, so a server that accepts several networks states it once. The requirement (the facts, and who may vouch for them) is kept apart from the binding (what the proof is tied to).

This is a **Server ↔ Client** extension. A facilitator takes part only when an accepted entry names it as the verifier.

Use cases:
- an age-restricted resource that must only be sold to adults;
- a resource that may only be sold to EU residents, or to persons outside an embargo;
- an agent that pays on Base or Solana while its owner proves the facts with an identity issued elsewhere.

---

## `PaymentRequired`

```json
{
  "x402Version": 2,
  "accepts": [
    { "scheme": "exact", "network": "eip155:8453", "amount": "10000", "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C", "maxTimeoutSeconds": 60 },
    { "scheme": "exact", "network": "ccd:9dd9ca4d19e9393877d2c44b70f89acb", "amount": "1000000", "asset": "CCD", "payTo": "4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW", "maxTimeoutSeconds": 60, "extra": { "feePayer": "3JzqJH2FqYk9J8HjX3rJ6cH2xw6sQJ5dXfLw2v7Uo5W8x9Qk2s" } }
  ],
  "extensions": {
    "buyer-requirements": {
      "info": {
        "facts": ["adult"],
        "accepted": [
          {
            "proof": "concordium-buyer-proof",
            "version": 1,
            "binding": "payer-account",
            "verifier": "facilitator",
            "networks": ["ccd:9dd9ca4d19e9393877d2c44b70f89acb"],
            "issuers": { "network": "ccd:9dd9ca4d19e9393877d2c44b70f89acb" }
          },
          {
            "proof": "concordium-buyer-proof",
            "version": 2,
            "binding": "origin+payer",
            "verifier": "seller",
            "networks": ["eip155:8453"],
            "issuers": { "network": "ccd:9dd9ca4d19e9393877d2c44b70f89acb" }
          }
        ]
      },
      "schema": { … }
    }
  }
}
```

(`schema` is shortened here. Servers include the full JSON Schema from [Schema](#schema) inline, as an object; a `$ref` to this document is not a valid value.)

---

## `info` fields

| Field | Type | Required | Description |
|---|---|---|---|
| `facts` | `array[string]` | Required | Facts the person behind the payer MUST prove. All of them, from one proof. |
| `accepted` | `array[object]` | Required | The ways of proving them that the server accepts. A proof of a type not listed here MUST NOT count. The order is not a preference and MUST NOT decide eligibility: a client MUST use an entry whose proof type, version, binding, issuers and minimum level its wallet can meet, and a verifier MUST accept a proof that meets any one listed entry. |

### `facts`

A small vocabulary. Every fact is a statement about the person, never a disclosed value:

| Fact | Meaning |
|---|---|
| `adult` | 18 or older on the day of the payment |
| `eu-residence` | country of residence is an EU member state |
| `eu-nationality` | nationality is an EU member state |
| `id-document-valid` | the identity document the issuer checked had not expired on the day of the payment |
| `outside-embargo` | neither a national nor a resident of a country on the embargo list below |

- **The day of the payment** is the UTC calendar date (`YYYYMMDD`) on which the verifier checks the proof.
- **Embargo list** means exactly these ISO 3166-1 alpha-2 codes: `CU`, `IR`, `KP`. The list is fixed by this spec and changes only with it. It is not a sanctions screen: OFAC, EU and UN lists differ, and a server bound by a specific regime screens for that regime itself.
- **EU member state** means one of these 27 ISO 3166-1 alpha-2 codes: `AT`, `BE`, `BG`, `CY`, `CZ`, `DE`, `DK`, `EE`, `ES`, `FI`, `FR`, `GR`, `HR`, `HU`, `IE`, `IT`, `LT`, `LU`, `LV`, `MT`, `NL`, `PL`, `PT`, `RO`, `SE`, `SI`, `SK`. EEA and EFTA states (e.g. `NO`, `IS`, `LI`, `CH`) are not included.

A server MUST NOT require facts outside this list under this extension. New facts are added to this spec.

### `accepted` entries

| Field | Type | Required | Description |
|---|---|---|---|
| `proof` | `string` | Required | The proof type: the key of its extension (e.g. `concordium-buyer-proof`). |
| `version` | `integer` | Optional | The proof type's version. Present: only proofs of that version count for this entry. Absent: proofs of any version of the type count, each still checked against this entry's `binding`. |
| `binding` | `string` | Required | What the proof is tied to (see [Bindings](#bindings)). |
| `verifier` | `string` | Required | Who checks the proof before settlement: `seller` or `facilitator`. |
| `networks` | `array[string]` | Optional | CAIP-2 networks of `accepts` entries this way applies to. Absent: all of them. |
| `issuers` | `object` | Optional | Who may have verified the person, in the proof type's terms (e.g. a list of identity providers or registries). Absent: any issuer the proof type allows. |
| `minimumLevel` | `object` | Optional | The lowest assurance level accepted: `{ "framework": "<trust framework>", "level": "<level within it>" }`, e.g. `{ "framework": "eidas", "level": "substantial" }`. There is no level scale shared across frameworks, so a level is only meaningful with its framework. A verifier MUST refuse a proof whose issuer it cannot place in that framework. |
| `challenge` | `object` | Required for `binding: "request"` | Where the client gets the challenge (see [Request binding](#request-binding)). |

---

## Bindings

`binding` says only what the proof is tied to. It says nothing about what the proof discloses. Whether a buyer can be linked across sellers is a property of the proof type, and each proof type spec states it (see [Privacy](#privacy)).

| Binding | Tied to | Who can reuse a copied proof |
|---|---|---|
| `payer-account` | the account that signs the payment (the proof's credential belongs to that account) | nobody: only that account can sign a payment it covers |
| `origin+payer` | this server's origin and the paying address on the payer's network | nobody at another server; at this server only from that address. It shows that a person with these facts vouched for the address, not that they control it |
| `payer-key` | as `origin+payer`, plus a registry binding of the paying address's key to the identity holder's account | as `origin+payer`; in addition the identity holder controls the paying address |
| `request` | one challenge for one payment | nobody: the challenge is single-use and expires |

With `origin+payer`, "the person behind the payer" is the person who vouched for the paying address. A server that needs the facts to hold for the person who controls the paying account or address MUST NOT list `origin+payer`; it lists `payer-account`, `payer-key` or `request` instead.

### Request binding

The proof answers a challenge from the party that verifies it. The entry MUST say where the client gets it:

```json
{
  "proof": "<request-bound proof type>",
  "binding": "request",
  "verifier": "seller",
  "challenge": { "url": "https://api.example.com/x402/challenge" }
}
```

- `challenge` holds either `url`, or `value` together with `expiresAt`, never both and never neither.
- With one entry in `accepts`, the server MAY put the challenge in the 402 itself: `"challenge": { "value": "<hex>", "expiresAt": "<RFC 3339>" }`.
- With several entries, the client picks one first and then sends that entry (`PaymentRequirements`) to `challenge.url` with `POST`. The server answers `{ "value": "<hex>", "expiresAt": "<RFC 3339>" }`.
- The challenge MUST commit to that entry's `network`, `payTo`, `amount`, `asset` and the resource, plus a single-use nonce. It MUST NOT name the payer. It SHOULD expire within 60 seconds.
- The verifier MUST accept each challenge once.
- `challenge.url` MUST use `https` and MUST have the same origin as the resource, whoever verifies. In x402 v2 the client does not talk to the facilitator and `PaymentRequirements` names none, so the client can only check the resource's origin. When `verifier` is `facilitator`, the resource server gets the challenge from its facilitator and returns it from `challenge.url` (or inline). A client MUST refuse any other `challenge.url`, and MUST NOT follow a redirect to another origin (see [Security considerations](#security-considerations)).

---

## `PaymentPayload`

The client echoes `buyer-requirements` as received and sends its proof under the proof type's own key:

```json
{
  "extensions": {
    "buyer-requirements": { "info": { "facts": ["adult"], "accepted": [ … ] }, "schema": { … } },
    "concordium-buyer-proof": { "info": { … } }
  }
}
```

When `verifier` is `seller`, the server checks the proof before it calls `/verify` or `/settle`, and MAY remove the proof's key from the payload it forwards, so the proof never reaches the facilitator.

---

## Verification

A verifier MUST refuse the payment unless:

1. an `accepted` entry for the network of the chosen `accepts` entry lists the proof's type, with the proof's version or without a `version`. The verifier matches the proof against every such entry, not only the first: the challenge commits to the `accepts` entry and the resource, not to an `accepted` entry, so no `accepted` entry is fixed when the challenge is fetched;
2. the proof verifies under its type's spec, for that entry's binding;
3. it establishes every fact in `facts`, each on the day of the payment;
4. its issuer is in `issuers`, and its level is at least `minimumLevel`, when the entry gives them.

### Error reasons

| `invalidReason` / `errorReason` | When |
|---|---|
| `buyer_proof_required` | no proof of an accepted type was sent |
| `buyer_proof_invalid` | a proof was sent but fails one of the checks above |
| `buyer_proof_verifier_unavailable` | the verifier could not complete the checks (e.g. the chain it reads is unreachable); the proof is neither valid nor invalid |

A server answers `buyer_proof_required` and `buyer_proof_invalid` with `402 Payment Required`, including `buyer-requirements` again. It answers `buyer_proof_verifier_unavailable` with `503 Service Unavailable`, SHOULD add `Retry-After`, and MUST NOT settle. A client that gets `buyer_proof_verifier_unavailable` SHOULD keep its proof and retry later rather than make a new one.

The reason travels to the client as follows:

- **402**: `PaymentRequired.error` MUST be the reason code exactly (`buyer_proof_required` or `buyer_proof_invalid`).
- **503**: the body MUST be `{ "x402Version": 2, "error": "buyer_proof_verifier_unavailable" }`.
- When the facilitator verifies and its `invalidReason` / `errorReason` is one of the three codes above, the server copies it into that `error` field unchanged. Any other facilitator reason is not a buyer-proof reason and follows the core x402 rules.

A client MUST read the reason from `error`, not from the status code alone.

---

## Privacy

- A proof MUST establish the facts without disclosing the underlying values (date of birth, country, document number).
- Each proof type spec MUST fix the parameters of the statements that establish each fact (sets, range bounds) so that they reveal nothing beyond the fact, and a verifier MUST refuse a proof whose statements differ from them. A free choice would let a proof disclose the value it hides, e.g. a residence set of one country, or a date-of-birth range a few days wide.
- Each proof type spec MUST have a section "What it discloses", saying whether any stable value in the proof (a credential id, an account, a key) lets sellers link the same buyer.
- No binding makes payments unlinkable on its own: the paying address is in every payment on transparent networks. Unlinkability, where a proof type offers it, holds only through the identity proof.

## Security considerations

- **Replay**: `payer-account` and `payer-key` proofs are useless from another account or address, because the payment must be signed by that account or address. `origin+payer` proofs are also tied to one origin. `request` proofs are single-use.
- **Checked before settlement**: the verifier MUST finish the checks before the payment settles. A seller that verifies itself MUST NOT serve before its check passed.
- **Freshness**: facts that depend on the date (`adult`, `id-document-valid`) MUST be evaluated on the day of the payment, and a revoked or expired credential MUST NOT verify.
- **Downgrade**: a client MUST NOT be able to satisfy the requirement with a proof type, binding or issuer the server did not list.
- **Server-side request forgery**: a 402 comes from an untrusted server, and an agent that fetches any `challenge.url` it is given can be steered at internal or third-party hosts. The origin and `https` rules in [Request binding](#request-binding) are what prevent this; clients SHOULD also refuse private, loopback and link-local addresses outside local development.

---

## Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "facts": { "type": "array", "minItems": 1, "uniqueItems": true, "items": { "enum": ["adult", "eu-residence", "eu-nationality", "id-document-valid", "outside-embargo"] } },
    "accepted": {
      "type": "array", "minItems": 1,
      "items": {
        "type": "object",
        "properties": {
          "proof": { "type": "string" },
          "version": { "type": "integer", "minimum": 1 },
          "binding": { "enum": ["payer-account", "origin+payer", "payer-key", "request"] },
          "verifier": { "enum": ["seller", "facilitator"] },
          "networks": { "type": "array", "items": { "type": "string" } },
          "issuers": { "type": "object" },
          "minimumLevel": {
            "type": "object",
            "properties": { "framework": { "type": "string", "minLength": 1 }, "level": { "type": "string", "minLength": 1 } },
            "required": ["framework", "level"]
          },
          "challenge": {
            "type": "object",
            "properties": { "url": { "type": "string", "format": "uri", "pattern": "^https://" }, "value": { "type": "string", "minLength": 1 }, "expiresAt": { "type": "string", "format": "date-time" } },
            "oneOf": [
              { "required": ["url"], "not": { "anyOf": [{ "required": ["value"] }, { "required": ["expiresAt"] }] } },
              { "required": ["value", "expiresAt"], "not": { "required": ["url"] } }
            ]
          }
        },
        "required": ["proof", "binding", "verifier"],
        "if": { "properties": { "binding": { "const": "request" } } },
        "then": { "required": ["challenge"] }
      }
    }
  },
  "required": ["facts", "accepted"]
}
```

