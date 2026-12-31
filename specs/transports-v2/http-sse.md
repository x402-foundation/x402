# Transport: HTTP SSE (Server-Sent Events)

## Summary

The HTTP SSE transport extends the [HTTP transport](./http.md) for `text/event-stream` responses such as streaming LLM inference, live data feeds, and metered media. Because HTTP response headers flush before an SSE body streams, this transport delivers post-stream receipts and mid-stream payment challenges as SSE events, while clients submit mid-stream payments as plain HTTP `POST` requests.

This transport works with any x402 v2 scheme and requires no changes to facilitator APIs (`/verify`, `/settle`, `/supported`) or core schemas. Clients opt in explicitly so existing HTTP and non-x402 SSE clients keep working unchanged. What triggers each mid-stream charge (tokens, seconds, or bytes) is chosen by the resource server.

## Capability Negotiation

Clients supporting this transport MUST send `PAYMENT-STREAM: sse-v1` on the stream-opening HTTP request alongside `Accept: text/event-stream` (or the endpoint's streaming parameter, such as `"stream": true`).

If `PAYMENT-STREAM: sse-v1` is absent, the resource server MUST follow the standard [HTTP transport](./http.md) and MUST NOT emit `x402-payment-required` SSE events or open an unpaid `200 OK` stream that later challenges mid-stream.

## Payment Flow Overview

1. Client sends the opening request with `PAYMENT-STREAM: sse-v1`. If an opening payment is required, the server returns `402 Payment Required` with `PAYMENT-REQUIRED` and the client retries with `PAYMENT-SIGNATURE`.
2. Server runs the pre-resource step of the selected offer's resolved `paymentFlow` ([`x402-specification-v2.md`](../x402-specification-v2.md), section 6.1): `/verify` for `authorization`, or `/settle` for `upfront` and `escrow`.
3. Server responds `200 OK` with `Content-Type: text/event-stream`, `Cache-Control: no-store, no-transform`, `X-Accel-Buffering: no`, and `PAYMENT-STREAM-ID: <streamId>`. If the opening payment settled upfront, the server includes `PAYMENT-RESPONSE` in the HTTP headers.
4. Server streams application SSE events.
5. For metered streams, when another prepaid grant is needed, the server pauses application events, emits and flushes `event: x402-payment-required` (one active demand at a time, with strictly increasing `sequence` starting at `1`), and sends periodic `: keepalive` comments while waiting.
6. Client sends an HTTP `POST` to `paymentUrl` with `PAYMENT-SIGNATURE`, `PAYMENT-STREAM-ID`, and `PAYMENT-STREAM-SEQUENCE` while keeping the SSE connection open.
7. Server atomically claims `(streamId, sequence)`, settles via `/settle`, returns `200 OK` with `PAYMENT-RESPONSE`, SHOULD emit and flush `event: x402-payment-response`, and resumes application events.
8. If the client closes the SSE connection or no valid top-up arrives before `timeoutSeconds` expires, the server aborts upstream generation, emits no further demands, and closes the stream.

For opening payments settled after streaming (`authorization` or `escrow` finalization), the server settles according to the selected scheme before closing and emits `event: x402-payment-response` with `sequence: 0` before any application end sentinel (such as `data: [DONE]`).

For `exact`, the settlement amount is the agreed price. For `upto`, the server MUST set `paymentRequirements.amount` to actual usage, not exceeding the signed maximum. The server MUST preserve the client's signed authorization and add any settlement fields required by the network binding to `paymentPayload`.

## Payment Required Signaling

### Initial request

Before the stream opens, the server signals payment with HTTP `402 Payment Required` and the base64-encoded `PaymentRequired` object in `PAYMENT-REQUIRED`, as in the [HTTP transport](./http.md#payment-required-signaling). When `PAYMENT-STREAM: sse-v1` is present and the server meters strictly after opening, the server MAY open `200 OK` `text/event-stream` immediately and emit `event: x402-payment-required` before sending billable content.

### Mid-stream challenge

Once the SSE stream is open, the server requests a prepaid grant for the next stream interval using `event: x402-payment-required`. At most one demand MAY be outstanding on a stream at any time, and the server pauses billable application events until that demand settles.

**Mechanism**: Flushed SSE event `x402-payment-required`
**Data Format**: JSON object containing stream metadata and a v2 `PaymentRequired` object

| Field | Type | Required | Description |
| ----- | ---- | -------- | ----------- |
| `streamId` | `string` | Yes | Opaque ASCII token (`[A-Za-z0-9_-]`, 22 to 128 chars) with at least 128 bits of random entropy, matching `PAYMENT-STREAM-ID` |
| `sequence` | `integer` | Yes | Consecutive positive integer starting at `1` (`1, 2, 3, ...`) identifying this demand |
| `paymentUrl` | `string` | Yes | Static absolute `https://` URL (`http://` allowed for loopback testing) or `/`-prefixed same-origin path (MUST NOT be scheme-relative `//...`) |
| `timeoutSeconds` | `integer` | Yes | Positive integer seconds (`5` to `30` recommended) starting at event emission. Pause while the `settling` lease is held. Resume the remaining time when the lease ends if the demand is still outstanding. |
| `paymentRequired` | `PaymentRequired` | Yes | Standard v2 `PaymentRequired` object; every mid-stream `accepts[]` entry MUST resolve to `extra.paymentFlow: "upfront"` |

Mid-stream `accepts[]` entries MUST declare `"paymentFlow": "upfront"` in `extra` (schemes that cannot settle before delivery, such as `upto`, are valid on the opening payment only). Servers SHOULD use a static `paymentUrl` path (such as `/v1/x402/stream-pay`) rather than embedding `streamId` in the URL path, avoiding browser CORS preflight cache busting and keeping the secret `streamId` out of access logs.

**Example:**

```http
event: x402-payment-required
data: {"streamId":"str_9f3c7e2a8b1d40f6c5e2a19d84b7c0e3","sequence":1,"paymentUrl":"https://api.example.com/v1/x402/stream-pay","timeoutSeconds":15,"paymentRequired":{"x402Version":2,"error":"Payment required to continue stream","resource":{"url":"https://api.example.com/v1/chat/completions","description":"Streaming LLM response","mimeType":"text/event-stream"},"accepts":[{"scheme":"exact","network":"eip155:84532","amount":"500","asset":"0x036CbD53842c5426634e7929541eC2318f3dCF7e","payTo":"0x209693Bc6afc0C5328bA36FaF03C514EF312287C","maxTimeoutSeconds":60,"extra":{"name":"USDC","version":"2","paymentFlow":"upfront"}}]}}

```

Any opening payment covers only the opening grant. Mid-stream challenges MUST start at `sequence: 1` and charge only for incremental usage beyond prior grants.

## Payment Payload Transmission

### Initial request

Clients send the opening `PaymentPayload` in `PAYMENT-SIGNATURE`, as in the [HTTP transport](./http.md#payment-payload-transmission).

### Mid-stream top-up

To pay an `x402-payment-required` demand, the client sends an HTTP `POST` to `paymentUrl` while keeping the SSE stream open.

**Mechanism**: HTTP `POST` to `paymentUrl` with `PAYMENT-SIGNATURE`, `PAYMENT-STREAM-ID`, and `PAYMENT-STREAM-SEQUENCE` headers
**Data Format**: Base64-encoded `PaymentPayload` schema in `PAYMENT-SIGNATURE`; body MAY be empty or `{}`

**Example:**

```http
POST /v1/x402/stream-pay HTTP/1.1
Host: api.example.com
PAYMENT-SIGNATURE: eyJ4NDAyVmVyc2lvbiI6MiwicmVzb3VyY2UiOnsidXJsIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS5jb20vdjEvY2hhdC9jb21wbGV0aW9ucyIsImRlc2NyaXB0aW9uIjoiU3RyZWFtaW5nIExMTSByZXNwb25zZSIsIm1pbWVUeXBlIjoidGV4dC9ldmVudC1zdHJlYW0ifSwiYWNjZXB0ZWQiOnsic2NoZW1lIjoiZXhhY3QiLCJuZXR3b3JrIjoiZWlwMTU1Ojg0NTMyIiwiYW1vdW50IjoiNTAwIiwiYXNzZXQiOiIweDAzNkNiRDUzODQyYzU0MjY2MzRlNzkyOTU0MWVDMjMxOGYzZENGN2UiLCJwYXlUbyI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsIm1heFRpbWVvdXRTZWNvbmRzIjo2MCwiZXh0cmEiOnsibmFtZSI6IlVTREMiLCJ2ZXJzaW9uIjoiMiIsInBheW1lbnRGbG93IjoidXBmcm9udCJ9fSwicGF5bG9hZCI6eyJzaWduYXR1cmUiOiIweDJkNmE3NTg4ZDZhY2NhNTA1Y2JmMGQ5YTRhMjI3ZTBjNTJjNmMzNDAwOGM4ZTg5ODZhMTI4MzI1OTc2NDE3MzYwOGEyY2U2NDk2NjQyZTM3N2Q2ZGE4ZGJiZjU4MzZlOWJkMTUwOTJmOWVjYWIwNWRlZDNkNjI5M2FmMTQ4YjU3MWMiLCJhdXRob3JpemF0aW9uIjp7ImZyb20iOiIweDg1N2IwNjUxOUU5MWUzQTU0NTM4NzkxYkRiYjBFMjIzNzNlMzZiNjYiLCJ0byI6IjB4MjA5NjkzQmM2YWZjMEM1MzI4YkEzNkZhRjAzQzUxNEVGMzEyMjg3QyIsInZhbHVlIjoiNTAwIiwidmFsaWRBZnRlciI6IjE3NDA2NzIwODkiLCJ2YWxpZEJlZm9yZSI6IjE3NDA2NzIxNTQiLCJub25jZSI6IjB4ZjM3NDY2MTNjMmQ5MjBiNWZkYWJjMDg1NmYyYWViMmQ0Zjg4ZWU2MDM3YjhjYzVkMDRhNzFhNDQ2MmYxMzQ4MCJ9fX0=
PAYMENT-STREAM-ID: str_9f3c7e2a8b1d40f6c5e2a19d84b7c0e3
PAYMENT-STREAM-SEQUENCE: 1
Content-Type: application/json

{}
```

Signature bytes above are illustrative placeholders. Before sending a mid-stream top-up, the client MUST:

1. Resolve `paymentUrl` against the final stream `response.url` and verify it shares the same origin unless another payment host is explicitly trusted. Forward opening application authentication headers (`Authorization`, cookies) only when `paymentUrl` is same-origin; MUST NOT send them cross-origin.
2. Disable redirects on the top-up `POST` (`redirect: "error"`) so `PAYMENT-SIGNATURE` cannot leak across origins or convert to `GET`.
3. Verify `accepted` against the client's per-payment and cumulative stream budget, and reject unexpected mid-stream changes to `payTo`, `asset`, or `network`.
4. For a new top-up, verify that `sequence` is strictly greater than the last sequence paid on `streamId`.
5. When retrying after a network error or `503`, reuse the original `streamId`, `sequence`, `PaymentPayload`, and `extensions["payment-identifier"].info.id` (if advertised), even if the SSE receipt has already arrived. Count the payment only once against the stream budget.

For a new top-up, the server MUST match `PAYMENT-STREAM-ID` (and any `streamId` embedded in `paymentUrl`) and `PAYMENT-STREAM-SEQUENCE` to the active demand, validate that `PaymentPayload.accepted` matches one of the demand's `accepts[]` entries (on `scheme`, `network`, `amount`, `asset`, `payTo`, and `extra.paymentFlow`), and claim the demand as described in [Atomic Claim and Idempotency](#atomic-claim-and-idempotency) before sending `{ "x402Version": 2, "paymentPayload": ..., "paymentRequirements": ... }` to `/settle` (omitting `/verify`, per `upfront` flow).

## Settlement Response Delivery

**Mechanism**: `PAYMENT-RESPONSE` header on HTTP responses (`200`, `402`, `503`), and flushed SSE event `x402-payment-response`
**Data Format**: Base64-encoded `SettlementResponse` in header; JSON object `{ streamId, sequence, settlementResponse }` in SSE data

| Field | Type | Required | Description |
| ----- | ---- | -------- | ----------- |
| `streamId` | `string` | Yes | Identifier of the stream |
| `sequence` | `integer` | Yes | `0` for post-stream opening settlement, or the matching mid-stream challenge `sequence` |
| `settlementResponse` | `SettlementResponse` | Yes | Standard v2 `SettlementResponse` object (`success`, `transaction`, `network`, optional `payer`, `errorReason`, `extra`) |

On a successful top-up `POST`, the server MUST return `200 OK` with `PAYMENT-RESPONSE` and SHOULD emit `event: x402-payment-response` on the SSE stream before resuming content. The `POST` response is authoritative; clients receiving both receipts MUST deduplicate by `(streamId, sequence)`.

When post-stream settlement (`sequence: 0`) runs after content has been sent, the server MUST emit `event: x402-payment-response` before closing the stream, whether `success` is `true` or `false` (carrying `errorReason`, `transaction`, and `network` on failure).

**Example (Successful Top-Up):**

```http
HTTP/1.1 200 OK
Content-Type: application/json
PAYMENT-RESPONSE: eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4MTIzNDU2Nzg5MGFiY2RlZjEyMzQ1Njc4OTBhYmNkZWYxMjM0NTY3ODkwYWJjZGVmMTIzNDU2Nzg5MGFiY2RlZiIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJwYXllciI6IjB4ODU3YjA2NTE5RTkxZTNBNTQ1Mzg3OTFiRGJiMEUyMjM3M2UzNmI2NiJ9

{}
```

**Example (In-Stream SSE Receipt):**

```http
event: x402-payment-response
data: {"streamId":"str_9f3c7e2a8b1d40f6c5e2a19d84b7c0e3","sequence":1,"settlementResponse":{"success":true,"transaction":"0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef","network":"eip155:84532","payer":"0x857b06519E91e3A54538791bDbb0E22373e36b66"}}

```

**Example (Failed Top-Up):**

```http
HTTP/1.1 402 Payment Required
Content-Type: application/json
PAYMENT-RESPONSE: eyJzdWNjZXNzIjpmYWxzZSwiZXJyb3JSZWFzb24iOiJpbnN1ZmZpY2llbnRfZnVuZHMiLCJ0cmFuc2FjdGlvbiI6IiIsIm5ldHdvcmsiOiJlaXAxNTU6ODQ1MzIiLCJwYXllciI6IjB4ODU3YjA2NTE5RTkxZTNBNTQ1Mzg3OTFiRGJiMEUyMjM3M2UzNmI2NiJ9

{}
```

### Atomic Claim and Idempotency

Top-up `POST` requests may reach a different replica than the one holding the SSE connection. Servers running multiple instances MUST share an atomic store for demand state. The server MUST perform the lookup and claim in steps 1 and 2 atomically, checking `(streamId, sequence)` for existing payments **before** checking whether the stream is open. Compare payloads by decoded JSON equality, ignoring base64 encoding and key order.

1. If a stored payment has a different `PaymentPayload`, return `409 Conflict`. For an identical payload, return the following result without issuing another `/settle`, even after the stream closes:
   - Settled: `200 OK` with the cached `PAYMENT-RESPONSE`.
   - Still settling: `503 Service Unavailable` with `Retry-After`.
   - Pending: `503 Service Unavailable` with `Retry-After` and the stored `PAYMENT-RESPONSE` carrying `settlement_pending`.
2. Otherwise, if the stream is closed, unknown, or expired, return `404` or `410` without settling. For an open stream, claim only the active demand. Hold a `settling` lease that pauses `timeoutSeconds` until `/settle` completes.
3. If the facilitator returns `settlement_pending`, persist the pending response, including `transaction` and `network`, and return the pending response described in step 1. The client MUST reconcile or retry the identical payload rather than signing a new payment. The server SHOULD reconcile the pending `transaction` before reporting a terminal failure.
4. On terminal failure (`402`), release the `settling` lease so the client may submit a corrected payment while the demand remains active.

## Header and Event Summary

| Name | Carrier | Direction | Description |
| ---- | ------- | --------- | ----------- |
| `PAYMENT-STREAM` | HTTP header | Client → Server | Capability opt-in (`sse-v1`) on the stream-opening request |
| `PAYMENT-REQUIRED` | HTTP header | Server → Client | Base64-encoded `PaymentRequired` on initial `402` |
| `PAYMENT-SIGNATURE` | HTTP header | Client → Server | Base64-encoded `PaymentPayload` on opening request or top-up `POST` |
| `PAYMENT-RESPONSE` | HTTP header | Server → Client | Base64-encoded `SettlementResponse` on opening `200` or top-up `200`/`402`/`503` |
| `PAYMENT-STREAM-ID` | HTTP header | Both | Server-issued stream ID on `200` SSE start and client top-up `POST` |
| `PAYMENT-STREAM-SEQUENCE` | HTTP header | Client → Server | Challenge sequence number on top-up `POST` |
| `x402-payment-required` | SSE event | Server → Client | Mid-stream payment demand |
| `x402-payment-response` | SSE event | Server → Client | In-stream or post-stream `SettlementResponse` |
| `x402-payment-error` | SSE event | Server → Client | Terminal transport error when no `SettlementResponse` applies |

All transport SSE events use the `x402-` prefix to avoid colliding with application events. Clients MUST ignore unrecognized `x402-*` event names rather than delivering them as application content. Gateways proxying untrusted upstream streams MUST strip any upstream `x402-*` events.

### Framing, proxies, and browsers

- Servers MUST send `Cache-Control: no-store, no-transform` and `X-Accel-Buffering: no` on SSE responses, flush every `x402-*` frame immediately, and emit periodic SSE comment heartbeats (`: keepalive\n\n`) while paused so proxies do not buffer challenges or drop idle connections.
- Servers MUST NOT set SSE `id:` fields on `x402-*` frames; paid streams are non-resumable on transport reconnect, and clients MUST NOT auto-replay opening `PAYMENT-SIGNATURE` headers on reconnect.
- Clients MUST parse multi-line `data:` fields, CRLF line endings, and SSE comments per the WHATWG SSE specification.
- Browser `EventSource` cannot send custom headers, so browser clients SHOULD use `fetch()` with `response.body.getReader()` over HTTP/2+ (avoiding HTTP/1.1's per-host connection limit). Resource servers reachable from browsers SHOULD follow the [HTTP transport CORS rules](./http.md#browser-clients), allow `POST` in `Access-Control-Allow-Methods`, include `PAYMENT-STREAM`, `PAYMENT-STREAM-ID`, and `PAYMENT-STREAM-SEQUENCE` in `Access-Control-Allow-Headers`, expose `PAYMENT-STREAM-ID`, `PAYMENT-RESPONSE`, and `Retry-After` in `Access-Control-Expose-Headers`, and return CORS headers on every status code (`200`, `400`, `402`, `404`, `409`, `410`, `503`).

## Error Handling

### Top-up HTTP responses

| Condition | HTTP Status | Description |
| --------- | ----------- | ----------- |
| Payment settled | `200` | Top-up settled (or exact retry of stored settlement); returns `PAYMENT-RESPONSE` |
| Malformed request | `400` | Invalid headers, missing required `payment-identifier`, or undecodable payload |
| Payment failed | `402` | Terminal verification or settlement refusal; returns failure `PAYMENT-RESPONSE` (or `PAYMENT-REQUIRED` if `PAYMENT-SIGNATURE` is missing) |
| Stream gone | `404` or `410` | Stream closed, unknown, or timed out with no settled, in-flight, or pending payment for this sequence; server MUST NOT settle |
| Conflict | `409` | Different payload for a settled, in-flight, or pending payment, or out-of-order sequence; server MUST NOT settle |
| Pending or transient failure | `503` | In-flight retry, facilitator `settlement_pending` (with `PAYMENT-RESPONSE`), or transient outage; include `Retry-After` |
| Server error | `500` | Internal server error |

### In-stream terminal errors

When a stream ends due to a transport error without a `SettlementResponse`, the server emits `event: x402-payment-error` and closes the SSE connection.

| Field | Type | Required | Description |
| ----- | ---- | -------- | ----------- |
| `streamId` | `string` | Yes | Identifier of the stream |
| `sequence` | `integer` | Yes | Active challenge sequence (`0` for opening stream errors) |
| `errorReason` | `string` | Yes | Machine-readable error reason: `payment_timeout` or `stream_closed` |

```http
event: x402-payment-error
data: {"streamId":"str_9f3c7e2a8b1d40f6c5e2a19d84b7c0e3","sequence":1,"errorReason":"payment_timeout"}

```

### Disconnects, expiry, and payer binding

When the client disconnects, the server MUST abort upstream generation and MUST NOT issue further mid-stream charges. Under `upfront` mid-stream grants, an already-settled chunk is not refunded if the client disconnects mid-chunk ([`scheme_exact.md`](../schemes/exact/scheme_exact.md)). For `authorization` opening payments, the server MAY settle delivered usage on disconnect as permitted by the scheme.

For opening payments using `authorization` or `escrow`, the server MUST complete any required settlement or escrow finalization before the applicable scheme or network deadline. Waiting for a top-up or pausing `timeoutSeconds` during settlement does not extend that deadline. The server MUST end the stream early if needed to allow time for final settlement.

Servers MUST enforce `timeoutSeconds` and cap concurrent paused streams per payer or IP, and SHOULD require mid-stream payloads to match the opening payer when a payer is present.

## References

- [Core x402 Specification](../x402-specification-v2.md)
- [HTTP Transport Specification](./http.md)
- [HTML Living Standard: Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- [HTTP Semantics (RFC 9110)](https://www.rfc-editor.org/rfc/rfc9110.html)
