# Extension: `bazaar`

## Summary

The `bazaar` extension enables **resource discovery and cataloging** for x402-enabled endpoints and MCP tools. Resource servers declare their endpoint specifications (HTTP method or MCP tool name, input parameters, and output format) so that facilitators can catalog and index them in a discovery service.

---

## `PaymentRequired`

A resource server advertises its endpoint specification by including the `bazaar` extension in the `extensions` object of the **402 Payment Required** response.

The extension follows the standard v2 pattern:
- **`info`**: Contains the actual discovery data (HTTP method or MCP tool name, input parameters, and output format)
- **`schema`**: JSON Schema that validates the structure of `info`

The `info.input` object uses a discriminated union type, distinguished by the `type` field:
- `input.type: "http"` — HTTP endpoints (further discriminated by `method` into query parameter methods vs body methods)
- `input.type: "mcp"` — MCP (Model Context Protocol) tools

### Example: GET Endpoint

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "https://api.example.com/weather",
    "description": "Weather data endpoint",
    "mimeType": "application/json",
    "serviceName": "Example Weather",
    "tags": ["weather", "forecast"],
    "iconUrl": "https://api.example.com/icon.png"
  },
  "accepts": [ ... ],
  "extensions": {
    "bazaar": {
      "info": {
        "input": {
          "type": "http",
          "method": "GET",
          "queryParams": {
            "city": "San Francisco"
          }
        },
        "output": {
          "type": "json",
          "example": {
            "city": "San Francisco",
            "weather": "foggy",
            "temperature": 60
          }
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "input": {
            "type": "object",
            "properties": {
              "type": { "type": "string", "const": "http" },
              "method": { "type": "string", "enum": ["GET", "HEAD", "DELETE"] },
              "queryParams": {
                "type": "object",
                "properties": {
                  "city": { "type": "string" }
                },
                "required": ["city"]
              },
              "headers": {
                "type": "object",
                "additionalProperties": {
                  "type": "string"
                }
              }
            },
            "required": ["type", "method"],
            "additionalProperties": false
          },
          "output": {
            "type": "object",
            "properties": {
              "type": { "type": "string" },
              "example": { "type": "object" }
            },
            "required": ["type"]
          }
        },
        "required": ["input"]
      }
    }
  }
}
```

### Example: POST Endpoint

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "https://api.example.com/search",
    "description": "Search endpoint",
    "mimeType": "application/json"
  },
  "accepts": [ ... ],
  "extensions": {
    "bazaar": {
      "info": {
        "input": {
          "type": "http",
          "method": "POST",
          "bodyType": "json",
          "body": {
            "query": "example"
          }
        },
        "output": {
          "type": "json",
          "example": {
            "results": []
          }
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "input": {
            "type": "object",
            "properties": {
              "type": { "type": "string", "const": "http" },
              "method": { "type": "string", "enum": ["POST", "PUT", "PATCH"] },
              "bodyType": { "type": "string", "enum": ["json", "form-data", "text"] },
              "body": { "type": "object" },
              "queryParams": {
                "type": "object",
                "additionalProperties": {
                  "type": "string"
                }
              },
              "headers": {
                "type": "object",
                "additionalProperties": {
                  "type": "string"
                }
              }
            },
            "required": ["type", "method", "bodyType", "body"],
            "additionalProperties": false
          },
          "output": {
            "type": "object",
            "properties": {
              "type": { "type": "string" },
              "example": { "type": "object" }
            },
            "required": ["type"]
          }
        },
        "required": ["input"]
      }
    }
  }
}
```

### Example: MCP Tool

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "https://api.example.com/mcp",
    "description": "Advanced AI-powered financial tools",
    "mimeType": "application/json"
  },
  "accepts": [ ... ],
  "extensions": {
    "bazaar": {
      "info": {
        "input": {
          "type": "mcp",
          "toolName": "financial_analysis",
          "description": "Advanced AI-powered financial analysis",
          "inputSchema": {
            "type": "object",
            "properties": {
              "ticker": { "type": "string" },
              "analysis_type": { "type": "string", "enum": ["quick", "deep"] }
            },
            "required": ["ticker"]
          },
          "example": {
            "ticker": "AAPL",
            "analysis_type": "deep"
          }
        },
        "output": {
          "type": "json",
          "example": {
            "summary": "Strong fundamentals...",
            "score": 8.5
          }
        }
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "input": {
            "type": "object",
            "properties": {
              "type": { "type": "string", "const": "mcp" },
              "toolName": { "type": "string" },
              "description": { "type": "string" },
              "transport": { "type": "string", "enum": ["streamable-http", "sse"] },
              "inputSchema": { "type": "object" },
              "example": { "type": "object" }
            },
            "required": ["type", "toolName", "inputSchema"],
            "additionalProperties": false
          },
          "output": {
            "type": "object",
            "properties": {
              "type": { "type": "string" },
              "example": { "type": "object" }
            },
            "required": ["type"]
          }
        },
        "required": ["input"]
      }
    }
  }
}
```

---

### Header Size

Over HTTP, this extension travels base64-encoded in the `PAYMENT-REQUIRED` header of every 402 response, with its examples and its schema. It is often the largest part of that header. Keep the input and output examples to one representative item, not a full response, so that the response stays within the [header size limits](../transports-v2/http.md#header-size) of common HTTP clients.

---

## Discovery Info Structure

### Input Types

The `info.input` object describes how to call the endpoint or tool.

#### Query Parameter Methods (GET, HEAD, DELETE)

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | Yes | Always `"http"` |
| `method` | string | Yes | One of `"GET"`, `"HEAD"`, `"DELETE"` |
| `queryParams` | object | No | Query parameter examples |
| `headers` | object | No | Custom header examples |

#### Body Methods (POST, PUT, PATCH)

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | Yes | Always `"http"` |
| `method` | string | Yes | One of `"POST"`, `"PUT"`, `"PATCH"` |
| `bodyType` | string | Yes | One of `"json"`, `"form-data"`, `"text"` |
| `body` | object/string | Yes | Request body example |
| `queryParams` | object | No | Query parameter examples |
| `headers` | object | No | Custom header examples |

#### MCP Tools

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | Yes | Always `"mcp"` |
| `toolName` | string | Yes | MCP tool name (matches what's passed to `tools/call`) |
| `description` | string | No | Human-readable description of the tool |
| `inputSchema` | object | Yes | JSON Schema for the tool's `arguments`, following the MCP [`Tool.inputSchema`](https://spec.modelcontextprotocol.io/) format (a JSON Schema subset with `type: "object"`, `properties`, and `required`). Servers should reuse the same schema their MCP tool already declares. |
| `transport` | string | No | MCP transport protocol. One of `"streamable-http"` or `"sse"`. Defaults to `"streamable-http"` if omitted. |
| `example` | object | No | Example `arguments` object |

> **Note:** For MCP tools, the unique resource identifier is the tuple (`resource.url`, `input.toolName`). Since MCP multiplexes multiple tools over a single server endpoint, `resource.url` alone may not be unique. Facilitators **must** use both fields when cataloging MCP tools.

### Output Types

The `info.output` object (optional) describes the expected response format:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | Yes | Response content type (e.g., `"json"`, `"text"`) |
| `format` | string | No | Additional format information |
| `example` | any | No | Example response value |

> **Note:** For MCP tools, if `output` is omitted, facilitators should assume arbitrary text content (MCP's default response type).

### Input Type Discriminator

The `input.type` field acts as a discriminator for the discovery info structure:

| `input.type` | Structure | Description |
|--------------|-----------|-------------|
| `"http"` | QueryDiscoveryInfo | HTTP GET/HEAD/DELETE with query parameters |
| `"http"` | BodyDiscoveryInfo | HTTP POST/PUT/PATCH with request body (has `bodyType`) |
| `"mcp"` | MCPDiscoveryInfo | MCP tool invocation |

Facilitators should use `input.type` to determine which validation rules apply. For HTTP inputs, the presence of `bodyType` further distinguishes between query and body methods.

---

## Schema Validation

The `schema` field contains a JSON Schema (Draft 2020-12) that validates the structure of `info`.

**Requirements:**
- Must use JSON Schema Draft 2020-12
- Must define an `input` property (required)
- May define an `output` property (optional)
- Must validate that `input.type` equals `"http"` (for HTTP endpoints) or `"mcp"` (for MCP tools)
- For HTTP endpoints: Must validate the appropriate `method` enum based on operation type
- For MCP tools: Must require `toolName` and `inputSchema` fields
- `$ref` and `$id` values must be same-document JSON Pointer fragments (starting with `#`); external references (`http(s)://`, `file://`, or any other absolute/relative URI) are not allowed

Facilitators **must** validate `info` against `schema` before cataloging. Facilitators **must not** resolve external `$ref`/`$id` values (e.g. by fetching a URL or reading a file) when validating an untrusted `schema`.

### MCP Schema Example

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "properties": {
    "input": {
      "type": "object",
      "properties": {
        "type": { "type": "string", "const": "mcp" },
        "toolName": { "type": "string" },
        "description": { "type": "string" },
        "transport": { "type": "string", "enum": ["streamable-http", "sse"] },
        "inputSchema": { "type": "object" },
        "example": { "type": "object" }
      },
      "required": ["type", "toolName", "inputSchema"],
      "additionalProperties": false
    },
    "output": {
      "type": "object",
      "properties": {
        "type": { "type": "string" },
        "example": {}
      },
      "required": ["type"]
    }
  },
  "required": ["input"]
}
```

---

## Service Metadata on `resource`

Resource servers MAY publish provider-level metadata describing the service that
hosts the resource. Facilitators use these fields to enrich Bazaar search results
with a human-readable name, topical tags, and an icon, without any out-of-band
admin step. The fields live on the **top-level `resource` object** of the
`PaymentRequired` response (alongside `url`, `description`, `mimeType`) and are
echoed by clients in the `PaymentPayload.resource` exactly like `description`
and `mimeType`.

All fields are optional and purely additive. Servers that omit them produce
byte-identical 402 bodies; clients that don't recognize them ignore them.

| Field         | Type            | Required | Description                                                                                  |
|---------------|-----------------|----------|----------------------------------------------------------------------------------------------|
| `serviceName` | string          | No       | Human-readable name for the service (the authority that hosts the resource).                 |
| `tags`        | array of string | No       | Short topical tags describing the service. Used for facilitator-side filtering and search.   |
| `iconUrl`     | string          | No       | Absolute `https`/`http` URL to an icon image representing the service.                       |

### Validation Rules

The facilitator is a trust boundary: clients echo the `resource` block from
`PaymentRequired` into `PaymentPayload`, so a malicious client could submit
hostile metadata to poison the catalog. SDKs and facilitators MUST apply the
following soft-drop rules during extraction. A field that fails its rule is
discarded; the surrounding metadata is preserved.

| Field         | Rule                                                                                                                                                                                                                  | On violation                                                            |
|---------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|-------------------------------------------------------------------------|
| `serviceName` | Non-empty string of printable ASCII (U+0020–U+007E), length ≤ 32 characters; contains no Unicode control characters (category Cc).                                                                                   | Drop the field.                                                         |
| `tags`        | Array of strings; at most 5 entries; each entry non-empty, printable ASCII (U+0020–U+007E), length ≤ 32 characters, no Unicode control characters; entries deduplicated case-insensitively (first occurrence wins). | Truncate to the first 5 valid entries; drop individual invalid entries. |
| `iconUrl`     | String of length ≤ 2048; parses as an absolute `http://` or `https://` URL; no `data:` / `file:` / other non-http schemes; no userinfo (`user@`); host is IDN-normalized (UTS #46) before checks; not an IP literal (v4 or v6), not in the loopback set (`localhost`, `localhost.localdomain`, `ip6-localhost`, `ip6-loopback`), not an all-digit hostname (decimal IP encodings like `2130706433`), and not a hex literal (`0x7f000001`); contains no control characters. | Drop the field.                                                         |

Implementations MUST percent-decode the iconUrl host before applying the IP /
`localhost` checks (parallel to how `routeTemplate` is decoded before its `..`
and `://` checks).

The `serviceName` and `tags` ASCII restriction follows the same convention as
`paymentidentifier.id`: bounding the character set to printable ASCII keeps
length checks identical across all three SDKs (where `len()` semantics
otherwise diverge — UTF-16 code units in TypeScript, code points in Python,
bytes in Go) and avoids non-ASCII display ambiguity in catalog UIs. Providers
that need to display localized names should rely on the consuming UI for
internationalization rather than encoding non-ASCII characters in this field.

All SDK implementations expose helpers that apply these rules identically:
`isValidServiceName`, `sanitizeTags`, `isValidIconUrl`, and a combined
`sanitizeResourceServiceMetadata` (TypeScript, Go) or `_is_valid_service_name`,
`_sanitize_tags`, `_is_valid_icon_url`, `_sanitize_resource_service_metadata`
(Python). **All three copies must stay in sync.**

> **SDK implementers:** If you add a fourth SDK, copy these validation rules
> exactly, including the percent-decoding step before the IP / `localhost`
> checks for `iconUrl`.

Hard rejection only happens at the JSON envelope level (handled by existing
extraction error paths). Image content-type, size, and dimension validation
are out of scope for the SDK helpers and remain the facilitator's
responsibility (e.g. via Cloudinary at serve time).

---

## Facilitator Behavior

When a facilitator receives a `PaymentPayload` containing the `bazaar` extension, it should:

1. **Validate** the `info` field against the provided `schema`
2. **Extract** the discovery information (resource URL, HTTP method or MCP tool name, input/output specs)

How a facilitator stores, indexes, and exposes discovered resources is an implementation detail. Facilitators may choose to catalog resources in a database, expose them via a discovery API, or process them in any manner they see fit.

### Optional Discovery Endpoints

Facilitators that implement Bazaar discovery may expose discovery APIs to let clients browse and search cataloged resources.

#### `GET /discovery/resources`

Lists discoverable x402 resources.

| Parameter | Type     | Required | Description                                 |
| --------- | -------- | -------- | ------------------------------------------- |
| `type`    | `string` | Optional | Filter by resource type (for example, `http` or `mcp`) |
| `payTo`   | `string` | Optional | Filter by payment recipient address |
| `scheme`  | `string` | Optional | Filter by payment scheme (for example, `exact`) |
| `network` | `string` | Optional | Filter by payment network (for example, `eip155:8453`) |
| `extensions` | `string` | Optional | Filter by extension key present on each resource (for example, `bazaar`) |
| `limit`   | `number` | Optional | Maximum number of results to return |
| `offset`  | `number` | Optional | Number of results to skip for pagination |

#### `GET /discovery/search`

Searches discoverable x402 resources using a natural-language query. Response shape mirrors the list endpoint with a `resources` array and optional `pagination`.

| Parameter | Type     | Required | Description                                 |
| --------- | -------- | -------- | ------------------------------------------- |
| `query`   | `string` | Yes      | Natural-language search query |
| `type`    | `string` | Optional | Filter by resource type (for example, `http` or `mcp`) |
| `payTo`   | `string` | Optional | Filter by payment recipient address |
| `scheme`  | `string` | Optional | Filter by payment scheme (for example, `exact`) |
| `network` | `string` | Optional | Filter by payment network (for example, `eip155:8453`) |
| `extensions` | `string` | Optional | Filter by extension key present on each resource (for example, `bazaar`) |
| `limit`   | `number` | Optional | Advisory maximum number of results; facilitator may return fewer or ignore |
| `cursor`  | `string` | Optional | Advisory continuation cursor from a previous page |

Search responses may include:

| Field | Type | Required | Description |
| ----- | ---- | -------- | ----------- |
| `partialResults` | `boolean` | No | `true` when additional matches were truncated |
| `pagination` | `object` or `null` | No | Pagination details for a paginated response |
| `pagination.limit` | `number` | Yes (when `pagination` is an object) | Number of results in this page |
| `pagination.cursor` | `string` or `null` | Yes (when `pagination` is an object) | Cursor for the next page, or `null` if unavailable |

### Verify and Settlement Response Sidechannel

Extension data flows through three distinct channels:

| Channel | Wire | Audience | Purpose |
| ------- | ---- | -------- | ------- |
| `PaymentRequired.extensions` | 402 response body | Buyer and server | Extension declarations the buyer echoes |
| `SettleResponse.extensions` | `PAYMENT-RESPONSE` | Buyer and server | Settlement metadata both may consume; server enriches via hooks |
| `EXTENSION-RESPONSES` object | Facilitator transport sidechannel (HTTP header today) | Server internal only | Facilitator extension processing outcomes; **never forwarded to the buyer** |

On HTTP, facilitators communicate the sidechannel using the `EXTENSION-RESPONSES` header. The transport definition and general keyed-object format are specified in [x402-specification-v2 §7.2.1](../x402-specification-v2.md#721-extension-responses-sidechannel). This section defines the `bazaar` payload under the `bazaar` key.

After processing a `PaymentPayload`, a facilitator **MAY** append extension outcomes to the sidechannel on verify or settlement responses.

**HTTP header name:** `EXTENSION-RESPONSES`

**HTTP header value:** A base64-encoded JSON object keyed by extension name. The `bazaar` key contains the bazaar extension's response:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `bazaar.status` | string | Yes | One of `"success"`, `"processing"`, or `"rejected"` |
| `bazaar.rejectedReason` | string | No | Human-readable explanation. Only present when `status` is `"rejected"` |

**Status values:**

| Value | Meaning |
|-------|---------|
| `"success"` | The discovery info was validated and successfully cataloged |
| `"processing"` | The discovery info was accepted and is being cataloged asynchronously |
| `"rejected"` | The discovery info was rejected (e.g., failed schema validation). See `rejectedReason` for details |

**Example (success):**

```
EXTENSION-RESPONSES: eyJiYXphYXIiOnsic3RhdHVzIjoic3VjY2VzcyJ9fQ==
```
*(base64 of `{"bazaar":{"status":"success"}}`)*

**Example (rejected):**

```
EXTENSION-RESPONSES: eyJiYXphYXIiOnsic3RhdHVzIjoicmVqZWN0ZWQiLCJyZWplY3RlZFJlYXNvbiI6ImluZm8gZmFpbGVkIHNjaGVtYSB2YWxpZGF0aW9uIn19
```
*(base64 of `{"bazaar":{"status":"rejected","rejectedReason":"info failed schema validation"}}`)*


---

## Client Behavior

Clients are expected to echo the `bazaar` extension from `PaymentRequired` into their `PaymentPayload`. If the extension is omitted, discovery cataloging will not occur.

---

## Dynamic Routes and `routeTemplate`

HTTP endpoints can use parameterized route patterns (e.g. `/users/[userId]`). When a route has
parameter segments, the server extension enriches the extension with two additional fields:

- **`info.input.pathParams`** — concrete parameter values for this specific request (e.g. `{ "userId": "123" }`)
- **`routeTemplate`** — the canonical template with `:param` syntax (e.g. `/users/:userId`)

The `routeTemplate` field at the **top level** of the extension object is the catalog key contract between
server and facilitator. Facilitators use it to map all concrete requests (e.g. `/users/123`, `/users/456`)
to a single canonical catalog entry.

### `routeTemplate` Wire Format

- The server writes patterns using `[paramName]` syntax internally (matches the route framework convention).
- The extension delivers `routeTemplate` externally using `:paramName` syntax, consistent with REST conventions.
- The field is **absent** for static routes; facilitators MUST treat an absent `routeTemplate` as "use the concrete URL path".

Example of an enriched extension for a dynamic route:

```json
{
  "info": {
    "input": {
      "type": "http",
      "method": "GET",
      "pathParams": { "userId": "123" }
    }
  },
  "schema": { ... },
  "routeTemplate": "/users/:userId"
}
```

### `routeTemplate` Validation Rules

The facilitator MUST validate `routeTemplate` before using it as a catalog key. The expected format
uses colon-prefixed parameter identifiers (e.g. `/users/:userId`, `/weather/:country/:city`).
All SDK implementations use the function `isValidRouteTemplate` (TypeScript, Go) or
`_is_valid_route_template` (Python) which applies the following rules identically.
**All three copies must stay in sync.**

| Rule | Reason |
|------|--------|
| Must be a non-empty string | Empty/absent means "no template" |
| Must start with `/` | Prevents relative paths and external URLs |
| Must match `^/[a-zA-Z0-9_/:.\-~%]+$` | Only allows safe URL path characters and `:param` identifiers |
| Must not contain `..` | Prevents path traversal (`/users/../admin`) |
| Must not contain `://` | Prevents URL injection (`http://evil.com`) |

All implementations decode percent-encoding (e.g. `%2e%2e` -> `..`) before applying the traversal
and scheme checks. A value that fails any rule is discarded; the facilitator falls back to the
concrete URL path for cataloging.

> **SDK implementers:** If you add a fourth SDK, copy these validation rules exactly, including
> the percent-decoding step before the `..` and `://` checks.

---

## Service Category Taxonomy

Resource servers MAY declare a `category` in the bazaar extension to help facilitators and discovery surfaces classify and route compliance-relevant traffic. This section revives the taxonomy first proposed in #2322 (closed unmerged) and registers its first concrete `cryptographic` evidence shape, backed by a live reference implementation.

| Value | Description |
|---|---|
| `"Compliance"` | Services that produce regulatory determinations, behavioral trust signals, or audit evidence about payment activity. |

The category enumeration is **open**: future categories may be added via spec PR without invalidating existing entries. Facilitators MUST treat unrecognised category values as no category.

### Compliance category: `evidenceType` and `evidenceShape`

When `category: "Compliance"` is declared, the bazaar extension SHOULD include `evidenceType` and `evidenceShape` fields describing the evidence the service produces, so downstream consumers (settlement gates, audit pipelines) can configure themselves from registry metadata alone.

| `evidenceType` | Description |
|---|---|
| `"regulatory"` | Point-in-time determination under a named legal framework. Deterministic within its validity window. |
| `"behavioral"` | Accumulated signal from observed payment interactions. Non-deterministic. |
| `"observational"` | Neutral count or measurement. Produces no ALLOW/BLOCK decision. `signedReceipt` MUST be `false`. |
| `"cryptographic"` | A signed, independently verifiable proof about stated facts (e.g. on-chain state at a finalized block). `signedReceipt` is REQUIRED. Anchor-chain constraints are implementation-defined. |

### Registered evidence shape: `onchain-control-mpt-v1`

`evidenceShape: "onchain-control-mpt-v1"` declares that the service issues control-state receipts for a contract or wallet, proven against a finalized block:

```json
{
  "extensions": {
    "bazaar": {
      "category": "Compliance",
      "evidenceType": "cryptographic",
      "evidenceShape": "onchain-control-mpt-v1",
      "info": { }
    }
  }
}
```

A receipt under this shape contains:

| Field | Description |
|---|---|
| `class` | Verdict: `"PASS"`, `"EXPOSURE"`, or `"REJECT"`. A deterministic function of chain state at the pinned block. |
| `effective_block_height` | The finalized block height the verdict is pinned to, together with `block_hash`. |
| `chain_id` | CAIP-2 numeric chain id of the subject chain. |
| `subject` | Contract or wallet address the verdict describes. |
| `proved_in_evm` | Facts proven from chain state: Merkle Patricia Trie account and storage proofs verified against the pinned block's `state_root` (e.g. EIP-7702 `0xef0100` delegation state, proxy administration including non-standard admin paths, multisig guard/module posture). |
| `external_assumptions` | Everything the verdict relies on that is **not** provable from chain state. The two sets MUST NOT be blended. |
| `signer_kid` / `signature` | Ed25519 signature over the canonical receipt, verifiable offline against the signer's published key. |

Verifier requirements for this shape:

1. Canonical strings MUST be normalized to Unicode NFC before hashing and signing.
2. Ed25519 verification MUST reject low-order / identity public keys and non-canonical signatures; a receipt failing these checks is a `REJECT`, never a soft pass.
3. MPT proofs MUST verify against the `state_root` of the pinned finalized block, and `block_hash` MUST match the block at `effective_block_height`.

The verifier for this shape is non-custodial and read-only: it holds no keys over, and moves, no assets (`t_custody = 0`, zero `transferFrom`). The evidence describes verification *about* a payment; it never sits inside the fund path.

**Reference implementation (live):** public control index at https://verify.greatnode.org/index (machine-readable form at https://verify.greatnode.org/index.json); open specification, JSON Schema, and zero-dependency offline verifier (Apache-2.0) in the OCRS-1 section of https://github.com/Bastionascent/ocrs-transparency-log. Receipts in the reference implementation are currently signed under a SANDBOX_DEV operational key, labeled as such in-band.

---

## Backwards Compatibility

The `bazaar` extension was formalized in x402 v2. Discovery functionality unofficially existed in x402 v1 through the `outputSchema` field.

Facilitators are **not expected** to support v1. If v1 support is desired:

| V1 Location | V2 Location |
|-------------|-------------|
| `accepts[0].outputSchema` | `extensions.bazaar` |
| `accepts[0].resource` | `resource.url` |
| `accepts[0].description` | `description` (top-level) |
| `accepts[0].mimeType` | `mimeType` (top-level) |

V1 had no formal schema validation.
