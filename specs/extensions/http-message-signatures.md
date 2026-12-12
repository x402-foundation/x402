# Extension: `http-message-signatures`

## Summary

The `http-message-signatures` extension establishes the **identity** of the paying agent through cryptographic signatures (RFC 9421). This extension is used by network implementations that authenticate payment commitments using HTTP Message Signatures.

## Purpose

Establishes the cryptographic identity of the paying agent and provides information on how to associate that identity with the network for billing.

## Extension Definition

```json
{
  "http-message-signatures": {
    "schema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "registrationUrl": {
          "type": "string",
          "format": "uri",
          "description": "URL to the network's setup endpoint and documentation"
        },
        "signatureSchemes": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Supported cryptographic signature algorithms"
        },
        "tags": {
          "type": "array",
          "items": {
            "type": "string"
          },
          "description": "Supported signature tags for validation"
        }
      },
      "required": ["registrationUrl", "signatureSchemes"]
    },
    "info": {
      "registrationUrl": "https://network.example.com/signature-agents",
      "signatureSchemes": ["ed25519", "ecdsa-p256-sha256", "rsa-pss-sha512"],
      "tags": ["web-bot-auth", "agent-browser-auth"]
    }
  }
}
```

## Fields

- **`registrationUrl`** (required): URL to the network's documentation and setup endpoint where signature agents can associate their identity with a billing identity
- **`signatureSchemes`** (required): Array of supported cryptographic algorithms (e.g., `["ed25519", "ecdsa-p256-sha256", "rsa-pss-sha512"]`)
- **`tags`** (required): Array of supported signature tags that identify the purpose (e.g., `["web-bot-auth"]`)

**Schema Omission**: The `schema` field is optional and may be omitted from responses to reduce header size. When omitted, clients should reference this specification for field definitions.

## Signature Schemes

`signatureSchemes` values are algorithm names from the IANA [HTTP Signature Algorithms](https://www.iana.org/assignments/http-message-signature/http-message-signature.xhtml) registry.

### `ml-dsa-65`

`ml-dsa-65` is the post-quantum ML-DSA-65 algorithm ([FIPS 204](https://doi.org/10.6028/NIST.FIPS.204)), registered by [c2sp.org/httpsig-pq@v1.0.1](https://c2sp.org/httpsig-pq@v1.0.1):

- The signer signs the signature base (RFC 9421 Section 2.5) with pure ML-DSA-65 and an empty context string. The signature base MUST NOT be prehashed.
- The `Signature` value is the 3309-byte FIPS 204 signature encoding, with no wrapping or prefix.
- In the key directory, the public key is a JWK with `kty` `"AKP"`, `alg` `"ML-DSA-65"` and `pub` set to the base64url-encoded 1952-byte FIPS 204 public key ([RFC 9964](https://www.rfc-editor.org/rfc/rfc9964.html)).
- Verifiers MUST reject the signature if the key's `alg` is not `ML-DSA-65`, or if the `alg` signature parameter is present and is not `ml-dsa-65`.

An `ml-dsa-65` signature adds about 4.4 KB to the `Signature` header. A signer MAY send an `ed25519` and an `ml-dsa-65` signature on the same message under different labels (RFC 9421 Section 4.3).

A verifier that accepts `ml-dsa-65` (for a network, one that lists it in `signatureSchemes`) MUST require a valid `ml-dsa-65` signature from any signer whose published keys, as the verifier resolves them for that signer, include an `ml-dsa-65` key. A signature with any other algorithm alone from that signer is not sufficient. This applies to a network verifying client requests and to a client verifying server-signed responses. Without this rule, an attacker who recovers the signer's Ed25519 private key could sign with `ed25519` alone under the existing `keyid`, and every verifier that still accepts `ed25519` from that signer would accept it; RFC 9421 Section 3.2.1 leaves mandating a specific algorithm to the application, which is this extension. Signers without an `ml-dsa-65` key, and verifiers that do not accept `ml-dsa-65`, are unaffected.

See [Appendix: `ml-dsa-65` Test Vector](#appendix-ml-dsa-65-test-vector).

## Usage

Networks that use HTTP Message Signatures for authentication include this extension in the `PaymentRequired` response to inform clients:

1. Where to register their signature agent with the network (`registrationUrl`)
2. Which cryptographic algorithms are supported (`signatureSchemes`)
3. Which signature tags are accepted for validation (`tags`)

The client must:

1. Host their public keys at `/.well-known/http-message-signatures-directory` (per draft-meunier-http-message-signatures-directory)
2. Register their signature agent URL with the network via the `registrationUrl`
3. Sign HTTP requests using HTTP Message Signatures (RFC 9421) with the appropriate tag

## Server-Signed Responses

Servers can sign responses per RFC 9421 Section 3.1 to provide integrity for payment data. This enables clients to verify that `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE` headers have not been modified, and to pin a specific version of terms to a transaction.

### Covered Components

Per RFC 9421 Section 2.2.9, responses can include `@status` in the signature. Per Section 2.4, servers can bind response signatures to request components using the `req` flag. For x402, servers signing responses should include:

- `@status`: HTTP status code
- `payment-required` or `payment-response`: The x402 header
- Request binding: `"@authority";req`, `"@path";req`

### Example

```http
HTTP/2 200 OK
Content-Type: text/html
PAYMENT-RESPONSE: eyJhbW91bnQiOiI1IiwiYXNzZXQiOiJVU0QiLCJleHRlbnNpb25zIjp7InRlcm1zIjp7ImluZm8iOnsiZm9ybWF0IjoidXJpIiwidGVybXMiOiJodHRwczovL2V4YW1wbGUuY29tL3Rlcm1zLXYyLjAubWQifX19fQ==
Signature-Input: resp=("@status" "payment-response" "@authority";req "@path";req);created=1700000000;keyid="server-key";tag="x402-response"
Signature: resp=:abc123...==:
```

Servers publishing response signatures should host their public keys at `/.well-known/http-message-signatures-directory`.

## Example Networks

- **Cloudflare** (`cloudflare:402`): Uses this extension with `ed25519` signatures and `web-bot-auth` tag

## Example

```json
{
  "extensions": {
    "http-message-signatures": {
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "registrationUrl": { "type": "string", "format": "uri" },
          "signatureSchemes": {
            "type": "array",
            "items": { "type": "string" }
          },
          "tags": { "type": "array", "items": { "type": "string" } }
        },
        "required": ["registrationUrl", "signatureSchemes"]
      },
      "info": {
        "registrationUrl": "https://developers.cloudflare.com/ai-crawl-control/features/pay-per-crawl/use-pay-per-crawl-as-ai-owner/verify-ai-crawler/",
        "signatureSchemes": ["ed25519"],
        "tags": ["web-bot-auth"]
      }
    }
  }
}
```

## Appendix: `ml-dsa-65` Test Vector

The response from [Server-Signed Responses](#server-signed-responses), signed with `ml-dsa-65`. The key is generated from the 32-byte seed `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` (FIPS 204 `ML-DSA.KeyGen_internal`), and the signature uses the deterministic variant of FIPS 204 signing. `keyid` is the RFC 7638 JWK thumbprint of the public key, computed as specified in RFC 9964 Section 6.

Public key (JWK):

```json
{
  "kty": "AKP",
  "alg": "ML-DSA-65",
  "pub": "SGg9kZeOMes93biwRzSC0riKX2JZSf2PWKVh5pa9TCfQWzjbsu3wHmZO_YG-HqiTaIzmiqLVHFlY-LvG606J7mfSwDIJVNVyEsrHIp_x1urwOSi9UVEfjYjYR3NsfeJzDVl45UEHExYJeIZ3Eb9VOaC_xMNQwr5XK68O4uL7Fsz-oIAo2ZrEmuu3WTfdzhEc2rYv_zzqi6IjPR5W-8XFoecm3mP63SrwFrEZF3-j2XGi2Sdxc_zlW2d0WvC3wh1Zfb65Pmoy80HEmlqL6eglCI0fKqRRVdbIrhU2fk6wA7j994UQcZSXOfn_8JAj6vRRBNKoSkWQbu1GcaRNwo0nmHu1XfaenoVh9hqApyaZUDhl_tm37nKo4XoZxAgUT0spr-9wMcOm2FcWELQsn0ISRaiPGX4WgSsDEVm2W5aH5bPpNMUiWumKebpz0rOZ1zUQ7_rRnlO4RQ8LqPzhAS_ZjSYKdKqqE_riSaAGscNPW6C4gvJjeCIvs28ig8JD8P_rXxu0FKCnDVXj1ApWtsvIiuHwO3sogtmN7qKOFFyd7f2OrxzvLtlKiwUPiWT0bR6g0MKkPg3aYYKtv09u0XW2dCJXhZvyLzpBfs8fnYkxe15TnVh68WueExPgRRT_pkuos_8rgyH4gRyz-wIsj2ROcKS4Ci-_7mBKu3N5CR6o5sXHTfwCg2ZrQMB5OHACggShNr9dqVaOt5jTSQOL2wwR4DRF54R8tQacdc8orGAcd5nZWCEN28siblGv758d5HsHOHPW0_l0Vr7eCFCC50opiyzUj0swkxVfNmyPpgHGr4WN-jLAhJGyopiH-QM1lJpdbtqmeYgqOpXWv22XCiIfS509jL84SvgarJXisylOBHiayDcnpdwEVZ-Wr0HYoFNRb-7uvFJ0brarKBngkQhxDYNfAR-mMGWHKtM01c3_srIxBQfpL8mTrjF9qX9PMJza8PZ-2Z2QIVV2CDhJ-VOyRtf-2z_bZ2eYUKWtQE5kFH-3z09q7d0Fr7S4NJaNH-iAFJYNzl2UIjZSbhKkeNaeX75pcDELMIwGhFAYz8eyq0MKE6axrHuwLMy7PZEawvEQaGE_vgKb_c4Cz1zTiVDtcsg5RO37x1YVr4f4ZMBR88VUVsVBKGOkDAbR2rVivf8FcbjTw5F7vTAIgLul6Zgjm5X6kbfWQW1POYs6280wmD7TWStNnvfUI2_QD1DZiqU6I1rEFycg932WFyZymAz-j_elpwJ4PtwroxsiWQFaES_H9GipwvlGQDkALTDvZ4tMt5i8EWIWv3qafBi6A7e1j9B1FdMRUEnTYUvnoH50QwB1DfHSxYdTOJBZ6vw9eFzN0xwHZIvtwDpcO4rUbQZNWcE9VzdHKfxOKVNi4qUZEgRTBCi8FSKvoo_1_hZV4wTKW8jCetDgxqOd1N8olWwUs4zJNoLO_kArvV6C0pxGTkTrXTe0j8Vo3-DMbo4WuuoF5RNVkPGSlOc-g2ewIW27gVAwud5VkT8IA5xCNRxZ5VFd1a-OCJoV5iXo9t7mOThsRkl9eiYyiHdN5YGn3pYptBtEJBQfl4-4MxII797DxuDeObxXBj89zWxHA3PAiJHqKcvHzG1kg7iIkIOs6GqntRscLP5uKtGNl842-8VupC-ul-anrBFIZEeMNm3x67HnsRqQmFBP1Zdb3x9J3HAAK2PBc5qdJj-61Ac_ap9sK4r0tMMyoQOgz_pd7rLQYso8IV_TYAJr58UWT0pEJO90lIgE1m9GSHcyyCAseVR4ZHtOpx1ifAhgJMyjVKQfCHezjxmzd0rSCVyNpTsGniHHauLSAH4WcZ7UAIDTNPfaUun1pZkEOcrwg6lbgz8CrRCgjBptDyYMAHKFvUovR3A6Wu9GUofSU7GKwiUUMWIQ_1ZoFLEPh6KT1vGZ08OVmZDQwSaLT1DV-fzvu_I3vQwouAGC1mWXQfFPEL-7IbuhKrYgqiOW9WwGhrTqkBeZAiQhay_orXbEqRSO75qGo2Naaqd7wdz7b7pZp339qbdTDcDKhkjI2XNzjgG6uPCLSQXoSqRkG9YCQQzZdSAmXy8jHys14V6y-gTSvZTVp3q68eDhYQEKmQCH9bRuqYiyvAUS_aD6kj2t1sRcUwHQlINnMmW1qy4Q9LpSD2u61WSlw9Xie9sID30g4TKWoxgZVMOcZJyUPr4X31wfeq4Kj-EmxHdYWl1NZIoNAItq9ejNMb5pqSltTz_SXthvIh5Lk_ZfWSmWdTNiS5I1dQwwcHVQtYU20QmnExxaW75KVxVWfBJTSux2YHYe67n64okcd0WJuA5WatVX3e9zZxlrcifqmHDvCd3-x51rkxmmh5tSBddr96ulrPM6-1nRf8VOaDg9a-Wgjptm2lPc3gCLspS4WCvRMs3MSZWf28IeUnIYgMitA1LHnwOkO72ExM39xsUpAF4efNmjSacWijVWm6XeqBiWjVqRRmvW5k4gv2JBcZivxOgcKN137UAoIyOYtS-96GvIT0dbkBZxDOKqvBGga026yQHsFs82XKPy1TgTlIppOg-T55xGyl1abco9KMpQrRi9E_ylUFndmxhfefnEcZak6BshBLxGCgUeAvLoRE8"
}
```

Request: `GET https://api.example.com/premium-data`

Signature base (lines separated by a single LF, no trailing newline):

```text
"@status": 200
"payment-response": eyJhbW91bnQiOiI1IiwiYXNzZXQiOiJVU0QiLCJleHRlbnNpb25zIjp7InRlcm1zIjp7ImluZm8iOnsiZm9ybWF0IjoidXJpIiwidGVybXMiOiJodHRwczovL2V4YW1wbGUuY29tL3Rlcm1zLXYyLjAubWQifX19fQ==
"@authority";req: api.example.com
"@path";req: /premium-data
"@signature-params": ("@status" "payment-response" "@authority";req "@path";req);created=1700000000;keyid="x0kWwvv_AqVn61aqlQHnR3QwLdzUjPE_JWxbqdcwnmc";alg="ml-dsa-65";tag="x402-response"
```

Response signature fields:

```http
Signature-Input: resp=("@status" "payment-response" "@authority";req "@path";req);created=1700000000;keyid="x0kWwvv_AqVn61aqlQHnR3QwLdzUjPE_JWxbqdcwnmc";alg="ml-dsa-65";tag="x402-response"
Signature: resp=:XbbX9I47CyoacafhnP8qVWabW9+umtvN95mJIzu/WRx1xlalFbjzDzJ6SPGC+yCzeAmQdHcis6+Iek3Zi4ZjE9GdcSfNKX2kfItpa4GH1FNSW98WdeoV7oYffqSil7VCMUjL0o2d4N/3HmZMcnbBxgrmKCm54hB8+Aohh1KLdCD63UJXK9ziGoXG03Uv5eZCCoe0lOWc4awLVH7+SEGNVrAXh57z/P4wUoLCXyTF7KgX3Koi5s+5yB0TtTp8vEvS3jzeSwocyPujx0ejbfA8S7tXxx/jnKqP5kFpoccHykBdp9tDrEXVGje+enong9GLbSkcFmek98oucEzHeFwMoq6zszImN3T+BsoUXdQU/pUzdRp1eC3qJMNwi9icJfcakaL+X0io58Be5GG2Yb7/dmYIopuUwE+cqGyEwFMKvmXkdfgpEboJi8AGXu8fpkCWK2qZrfIXcEb4dIfl36aqv9wi9iO113Zytzk9UC1cmegMwpBWs/8Vk6zKnD6v+7OJQnp7MjAs/VcNm6dHBMSRNDCc+HKOBKOuqrQDr9n+EazX1rllv4UGlrVSvVu5DR+f/unLfaFznUeUMKspEnDGZzXTYjNUjB+Gfk5ZeXj97EsiYQxxKESGwuXJgWZ/P8g0w+U0znZPthjw0zYgpzLvWlmyDBI0cmw3ZfSwHI83x2n85F2diRpPcSxE1ci5sfLlAHZ9JDUu283HKLXxtecSLROHRtQAouG5X++jg4mT+c5M0TOfUa8VwJmw5PVEUGpBws7O57274pnboX5dtfBpRn7YyPDTOWgJGyedXIYN5x7up9Eo/yzw08SXSfCOMnBsBQHfAUgS8JBn7xDFqJY7hi+4wayZYPBtWXsZVa7NI7dJinV13rZBpIuG+h8sUEMyaI1krhGinKlbfpqccPTcI1xIzZx3AUF18cG5wX/4GG4JxRDve46+FT/rpxsarI1BJvwY65/QYBtkrmGUoTrMPvt/tDrx/h/dpMqG/JqBdYygkqZIexbzjqKf4ATg7aO1S59AMVbOWcVQQJRQL+GHDFFJQEnIu9n7bX0D36rAUEzw0rX4Xn71a/AFrSYol43g8++QOIAHINDlgpm1rBekEpFfj02IvlQmmvU/qPJvDNSRovSVaadoafv9hkSg3uS5QixF4+tWaqsyd6Bze5Opc4L5JziApecI1iqeIkidT2WNUm+FvpRhq65n9Nw7dEVvT2uiT3RXic3OdaRHs1gP3prHyx96aKE8EsJ8KgVZJxq0aXT3KaZUPPB0PG9LxTpolBU8c10ItRpufOBEcmmDifRctaAn349Mm7fYxksw7XxLGn6tH/8jQBKERal4W/HFedN8ykhC1MHVcGPegjUJiwpdrhGUYtzbIWJJTQVHlzszVbU/j657FFZAkgLl9jdhhsFXPtIsKPpWSO8o4delwREWn/fF+YgBi4EeceLTXsQZacVVlNQaxQSHUCj/B0Xzv3VEBraWsEdiUI07gtaFoC4TEOltLhVLhPBxT9mO4wnj4XBD2XMuwETpNgaRpzkin1Da4kXUZibtsWaCT/kSZulI1RhwKSq6PCsSN908OYnf4qTju90qYYvaR7RF24D5QQmxgTWNzIBy/Ktiv7XPSIxGkWqRKYWIZYp9+5l68DcsHNrUfKOFFg2F4xeBL/E0EKnY3yz4JrUC8bx8l+fZurJ5DEvKIW00HXSo/t86ZaMhsG5Eq/QpW4HHnmzqiS3joH8q44Pil61RelpnmgV5oh9LhALIwaw6DHKIKKiHGReS7INbQT2ZxbFZSYGQmG7FXulfppTE+WaFi8rLApYq0asFv6IeH0LHVFvphWQgW3SzTFfAOpxICPEz4/50v9c6BRlqCp77Bowz85gtDDcc18ZhOsKxAxjhufL+pqSsry4HrJP0FDHHpKpPPQHOIzJ2JS2s5xwubQlm7OHUzOgSKiqC4dzKUL93l6OATb5ejXwp7fiOup2eaoSwRDs5oo6bgloheQ/Rttsm//7ignhvpuTb6pvsJQi6N4W6bJM50IM4+8/JxJdl9H0zIJylCMa+gczlCjjW7XZZhY5E/FWYS+z4n6AB1cf6M/NbPCHVvZviJOblSnB6KT4CA0ACNvdWMfEHMEkD7D0y8jKOK63QYkbQhxbZBnW6nzCYpGHeSO771AMNcmABeBy+B/S+3AZDPe+4O3+yNKFEYc+AUxo4G+SaNu1jR09/n9GNBUrcAh+Lqg5Bl9J7BoVQz0eZDilkVXEB8NN9hCWL3oBI+ACPKWbL9dISxoiVleXD1ZPV8gVoWf8HhPPRlq8heeWumBIhhPX0v95fHZnkHzEaw5aCqa+VsXcwgpIZr+eUMWqDenQew55TzwVinoPCPOJs6ASErU+JboqM7M4HsiXtjvjkCCHi1ZI9I/BN3HYQlKHfO56pucouqw6zXSz2lbknoLlAVHsgERxY4Wgsa64Zh+PCYUBpRoUW38z3V+VT+TX8XF0Wf+pvtE+xcTSWiPtsUuq/T2m6cZWC2mc2neUZ/951g67T5/8DT2eTvq2LqnE/1Z6pg25+pGvtDC76hr+VrzReSjaqKZa8De3huS1xYPlDjOJ1NXw8WfBgGZuztqKGOL5N4MK7yqhdojC+fvNKk19CIzC0tKWi1DrpDvrZZrOQfPEDBdvaHb7Um5dykeSY739gAGAmL45Rnw0OgsuRoUpT7aXivKeoduOQ2llRqs36iamdai589uQZ4zzfCScjFPJ8HClssUxv1hluVE2rMTy/6sS5P/8djL5PhMS3BnCam8CgjKvrwJXydKIa4NXFnaA5IObeCs2RZdhQ+P78tWBdCD2+yM7GZaYocvbm2Cj7dxNnEKG5EBg3dHwgs1zdwXgAPQ8Ias3DCHjxtFq+v3uuC30lCwrjO/DTz/sPZtrSNnzFcrJGd+UJ1Yr2tr/2u7gMesi/IsLvo9Vim34IdS++x2kQN14UkO1VhYY75/IWSwk7NK8SMKTwQ0iBdlYwe56r1U1r/WNkU1rCYXXnGwQ6Z4VrArCa74Ulmf0pOJ1+AS0alo3JZI0yZyPlIYLDqXRClC2JbGXv57772Cf6Dku4lcjSJr4/Bq5Ay+CmbI/ygnXbdSNl7bBTd2Urhw6Vb2HiwTkR9+Prn/fq7k9WTTlgcLNkyhV1bPj4rW9V6HXFEnfmVCjjRgfeBowUngvHqOBp3b/JxmEQFd2dQgngGBZ2+xVUIhOwZUznfT7CJagI2JwzVJCe0UDoPcm2MtJylaKICgPAoBibawH5OhzKab7N8obteO7+d3T2/WqCrRDREuaVLb1tRQAf4hXDAgSPEqv0/Yft2IX3lsJXuexRcvGn359jXEQPtXNYaJ+At+dRw3djV8y7umb+lCuaMS6VIXdrzcmiGlYRwNLyyzEPsxyubSdhn6/0tVgvuMf44e18pX8BbyY6BxWl7cXBkiL2kGt+9+aGDH4Jc0UCeYAoGQTkz8ZlNVyu1XBk0t3rnRPmQfSAIMjecnJVLvVLRZ6JjnWJ2ZVA7rCbepyYilbtFqycLOceynMskUTViSJ7S7PWCrUZbsWuolcHTuTueKFkZVOlNZx9gdUfcFRCWq5KAsncpmEqWUIgCEuYBspP0W7BfyqDz/Wog+HDGeJa3Fnm//dkQtkjy/StfRBexfP9mKVSamKzGSUO08Wbb4aNZhCwsVFN8lBs1DqCONudrR03NhUxnJl6uCK4RaVXU9fYola9YXkTdoifX1tfQ+uZphPiguKfXV970faqWd//AG0UMlie4XXwn92kUSMOGxEtdbr5bRsnJZR+VVkm1ry0WZ2NLWMWSH5Y3GfWLfonvB8RSH9xADcef/kz/aKhlxqxyHIelY87Ur+t8OeVObmUF3jIpeG9XUtHnk/TI06bxhDmFJfMg9L0/YbbiE/l2T5H/CTCoWqgVPIXEfAtqk5tZ2R2K3v6Vku3p6p1xEx/lavDsrQNNa6GKD+gYWh1TWdRCTygwAR8z1Lb9dzdjuwhcIQIHNny9peSi4up5D4PvXtvGCZfmBt3z4Q94MJRw3ffpZCeh89s/WbPVQ7eEW3oU4shQZ2m3B0mAIvYmYUbGz8kaEB2N9zy92DaEOcQHA0Aa+kC1kib/Zh0ZmVjHMOFMYBezkkUbcliyTzH8J+eGg3KOkS0x9IwwiRVMKySY4HzllEH6knFDxOlikkYzLZ8v5/nf5OX8+mr8OFDEiOBz7JIzh3Pw4ICv7FrKuCH7wAevX7eEjP529Y7dtNJ209HDiw3JiUoySXC269EEs1iaoHJM9/b2NFj80CKrf2+9HskAtQMtIPtDhQOa27gBQKqg3GuEraRNoD5y9vA97Y7VQrOdRQ6U3Sas7S194OSpq3hDU1us7a4y2Ky/AspNFpfbJCkyODh4gQIIjNPc5mv2eUAAAAAAAAAAAAACA0UFyMt:
```
