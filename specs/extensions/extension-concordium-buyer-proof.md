# Extension: `concordium-buyer-proof`

## Summary

`concordium-buyer-proof` is one proof type for [`buyer-requirements`](extension-buyer-requirements.md). It proves facts about the person behind a payer with a Concordium identity. A regulated identity provider verified that person once. Their Concordium wallet makes a zero-knowledge presentation of statements about that identity, such as "born before this date" or "country of residence in this set". It discloses none of the values.

The proof type has two versions:

| Version | Bindings | Payer pays on |
|---|---|---|
| 1 | `payer-account` | Concordium |
| 2 | `origin+payer`, `payer-key` | any CAIP-2 network (e.g. `eip155:8453`, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`) |

The client sends the proof as `paymentPayload.extensions["concordium-buyer-proof"].info`.

---

## Background

- A Concordium account holds one or more account credentials. An identity provider issues each credential after checking the person, and the credential holds commitments to that person's attributes (date of birth, nationality, country of residence, ID document expiry, …).
- The wallet proves statements about those attributes against the commitments: a verifiable presentation whose `presentationContext` is a challenge chosen by the verifier.
- A verifier checks the presentation against the chain: the credential's public data and the global cryptographic parameters. The credential MUST be active.

---

## Version 1: `payer-account`

For a payer that pays on Concordium. The proof is tied to the paying account.

### `info`

```json
{
  "type": "concordium-x402-buyer-proof",
  "version": 1,
  "network": "mainnet",
  "account": "4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW",
  "presentation": { "presentationContext": "<challenge>", "verifiableCredential": [ … ], "proof": { … } },
  "created": "2026-12-10T12:00:00Z"
}
```

| Field | Description |
|---|---|
| `type` | MUST be `concordium-x402-buyer-proof`, in both versions. It names the proof format and is the prefix of its challenge; the extension key stays `concordium-buyer-proof`. |
| `version` | `1` here. When the `accepted` entry the proof answers gives a `version`, it MUST equal it. |
| `network` | `mainnet` or `testnet` |
| `account` | the paying Concordium account |
| `presentation` | the wallet's presentation, with exactly one account credential |
| `created` | optional, informational: when the proof was made. Verifiers MUST NOT use it. |

### Challenge

```
challenge = hex(sha256("concordium-x402-buyer-proof:v1|" + network + "|" + account))
```

`network` here, and in `info.network`, is the literal `mainnet` or `testnet`. `buyer-requirements` and `accepts` name Concordium networks in CAIP-2; they map one to one:

| CAIP-2 | `network` |
|---|---|
| `ccd:9dd9ca4d19e9393877d2c44b70f89acb` | `mainnet` |
| `ccd:4221332d34e1694168c2a0c0b3fd0f27` | `testnet` |

The challenge is the lowercase hex of the SHA-256 of the UTF-8 string. Example: `network` `mainnet`, `account` `4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW` gives `76d655feba3d50015bc4df00e3fdf6b010b2ab25d6d3528a7592fd8c444a5a2c`.

### Verification

The verifier (in practice the facilitator that sponsors the Concordium transaction) MUST check:

1. `network` matches the payment's network, and `account` is the account that signed the payment;
2. `presentation.presentationContext` equals the challenge;
3. the presentation holds exactly one account credential and verifies against the chain, and that credential is active;
4. the credential is one of `account`'s own credentials (read from the chain);
5. the verified statements establish every required fact (see [Facts](#facts)).

A copied v1 proof is worthless: only `account` can sign a payment it covers.

---

## Version 2: `origin+payer` and `payer-key`

For a payer on another network. The proof is tied to one seller (its origin) and to the paying address.

### `info`

```json
{
  "type": "concordium-x402-buyer-proof",
  "version": 2,
  "network": "mainnet",
  "origin": "https://api.example.com",
  "payer": {
    "network": "eip155:8453",
    "address": "0x857b06519e91e3a54538791bdbb0e22373e36b66",
    "key": { "namespace": "eip155", "key_type": "secp256k1-uncompressed", "public_key_hex": "04…" }
  },
  "presentation": { … }
}
```

| Field | Description |
|---|---|
| `type` | `concordium-x402-buyer-proof`, as in version 1 |
| `version` | `2` |
| `network` | `mainnet` or `testnet` (the Concordium network of the credential) |
| `origin` | the seller's origin, lower case |
| `payer.network` | CAIP-2 network of the payment |
| `payer.address` | the paying address |
| `payer.key` | optional: the paying address's public key, for `payer-key` |
| `presentation` | the wallet's presentation, with exactly one account credential |
| `created` | optional, informational, as in version 1 |

`payer.key` is optional. Without it the proof can only earn `origin+payer`.

### Challenge

```
challenge = hex(sha256("concordium-x402-buyer-proof:v2|" + network + "|" + origin + "|" + payer.network + "|" + payer.address))
```

`network` is `mainnet` or `testnet`, as in version 1. `origin` is the URL origin in lower case. On `eip155` networks `payer.address` is lower case. On other networks it is used as given. Example: `mainnet`, `https://api.example.com`, `eip155:8453`, `0x857b06519e91e3a54538791bdbb0e22373e36b66` gives `9856d5040622f0c7db8610e4e8a396bebebdde6f440ee494df5ec1ebd533192b`.

### Verification

The verifier (the seller, or a facilitator the seller asks) MUST check:

1. `origin` is the seller's own origin, and `payer.network` and `payer.address` are the network and address that pay;
2. checks 2, 3 and 5 of version 1, with the v2 challenge.

**`origin+payer`**: the holder of a verified identity made a proof for this seller and this address. It shows that someone vouched for the address. It does not show that they control it.

**`payer-key`**: in addition, `payer.key` is the key of `payer.address`, and Concordium's CIS-8 external key registry holds an active registration that binds that key to a Concordium account. The proof's credential MUST be one of that account's own credentials. Then the identity holder controls the paying address. A registration can only be made with a signature from the key itself.

The verifier MUST derive `payer.address` from `payer.key` and refuse the proof if they differ:

| `payer.network` namespace | `key_type` | Address derivation |
|---|---|---|
| `eip155` | `secp256k1-uncompressed` | the last 20 bytes of keccak256 over the 64-byte public key (without the `04` prefix), compared case-insensitively |
| `solana` | `ed25519` | the base58 encoding of the 32-byte public key |

For other namespaces `payer-key` MUST NOT be accepted until this table defines their derivation.

---

## Facts

The verified statements map to `buyer-requirements` facts as follows. Every check uses the day of the payment (D): the UTC date, written `YYYYMMDD` as Concordium date attributes are. "EU member state" and "embargo list" are the lists in `buyer-requirements`. The parameters are fixed so that a statement reveals nothing beyond its fact; a verifier MUST refuse a statement with other parameters.

| Fact | Statement |
|---|---|
| `adult` | `AttributeInRange` on `dob` with lower bound `18000101` and an upper bound U with A(D minus 31 days) ≤ U ≤ A(D) |
| `eu-residence` | `AttributeInSet` on `countryOfResidence` whose set is exactly the 27 EU member states |
| `eu-nationality` | `AttributeInSet` on `nationality` whose set is exactly the 27 EU member states |
| `id-document-valid` | `AttributeInRange` on `idDocExpiresAt` with upper bound `99991231` and a lower bound on or after D, and no more than 31 days after it |
| `outside-embargo` | `AttributeNotInSet` on both `nationality` and `countryOfResidence`, each set exactly the embargo list |

The 31-day windows let a wallet reuse one proof for up to a month while the bound reveals no more than the fact.

A Concordium range statement proves `lower ≤ value < upper`: the upper bound is exclusive. A(x) is the exclusive upper bound that means "18 or older on day x": take the day after x, subtract 18 from its year, and keep its month and day, written `YYYYMMDD`. It is the value the Concordium SDK's `addMinimumAge(18)` produces on day x. A(x) can read `0229` in a year that has no 29 February; that is fine, because all bounds compare as `YYYYMMDD` strings. Add the day before subtracting the years: subtracting 18 years from 29 February with a date library gives 1 March, and adding a day after that admits someone a day early. With this rule a person born on 29 February counts as 18 on 28 February of a year without a 29 February.

| D | A(D) | A(D minus 31 days) |
|---|---|---|
| `20261218` | `20081219` | `20081118` |
| `20280228` | `20100229` | `20100129` |
| `20280229` | `20100301` | `20100130` |

For `id-document-valid` the lower bound L satisfies D ≤ L ≤ D plus 31 days; for D = `20280131` that is `20280131` to `20280302`.

D is the UTC date, for the wallet that builds the statements and for the verifier. Two SDK helpers differ from this profile, so build these ranges with `addRange`:

- `addMinimumAge(18)` and `getPastDate` use the device's local date. East of UTC, just after local midnight, they give A(D plus 1 day), which a verifier refuses until UTC midnight. Use `addRange('dob', '18000101', A(D))` with D in UTC.
- `documentExpiryNoEarlierThan` sets the upper bound `99990101`. This profile fixes `99991231`. Use `addRange('idDocExpiresAt', D, '99991231')`.

---

## In `buyer-requirements`

```json
{
  "proof": "concordium-buyer-proof",
  "version": 1,
  "binding": "payer-account",
  "verifier": "facilitator",
  "networks": ["ccd:9dd9ca4d19e9393877d2c44b70f89acb"],
  "issuers": { "network": "ccd:9dd9ca4d19e9393877d2c44b70f89acb", "identityProviders": [0, 1] }
}
```

- `issuers.identityProviders`: the identity provider indexes (`ipIdentity`) the server accepts on that Concordium network. The index here is only an example. The verifier reads the issuer from the presentation's credential. Absent: any identity provider on that network.
- `minimumLevel`: Concordium defines no assurance-level framework across its identity providers. Entries for this proof type SHOULD NOT set it, and SHOULD use `identityProviders` instead.

---

## What it discloses

- The facts asked for, and nothing about the values behind them.
- The issuing identity provider.
- The credential id, which is in the presentation. **This proof type is not unlinkable**: sellers that compare proofs can tell that two proofs come from the same credential. Version 1 also names the paying account, which is in the payment anyway.

A buyer who needs unlinkability across sellers needs a proof type that discloses no stable value, with a `request` binding.

---

## Security considerations

- **Replay**: a copied v1 proof can't pay, because the account must sign the payment. A copied v2 proof is worthless at another origin or from another address.
- **Revocation and expiry**: the credential MUST be active when the proof is checked. A verifier that caches a successful check MUST re-check against the chain after a short time.
- **Shape is not proof**: checking only the structure of `paymentPayload.extensions["concordium-buyer-proof"].info` (fields, challenge, binding) is not verification. A verifier MUST complete every check in its version's Verification section, including the checks against the chain, before it treats a proof as valid; code that can only check the structure MUST NOT report a proof as verified.
- **Node availability**: when the Concordium node can't be reached, the proof is neither valid nor invalid. The verifier MUST NOT treat it as verified, and answers `buyer_proof_verifier_unavailable` (see `buyer-requirements`), not `buyer_proof_invalid`.

