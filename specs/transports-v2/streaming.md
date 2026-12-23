# Metered Streaming

## Summary

Metered streaming delivers a single streaming response paid as a sequence of ordinary x402 payments. Each payment buys one fixed-size chunk of output and replays the payment flow resolved when the stream opens.

This specification defines the transport-agnostic protocol. Concrete wire bindings live in the transport specifications ([HTTP](http.md#metered-streaming), [MCP](mcp.md#metered-streaming-design)).

## Concepts

- **Unit and chunk**: the resource server counts delivered output in application units (such as tokens, bytes, or seconds) and groups them into fixed-size **chunks**. Each `accepts[].amount` is the maximum price of one chunk.
- **Open**: the paid request that buys chunk 1 and starts the stream.
- **Refill**: a client payment message or separate request that buys chunk `k` (`k >= 2`) at a chunk boundary (or ahead of the boundary when prefetching via `refillAt`).
- **Payment flow per chunk**: every chunk replays the payment flow resolved at open (`authorization`, `upfront`, or `escrow`, see [Core x402 Specification §6.1](../x402-specification-v2.md#61-asset-transfer-methods-and-payment-flow-models)), with chunk delivery in place of a single request handler:
  - `authorization`: verify, deliver chunk, settle when the chunk closes.
  - `upfront`: settle, then deliver chunk.
  - `escrow`: lock or settle the chunk maximum, deliver chunk, settle the actual amount.
- **Partial final chunk**: if generation ends before the final chunk fills, flows that settle after delivery (`authorization`, `escrow`) charge `ceil(unitsInChunk * amount / unitsPerChunk)` when the payment scheme supports partial settlement, unless the chunk was already settled early under `refillAt` prefetch. Flows that settle before delivery (`upfront`) and schemes without partial settlement charge the full chunk `amount`.
- **Optional chunk buffering**: on flows that settle after delivery, a server MAY stream units immediately after verification (capping seller risk at one chunk if settlement fails) or buffer each chunk, settle the actual amount, and flush only after settlement succeeds (discarding the buffer on failure). Buffering does not apply to `upfront`.

## Signaling and Correlation (`extra.stream`)

A resource server advertises metered streaming on an `accepts[]` entry by including `extra.stream` in `PaymentRequired`. This decouples metered streaming from `resource.mimeType`, so single-payment streaming endpoints continue to work with non-streaming clients. Single-payment streams that settle after delivery (`authorization` or `escrow`) and need to deliver an in-stream `SettlementResponse` after headers flush MAY set `maxChunks: 1`, which emits `payment-response` and `stream-end` at close with no refills.

`extra.stream` identifies chunk 1 on open (with optional metering metadata for client budgeting) and correlates subsequent refills (which may arrive on a separate connection or server worker, or multiplex over a bidirectional connection):

Open offer:

```json
{
  "stream": {
    "chunk": 1,
    "unit": "token",
    "unitsPerChunk": 100,
    "maxChunks": 50,
    "refillAt": 50
  }
}
```

Refill offer:

```json
{
  "stream": {
    "id": "ms_9f3c7e2a81b44d0e9c6f1a2b3c4d5e6f",
    "chunk": 2
  }
}
```

| Field | Type | Required | Description |
| ----- | ---- | -------- | ----------- |
| `chunk` | `integer` | Yes | 1-based chunk number being purchased (`1` on open, `>= 2` on refill) |
| `id` | `string` | Refills only | Server-minted opaque ASCII token (`[A-Za-z0-9_-]`, 22–128 chars) with at least 128 bits of entropy, bound to the stream's `payer` (omitted on open) |
| `unit` | `string` | Optional (open) | Name of the metered unit (for example, `"token"`, `"byte"`, `"second"`), advisory for client display |
| `unitsPerChunk` | `integer` | Optional (open) | Maximum units delivered per chunk (`>= 1`), advisory for client budgeting; the server's counter is authoritative |
| `maxChunks` | `integer` | Optional (open) | Maximum chunks the server will sell in one stream (`>= 1`); omitted when unbounded |
| `refillAt` | `integer` | Optional (open) | Advisory unit threshold within each chunk (`ceil(unitsPerChunk / 2) <= refillAt <= unitsPerChunk`; requires `unitsPerChunk`) at which the server begins prefetching the next chunk; omitted when prefetch is disabled |

This specification reserves `stream` as a key in `PaymentRequirements.extra`. Payment schemes MUST NOT use `extra.stream` for any other purpose.

- **Client echo**: on both open and refill, the client MUST copy the chosen `accepts[]` entry into `PaymentPayload.accepted` unchanged, preserving `extra.stream`.
- **Server forwarding**: the server MUST keep `extra.stream` in both `PaymentPayload.accepted` and the matching `PaymentRequirements` passed to `/verify` and `/settle`, because facilitators compare the two objects for equality.
- **Client opt-in and legacy rejection**: existing clients echo `accepted.extra` verbatim without understanding metered streaming. Each transport binding therefore defines a client opt-in signal for open requests. If a server receives a paid open request (no `extra.stream.id`) for a metered streaming offer without that opt-in signal, the server MUST reject it with `PaymentRequired.error` set to `"streaming_not_supported"` **before verifying or settling**. This prevents clients that cannot handle refills from paying for a stream they cannot consume.

## Control Messages

Alongside application data, the server emits three protocol control messages over the open stream:

| Message | Payload Schema | Purpose |
| ------- | -------------- | ------- |
| `payment-required` | `PaymentRequired` | Refill offer for the next chunk; every `accepts[]` entry carries `extra.stream` with `id` and `chunk` |
| `payment-response` | `{ chunk, unitsCharged, settlementResponse }` | Receipt for `chunk` (`unitsCharged`: integer units billed; `settlementResponse`: `SettlementResponse`) |
| `stream-end` | `{ chunksPurchased, unitsDelivered, totalCharged, reason }` | Terminal summary (`totalCharged`: atomic units string) |

`stream-end.reason` is one of:

| Reason | Meaning |
| ------ | ------- |
| `complete` | Generation finished normally |
| `payment_timeout` | Refill timer expired before a valid refill arrived |
| `payment_failed` | Refill rejected with no further re-offer, or post-delivery settlement failed |
| `payment_unresolved` | Settlement remained `settlement_pending` or facilitator outcome was lost |
| `max_chunks` | Server's chunk limit reached |
| `client_closed` | Client disconnected |
| `error` | Application or server error ended the stream |

Clients MUST ignore unknown protocol control messages for forward compatibility.

**Refill timing**: without prefetch, on flows that settle after delivery the server closes and settles chunk `k` when unit `k * unitsPerChunk + 1` is ready, emits `payment-response`, then emits `payment-required` for chunk `k + 1` and pauses delivery until the refill succeeds. To hide refill latency on non-buffered streams, a server MAY configure `refillAt` (`ceil(unitsPerChunk / 2) <= refillAt <= unitsPerChunk`) and advertise it in the open offer's `extra.stream`:
- On `upfront`, the server emits `payment-required` for chunk `k + 1` once `refillAt` units of chunk `k` have been delivered, at the client's risk of prepaying up to one unused chunk. When the stream ends while a prefetched `upfront` offer is still open, the server SHOULD briefly drain any in-flight refill before closing so it settles and emits `payment-response` rather than failing with `gone`. Clients MUST NOT sign or send a refill for a `payment-required` frame if `stream-end` has already been buffered.
- On non-buffered settle-after flows (`authorization`, `escrow`), the server MAY settle chunk `k` early (for the full chunk `amount`) in the background once `refillAt` units have been delivered while continuing to deliver the remaining units of chunk `k`, emit `payment-response`, and immediately emit `payment-required` for chunk `k + 1`. If the stream ends before chunk `k + 1` begins, any verified or locked refill for chunk `k + 1` MUST be canceled at zero charge, bounding final-chunk overpayment to at most `unitsPerChunk - refillAt` (`<= 50%` of one chunk). Prefetch does not apply when chunk buffering is enabled.

## Lifecycle, Pinned Terms, and Refills

### Open

1. The client receives a `PaymentRequired` whose `accepts[]` entries carry `extra.stream` (`chunk: 1`).
2. The client submits chunk 1's `PaymentPayload` together with the transport's streaming opt-in signal.
3. The server processes chunk 1 under the resolved payment flow and opens the stream. If chunk 1 settled before delivery (`upfront` or `escrow`), the server emits chunk 1's receipt as the first `payment-response` control message (in addition to any transport-level open receipt). On `escrow`, each chunk emits two `payment-response` receipts: the before-delivery lock (`unitsCharged: 0`) and the final post-delivery settlement at chunk close (unless the lock fails or an unused locked chunk is canceled at zero charge on `stream-end`).

### Pinned Terms

Every refill offer MUST preserve the `scheme`, `network`, `asset`, `payTo`, `amount`, resolved `paymentFlow`, and `extra.assetTransferMethod` (when present) accepted at open. The client MUST abort the stream if any pinned field changes, and SHOULD enforce local spend caps (such as maximum chunks or total spend).

### Refill Validation and Outcomes

Refills are routed by `accepted.extra.stream.id` and MUST NOT invoke the application handler again. Before calling `/verify` or `/settle` on a refill, the server MUST check in order:

1. `extra.stream.id` matches an open stream (otherwise **gone**).
2. The payment's `payer` equals the stream's `payer` (otherwise **rejected**); when a scheme only surfaces `payer` via `/verify` or `/settle`, the server enforces this check after claiming `(id, chunk)` and rejects (canceling any before-delivery settlement and releasing the claim without consuming an attempt) if `payer` is absent or mismatches.
3. The stream has an outstanding refill offer (whether delivery is paused or still in progress during `refillAt` prefetch) and `extra.stream.chunk` equals that offered chunk (otherwise **conflict**).
4. The accepted requirements match the stream's pinned terms (otherwise **rejected**).
5. Atomically claim `(id, chunk)` via compare-and-set on the offered chunk (if already claimed, **conflict** without settling). Multi-instance servers MUST back this claim state with a shared atomic store, since a refill may hit a different replica than the one holding the open stream.

Each refill produces one of four outcomes (returned as a transport response or in-band message); receipts always travel in the stream as `payment-response`:

| Outcome | Meaning |
| ------- | ------- |
| `granted` | Refill accepted (verified for `authorization`, settled for `upfront`/`escrow`); stream resumes (or continues without pausing if prefetched) |
| `rejected` | Refill rejected; the next stream control message indicates a re-offer or `stream-end` |
| `conflict` | Chunk already claimed or out of order; never settled |
| `gone` | Stream closed or unknown; never settled |

**Single-shot delivery and timeouts**: clients MUST NOT retry a refill, and servers keep no replay cache. Payment schemes already prevent double charging, and if a refill response is lost, the stream delivers the outcome (`payment-response`, `stream-end`, or timeout). The server's refill timer runs only while waiting for a refill. Once `(id, chunk)` is claimed, the timer pauses until verification and settlement complete. On settle-after flows (`authorization`, `escrow`), each chunk MUST settle before its scheme or network deadline; if delivery is slow, the server MUST close and settle the chunk early rather than letting the authorization expire.

## Failure Handling and Disconnects

The server classifies every payment failure and drives the client through the next stream control message:

1. **Rejected before funds move** (verification error, insufficient channel balance, cumulative state mismatch, fee or epoch change, terminal pre-broadcast error): the server returns `rejected`, releases the `(id, chunk)` claim, and MAY emit a new `payment-required` for the **same chunk** with updated transient scheme `extra` fields (such as fee, epoch, or channel state; `extra` fields that define signing domains or asset identity MUST NOT change) while the refill timer continues. The client MAY send one fresh payment per re-offer (capped at 2 attempts per chunk). Unrecoverable rejections end the stream with `payment_failed`.
2. **Outcome unknown** (`settlement_pending` still unresolved after server-side retry, or lost facilitator connection): the server MUST NOT re-offer the chunk, because the transaction may still confirm. It emits `payment-response` with the pending `SettlementResponse` (including `transaction`) and closes with `stream-end` (`reason: "payment_unresolved"`).
3. **Post-delivery settlement failure** (`authorization` or `escrow` without buffering): the server emits `payment-response` with `success: false` and closes with `stream-end` (`reason: "payment_failed"`).

**No resume across connections**: paid streams are not resumable. Clients MUST NOT replay a `PaymentPayload` on reconnect. On client disconnect, the server aborts generation and issues no further charges: unused prepaid units are forfeited on `upfront`, while settle-after flows settle the units already delivered before the authorization expires. A transport refill status (such as `granted`) is not a `SettlementResponse` receipt; if the stream disconnects after a payment is submitted and before its `payment-response` arrives (in particular on `upfront` flows where settlement may already have completed, or on settle-after flows where delivered units settle after disconnect), the client MUST treat that payment as unresolved, MUST NOT replay the refill, and MUST follow the payment scheme's recovery and reconciliation rules before advancing local payer state.

## Security Considerations

- **Stream IDs**: `extra.stream.id` MUST carry at least 128 bits of entropy and MUST be bound to the stream's `payer` so a third party cannot hijack or probe an open stream.
- **No server-supplied refill targets**: transport bindings MUST send refills to the client's original request target and MUST NOT follow server-supplied URLs or redirects.
- **Upstream isolation**: a server proxying an upstream stream MUST strip or reject upstream protocol control messages so an untrusted upstream cannot forge payment offers or receipts.
- **Resource bounds**: servers SHOULD cap concurrent open streams per payer (and per client address where applicable).

## Error Codes

| Error Code | Description |
| ---------- | ----------- |
| `streaming_not_supported` | Paid open request for a metered streaming offer lacked the transport's streaming opt-in signal (rejected before verify or settle) |

## Transport Bindings

- [Transport: HTTP: Metered Streaming](http.md#metered-streaming)
- [Transport: MCP: Metered Streaming](mcp.md#metered-streaming-design)
- [Core x402 Specification](../x402-specification-v2.md)

## Version History

| Version | Date       | Changes                                                                                    | Authors           |
| ------- | ---------- | ------------------------------------------------------------------------------------------ | ----------------- |
| v1.0    | 2026-12-16 | Metered streaming specification ([#4759](https://github.com/x402-foundation/x402/pull/4759)) | @phdargen @patnir |
