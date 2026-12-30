**Extension name:** `diagnostic`
**Status:** Proposed
**Author:** @jonathanbulkeley
**Closes:** #1860

---

## Summary

This extension adds an optional `diagnostic` entry to the `extensions` of an x402 v2 `PaymentRequired` object, giving a machine-readable vocabulary for payment failure state. It lets autonomous clients distinguish errors worth retrying from errors that are not, and recognise when a person should look, so client SDKs can handle each case appropriately.

The extension is advisory. A diagnostic can stop a client's current retry loop and raise an event for its operator; it cannot, on its own, disable an endpoint for longer than a client's own local policy allows.

---

## Motivation

The x402 specification defines what a 402 looks like when payment is required. It does not define a way to say *why* payment keeps failing when a client tries and fails repeatedly.

Every 402 looks the same whether it is:

- a first request from a new client discovering the payment requirements;
- a payment whose authorization expired before settlement;
- a payment from a wallet without enough funds;
- a broken client that has made thousands of requests without a successful payment.

To the server these are different situations. To the protocol they are indistinguishable.

### Real-world case

A production x402 oracle (myceliasignal.com) received 8,000+ requests a day from one client for 18 days with no successful payment. The client had paid successfully before; something in its payment stack broke. The server had no protocol mechanism to signal the problem, the client received 144,000+ identical 402 responses, and its operator was unaware.

As agentic payment volume grows, broken payment logic will be a regular occurrence. Without a diagnostic vocabulary every such failure stays invisible until someone reads server logs.

---

## Where the extension lives

`diagnostic` is a key in the `extensions` object of a v2 `PaymentRequired` (specification §5.1). On the HTTP transport it therefore travels inside the base64-encoded `PAYMENT-REQUIRED` response header, which is the canonical location for `PaymentRequired` (transports-v2/http.md). A server MAY also put a copy in the response body as a non-protocol convenience. Clients MUST read the header, and MUST ignore a body copy when the header is present.

The encoded `PAYMENT-REQUIRED` header should stay at or under 8,190 bytes, extensions included (transports-v2/http.md). The `diagnostic` entry and its schema are small, but servers SHOULD keep `message` and `suggestion` short and SHOULD NOT add other metadata to the entry.

The client's payment travels in the `PAYMENT-SIGNATURE` request header. Where this document refers to "the payment header" it means `PAYMENT-SIGNATURE`; for v1 servers the equivalent is `X-PAYMENT`.

### Response paths

The HTTP transport returns three kinds of payment error, and the extension travels on two of them.

| Response | When | Diagnostic |
|----------|------|------------|
| 402 Payment Required | No payment was supplied | In the `PAYMENT-REQUIRED` header, as above |
| 402 Payment Failed | A payment was supplied but verification or settlement failed | On a verification failure, a server that emits a diagnostic MUST carry it in a fresh `PAYMENT-REQUIRED` header. The fresh challenge is also what the client signs for its one permitted retry. A settlement failure carries no diagnostic (see "Settlement failures" below) |
| 400 Invalid Payment | The payment payload or requirements were malformed | Not defined by this extension |

A Payment Failed response without a fresh `PAYMENT-REQUIRED` header carries no diagnostic. Clients handle it as ordinary x402 failure handling and MUST NOT start another payment on the strength of this extension.

### Settlement failures

This extension defines diagnostics for verification failures only. A settlement failure is answered as the core specification describes, with a `PAYMENT-RESPONSE` header, and servers MUST NOT add a fresh `PAYMENT-REQUIRED` header or a diagnostic to it. A fresh challenge after a failed settlement is hazardous. A `settlement_pending` result is non-terminal and the original payment may still confirm on chain, so a newly signed payload, which carries a new nonce, could settle a second time. On `invalid_exact_evm_facilitator_insufficient_balance` the payment itself was valid, and the specification says clients SHOULD NOT re-sign it (specification §9). An authorization that passes verification and expires before settlement is likewise a settlement failure and carries no diagnostic.

### Echo in `PaymentPayload`

Specification §5.1.2 requires clients to echo the extensions they received in their `PaymentPayload`. A client that does so will send `diagnostic` back to the server. That copy carries no meaning: servers and facilitators MUST ignore any `diagnostic` content in a `PaymentPayload` and MUST NOT use it for tracking, pricing or verification.

---

## Example

The decoded value of the `PAYMENT-REQUIRED` header for a client that has repeatedly failed to pay (values illustrative):

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "https://api.example.com/resource",
    "description": "Signed BTC/USD price",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "10000",
      "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      "payTo": "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
      "maxTimeoutSeconds": 60,
      "extra": { "name": "USD Coin", "version": "2" }
    }
  ],
  "extensions": {
    "diagnostic": {
      "info": {
        "code": "PAYMENT_ATTEMPTS_EXCEEDED",
        "message": "1,250 requests received with no successful payment.",
        "attempts": 1250,
        "firstAttempt": "2026-03-10T09:00:00Z",
        "suggestion": "Check payment handler configuration and wallet balance.",
        "escalate": true
      },
      "schema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": {
          "code": {
            "type": "string",
            "enum": [
              "PAYMENT_REQUIRED",
              "AUTHORIZATION_EXPIRED",
              "PAYMENT_UNVERIFIED",
              "PAYMENT_ATTEMPTS_EXCEEDED",
              "WALLET_INSUFFICIENT_FUNDS",
              "OPERATOR_ALERT"
            ]
          },
          "message": { "type": "string" },
          "attempts": { "type": "integer", "minimum": 0 },
          "firstAttempt": { "type": "string", "format": "date-time" },
          "suggestion": { "type": "string" },
          "escalate": { "type": "boolean" }
        },
        "required": ["code"]
      }
    }
  }
}
```

---

## Field reference

### `extensions.diagnostic`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `info` | object | yes | Diagnostic information |
| `schema` | object | yes | JSON Schema (Draft 2020-12) describing `info`, inline as in the other extensions. Clients MAY validate `info` against it and MUST NOT resolve external `$ref`/`$id` values when doing so. The schema in the example above is the canonical one for this version of the extension. |

### `extensions.diagnostic.info`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `code` | string | yes | Machine-readable diagnostic code (see below) |
| `message` | string | no | Human-readable description of the failure state |
| `attempts` | integer | no | Requests received from this client for this resource since its last successful payment, whether or not each request carried a payment |
| `firstAttempt` | string (RFC 3339) | no | Time of the first request in the current failure sequence, in UTC with a `Z` suffix and whole seconds (for example `2026-03-10T09:00:00Z`) |
| `suggestion` | string | no | Suggested recovery step |
| `escalate` | boolean | no | When `true`, the server believes autonomous resolution is unlikely. See "The `escalate` flag" for what a client should and should not do |

Clients MUST match on `code` and MUST NOT rely on `message` or `suggestion` text, as with `invalidReason` and `invalidMessage` in specification §9.

---

## Diagnostic codes

| Code | Meaning | Retry | Escalate |
|------|---------|-------|----------|
| `PAYMENT_REQUIRED` | The ordinary payment challenge; no actionable failure diagnosis is being reported | Normal payment flow on an ordinary challenge; never a retry after Payment Failed | No |
| `AUTHORIZATION_EXPIRED` | A payment was attempted but its authorization expired before settlement | Once, with a fresh challenge | If the retry also expires |
| `PAYMENT_UNVERIFIED` | A payment was supplied but verification failed for a reason a newly signed payload could plausibly fix | Once, with a fresh challenge | If the retry also fails |
| `PAYMENT_ATTEMPTS_EXCEEDED` | Many requests received since the last successful payment, with or without payments attached | No | Yes |
| `WALLET_INSUFFICIENT_FUNDS` | The payer's balance cannot cover the required amount | No | Yes |
| `OPERATOR_ALERT` | The server cannot determine the cause but believes autonomous resolution is unlikely | No | Yes |

### Mapping from facilitator results

Where a server verifies through a facilitator, the codes map onto `VerifyResponse.invalidReason` (specification §9) as follows. Servers MAY emit the same codes from their own verification.

| `invalidReason` | Diagnostic code |
|-----------------|-----------------|
| `insufficient_funds` | `WALLET_INSUFFICIENT_FUNDS` |
| `invalid_exact_evm_payload_authorization_valid_before` (or a scheme's equivalent expiry reason) | `AUTHORIZATION_EXPIRED` |
| `invalid_exact_evm_payload_signature` (or a scheme's equivalent signature reason) | `PAYMENT_UNVERIFIED` |

Other `invalidReason` values SHOULD map to `PAYMENT_UNVERIFIED` only where a newly signed payload could plausibly succeed. Otherwise servers SHOULD omit the diagnostic or use `OPERATOR_ALERT`. Not every verification failure is fixed by signing again.

### Code semantics

**`PAYMENT_REQUIRED`**
The ordinary payment challenge. No actionable failure diagnosis is being reported, although the client may have failed before. The client proceeds with the normal payment flow. Servers MAY omit `diagnostic` entirely in this case; including it gives clients that always parse the extension a consistent shape. A server that declares `diagnostic` as a route extension cannot omit it, because the declaration is copied into every `PaymentRequired`; see "Where the tracker runs" below.

**`AUTHORIZATION_EXPIRED`**
The client attempted payment but the authorization expired before settlement; for the `exact` scheme on EVM this is an EIP-3009 authorization past its `validBefore`. The client should take the fresh `PaymentRequired` in this response, sign a new payload and retry once. If that attempt also expires, the cause is probably slow processing or clock skew on the client, and escalation is recommended.

**`PAYMENT_UNVERIFIED`**
A `PAYMENT-SIGNATURE` header was present but verification failed. Some causes are recoverable, such as clock skew or a stale nonce, and a newly signed payload against the fresh challenge in this response will succeed. Others mean the signing logic is broken. The client should retry once with a newly signed payload; if verification fails again, it should stop and surface the failure to its operator.

**`PAYMENT_ATTEMPTS_EXCEEDED`**
The server has received many requests from this client for this resource since its last successful payment. The code counts requests, not only payment attempts: a client whose payment stack can no longer construct a payment at all sends no payment header, and that is the failure most in need of a signal. The client's payment handler is probably broken, or its wallet is empty and not being refilled. The client should stop its retry loop and alert its operator. Repeated unpaid requests from monitors and crawlers may also reach this threshold. Where the server uses IP fallback, unrelated clients behind a shared address may contribute to the same counter. Clients should therefore treat the diagnostic as an advisory signal, not proof that their own payment handler is broken.

**`WALLET_INSUFFICIENT_FUNDS`**
Verification reported that the payer's balance cannot cover the payment. The client should stop and tell its operator, including the wallet balance when it can read it reliably. This code says nothing about the client's intent and servers SHOULD NOT treat it as abuse.

**`OPERATOR_ALERT`**
A general escalation code for persistent failures whose cause the server cannot determine. The code alone is sufficient: clients treat it like `PAYMENT_ATTEMPTS_EXCEEDED`, stopping and emitting an escalation event whether or not `escalate` is set.

---

## The `escalate` flag

An unpaid 402 costs a server nothing to send, so a client cannot let a remote field decide on its own how long an endpoint stays unusable. The flag therefore has two parts with different authority.

When `escalate` is `true`, the client SHOULD stop the current retry loop and emit an escalation event, regardless of the diagnostic code; otherwise it SHOULD follow the behaviour defined for the code. In detail, on `escalate: true` the client SHOULD:

1. stop the current retry loop for this resource; and
2. emit a structured escalation event to its operator, with the diagnostic attached (see "Escalation event").

Whether, and for how long, the client then avoids the endpoint is local policy. A client MAY suspend requests to the endpoint, but any suspension MUST be bounded by a local time-to-live or retry budget, and MUST NOT be indefinite on the strength of a diagnostic alone. A client SHOULD give more weight to escalations from servers it has paid successfully before than from servers it has never paid.

A server MAY set `escalate: true` with any code, not only those marked "Escalate: Yes"; the codes carry meaning and the flag carries the behavioural hint. The flag keeps this effect on every response, including one whose code does not fit it, such as `PAYMENT_UNVERIFIED` on an ordinary challenge. The one rule that takes precedence over it is the rule for a retry sent without a payment (see "Reading the diagnostic").

---

## Client implementation

### Reading the diagnostic

Clients SHOULD decode the `PAYMENT-REQUIRED` header, validate it as a v2 `PaymentRequired`, check that `info.code` is a string and `info.escalate`, if present, a boolean, and only then act on the diagnostic. Clients SHOULD also validate `info` against the schema declared in `extensions.diagnostic.schema`. A diagnostic that fails any of these checks is ignored as a whole, and the client follows ordinary x402 handling; clients MUST NOT act on part of it. `escalate: true` takes precedence over the per-code behaviour below. Recommended behaviour:

| Code | Recommended behaviour |
|------|-----------------------|
| `PAYMENT_REQUIRED` | Proceed with the normal payment flow |
| `AUTHORIZATION_EXPIRED` | Sign a new payload against the fresh challenge and retry once; if it expires again, stop and emit an escalation event |
| `PAYMENT_UNVERIFIED` | Sign a new payload against the fresh challenge and retry once; if verification fails again, stop and emit an escalation event |
| `PAYMENT_ATTEMPTS_EXCEEDED` | Stop the retry loop and emit an escalation event; any endpoint suspension is local and time-limited |
| `WALLET_INSUFFICIENT_FUNDS` | Stop the retry loop and emit an escalation event; include the wallet balance when the client can read it reliably |
| `OPERATOR_ALERT` | Stop the retry loop and emit an escalation event |
| any other code | Ignore the diagnostic and continue the normal payment flow, unless `escalate` is `true` |

New codes may be added in later versions. A client MUST NOT give a code it does not recognise any stronger meaning than its `escalate` flag carries.

`AUTHORIZATION_EXPIRED` and `PAYMENT_UNVERIFIED` describe a payment that failed verification, so they have meaning only on a Payment Failed response; a client that sent no payment treats a response carrying either code as an ordinary challenge. On a Payment Failed response, `PAYMENT_REQUIRED` and unrecognised codes do not authorise another payment attempt. A client retries a payment only when the diagnostic code explicitly defines a recoverable retry, and then only once.

A client knows whether its own request carried a payment, and SHOULD use that, not the presence of particular response headers, to tell a Payment Failed response from an ordinary challenge. A client that retries SHOULD remember the code that caused the retry; if the retry carried a payment and is answered with another 402, the retry has failed and the client emits an escalation event. The event carries the second response's diagnostic when that diagnostic has a code other than `PAYMENT_REQUIRED`, since it is the more specific diagnosis, and otherwise the remembered code, including when the second response carries no diagnostic. A retry that went out without a payment is a client-side failure to construct or attach one, not a second failed payment: the client stops the retry loop and reports a local error, and does not emit an escalation event attributing the failure to the server. This rule takes precedence over `escalate: true` in the response to such a retry.

### Escalation event

Client SDKs SHOULD emit a structured event to the operator's notification surface whenever they stop because of this extension: on `escalate: true`, on a code whose behaviour above says to emit one, and when a retried `AUTHORIZATION_EXPIRED` or `PAYMENT_UNVERIFIED` fails again. Recommended shape:

```json
{
  "type": "x402_escalation",
  "endpoint": "https://api.example.com/resource",
  "amount": "10000",
  "asset": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "network": "eip155:8453",
  "correlation_id": "req_1250",
  "diagnostic": {
    "code": "PAYMENT_ATTEMPTS_EXCEEDED",
    "attempts": 1250,
    "firstAttempt": "2026-03-10T09:00:00Z",
    "escalate": true
  },
  "timestamp": "2026-03-10T12:30:00Z"
}
```

`amount`, `asset` and `network` are optional and included when the client knows them from the accepted payment requirements. `correlation_id` ties the event to the client's own request chain, which makes it actionable for the operator rather than merely informational. A client that can read its wallet balance reliably MAY add it to the event; this extension does not require clients to read balances.

### Graceful degradation

Clients that do not implement the extension MUST continue to work unchanged; `extensions` entries a client does not recognise are ignored. The extension adds information only.

---

## Server implementation

### When to emit

Servers MAY emit `diagnostic` on any 402. Suggested behaviour:

- Emit nothing, or `PAYMENT_REQUIRED`, for first requests and early retries.
- Emit `AUTHORIZATION_EXPIRED` when a payment arrives whose authorization has passed its validity window.
- Emit `PAYMENT_UNVERIFIED` when a `PAYMENT-SIGNATURE` header is present but verification fails.
- Emit `WALLET_INSUFFICIENT_FUNDS` when verification reports `insufficient_funds`.
- Emit `PAYMENT_ATTEMPTS_EXCEEDED` once a client reaches a configurable threshold of requests for a resource without a successful payment (suggested: 100). Servers SHOULD NOT emit it on first contact or early retries.
- Emit `OPERATOR_ALERT` at the server's discretion for other persistent failure patterns.

### Suggested thresholds

| Requests since last success | Code | `escalate` | `attempts` / `firstAttempt` |
|-----------------------------|------|------------|-----------------------------|
| 1–99 | none, `PAYMENT_REQUIRED` or a specific failure code | false, except `WALLET_INSUFFICIENT_FUNDS` | omit |
| 100+ | `PAYMENT_ATTEMPTS_EXCEEDED` | true | include |

Every request without a successful payment counts towards the threshold, including those answered with `AUTHORIZATION_EXPIRED`, `PAYMENT_UNVERIFIED` or `WALLET_INSUFFICIENT_FUNDS`. Once the threshold is reached, `PAYMENT_ATTEMPTS_EXCEEDED` takes precedence over those specific codes, because persistence is then the more useful signal. Below it, servers emit the specific code without `attempts` or `firstAttempt`.

These are suggestions. Servers MAY lower the threshold for high-value endpoints or raise it for high-volume, low-cost ones.

### Attempt tracking

Servers that emit `PAYMENT_ATTEMPTS_EXCEEDED` SHOULD track attempts:

- **per resource and per client**, not per client alone, so a failure on one endpoint does not colour another;
- **with a verified client identifier where one exists**: the `payer` reported in a `VerifyResponse` with `isValid: true`, rather than an address read from an unverified header. A facilitator also reports a `payer` when verification fails, but that value is read from the caller-supplied payload before the signature is checked (for the `exact` scheme on EVM, `authorization.from`), so a failing client chooses it: it could put a fresh address in each invalid payload to keep every counter at 1, or name another payer to push that payer past the threshold. Servers MUST NOT key failure counters on the `payer` of a `VerifyResponse` with `isValid: false`. Where there is no verified payer, which includes every request without a payment and every failed verification, the client IP is the fallback, with the usual caveats about shared addresses behind NAT. The client IP is the transport peer address, or a forwarded address only when it comes from a proxy the server trusts. Requests with no usable identifier SHOULD NOT be tracked; servers MUST NOT pool unidentified clients into one shared counter;
- **in bounded state**: cap the number of tracked keys and expire entries after a period without failures;
- **resetting on success**: a successful payment ends the failure sequence for that client and resource. Because unpaid requests are counted under the IP and paid ones under the verified payer, servers SHOULD clear both the payer's counter and the counter for the request's IP on success. Clearing the IP counter can also reset the count of unrelated clients behind the same address, which errs towards fewer escalations;
- **with capacity limits understood**: when the key limit is reached, older entries may be evicted before their expiry, and many distinct keys can displace legitimate counters. Servers SHOULD monitor eviction rates and size the store accordingly; threshold detection is best-effort under capacity pressure. Concurrency has a similar limit: a failure still in flight when a payment by the same client for the same resource succeeds can be recorded after the reset, so the new failure sequence overcounts by the number of such requests. Because counters are kept per resource and per client, that number depends on one client's concurrent requests to one resource, not on total traffic. The threshold is therefore best-effort and not an exact count. Servers that need strict sequence boundaries SHOULD coordinate success resets and failure increments, for example with an atomic generation number; other servers MAY accept the approximation;
- **in a shared store in production**: a counter held in one process misses requests served by other workers or instances. Production deployments SHOULD use a shared store with atomic increments and expiry; the in-process tracker below is a reference for a single process only.

### Where the tracker runs

In this revision the tracker lives in the server's HTTP middleware or application code, which adds `diagnostic` to the `PaymentRequired` it sends. It cannot yet be built as a resource-server extension: the tracker needs the client's transport address, the verify result for the request and the ability to leave `diagnostic` out below the threshold, and the current extension interface provides none of these together. The HTTP adapter exposes no peer address, the context passed when a `PaymentRequired` is enriched carries no payment payload or verify result, and a route-declared extension key is copied into every `PaymentRequired` whether or not the extension adds data. A later revision may define an extension-layer tracker once the core interface exposes those inputs.

### Security considerations

**Information disclosure.** `attempts` and `firstAttempt` reveal server-side tracking state. Servers SHOULD include them only once the threshold is reached, never on first contact or on single-failure codes such as `PAYMENT_UNVERIFIED` and `WALLET_INSUFFICIENT_FUNDS`.

**Privacy.** Servers SHOULD NOT put personally identifiable information in `message` or `suggestion`; client SDKs may log both.

**Spoofing.** The extension is advisory. Clients MUST NOT use diagnostic codes for security-critical decisions, and a malicious server can emit misleading codes. For this reason the `escalate` flag can end a retry loop but cannot, by itself, disable an endpoint beyond the client's local policy (see "The `escalate` flag").

**State exhaustion.** Attempt counters keyed on client-supplied values can be inflated by arbitrary requests. Keying on verified identifiers, capping the number of keys and expiring entries bound the cost. A `payer` from a failed verification is client-supplied for this purpose (see "Attempt tracking").

---

## Out-of-band operator contact (future extension)

This extension covers in-band signalling, where the server tells the client what is wrong. A separate problem remains: a client runtime too broken to read the diagnostic gives the server no way to reach the person who runs it.

A future extension could let clients declare an operator contact or webhook with their payments. That is deliberately out of scope here, both to keep this surface small and because exposing an operator webhook to every server an agent pays needs its own privacy design.

---

## Backward compatibility

- `extensions` is optional in v2 `PaymentRequired`.
- Clients that do not parse `extensions.diagnostic` continue to work unchanged.
- Servers can adopt the extension incrementally, emitting some codes before others.
- The payment flow, headers and settlement are unchanged.

---

## Reference implementation

The code below is illustrative, not production-ready. Real deployments also need shared atomic tracking, normalised resource keys, and integration with their own facilitator and settlement handling.

### Server (Python)

```python
import base64
import json
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone

THRESHOLD = 100                 # failed attempts before PAYMENT_ATTEMPTS_EXCEEDED
MAX_KEYS = 10_000               # bound on tracked (resource, client) pairs
TTL_SECONDS = 7 * 24 * 3600     # forget a sequence after a week without failures

DIAGNOSTIC_SCHEMA = {...}       # the JSON Schema object from the example above


class AttemptTracker:
    """Counters of requests without a successful payment, keyed by (resource, client).

    Bounded, expiring and thread-safe within one process. Each worker or
    instance keeps its own counts; use a shared store in production.
    """

    def __init__(self, max_keys: int = MAX_KEYS, ttl: float = TTL_SECONDS):
        if max_keys < 1 or ttl <= 0:
            raise ValueError("max_keys must be at least 1 and ttl positive")
        self._entries: "OrderedDict[tuple, list]" = OrderedDict()  # key -> [count, first_ts, last_ts]
        self._max_keys = max_keys
        self._ttl = ttl
        self._lock = threading.Lock()

    def _prune(self, now: float, room_for: int = 0) -> None:
        # Entries are kept in order of last failure, oldest first. Drop expired
        # entries, and enough of the oldest to leave room for `room_for` more.
        while self._entries:
            _, (_, _, last) = next(iter(self._entries.items()))
            if now - last <= self._ttl and len(self._entries) + room_for <= self._max_keys:
                break
            self._entries.popitem(last=False)

    def record_failure(self, key: tuple) -> tuple[int, float]:
        if not (
            isinstance(key, tuple)
            and len(key) == 2
            and isinstance(key[0], str) and key[0]
            and isinstance(key[1], str) and key[1]
        ):
            # Unidentified clients are never pooled into one shared counter.
            raise ValueError("key must be (non-empty resource string, non-empty client string)")
        with self._lock:
            now = time.time()
            entry = self._entries.pop(key, None)
            if entry is None or now - entry[2] > self._ttl:
                entry = [0, now, now]
            entry[0] += 1
            entry[2] = now
            self._prune(now, room_for=1)   # never evicts the entry being updated
            self._entries[key] = entry
            return entry[0], entry[1]

    def record_success(self, *keys: tuple) -> None:
        with self._lock:
            for key in keys:
                self._entries.pop(key, None)


tracker = AttemptTracker()


def client_key(resource_url: str, verified_payer: str | None, client_ip: str | None) -> tuple | None:
    """Facilitator-verified payer if any; otherwise the client IP; never a shared bucket.

    verified_payer is VerifyResponse.payer only when isValid is true. After a failed
    verification pass None: that payer was read from the payload, not the signature.
    """
    client = verified_payer or client_ip
    return (resource_url, client) if client else None


# Facilitator invalidReason values from a failed VERIFICATION only. A settlement
# failure carries no diagnostic, including an authorization that passed
# verification and expired before settlement.
SPECIFIC = {
    "insufficient_funds": ("WALLET_INSUFFICIENT_FUNDS", "Top up the wallet and retry.", True),
    "invalid_exact_evm_payload_authorization_valid_before":
        ("AUTHORIZATION_EXPIRED", "Sign a new payload against this challenge and retry once.", False),
    "invalid_exact_evm_payload_signature":
        ("PAYMENT_UNVERIFIED", "Sign a new payload against this challenge and retry once.", False),
}


def get_diagnostic(key: tuple | None, invalid_reason: str | None) -> dict | None:
    """Call for unpaid requests and failed verifications only.

    Never call it for a settlement failure: that response carries no fresh
    PAYMENT-REQUIRED header and no diagnostic. To count a settlement failure
    towards the threshold, call tracker.record_failure(key) directly, and only
    when key is not None.

    invalid_reason is the facilitator's invalidReason, or None when no payment
    was supplied. Every such request counts towards the threshold first.
    """
    unpaid_requests = first_ts = None
    if key is not None:
        # Counts every request answered without a successful payment,
        # whether or not it carried a payment header.
        unpaid_requests, first_ts = tracker.record_failure(key)

    if unpaid_requests is not None and unpaid_requests >= THRESHOLD:
        first = datetime.fromtimestamp(first_ts, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        return {"code": "PAYMENT_ATTEMPTS_EXCEEDED",
                "message": f"{unpaid_requests} requests received with no successful payment.",
                "attempts": unpaid_requests, "firstAttempt": first,
                "suggestion": "Check payment handler configuration and wallet balance.",
                "escalate": True}

    # A specific diagnosis needs no tracking key: it is returned even when key is None.
    if invalid_reason in SPECIFIC:
        code, suggestion, escalate = SPECIFIC[invalid_reason]
        return {"code": code, "suggestion": suggestion, "escalate": escalate}

    return None  # below threshold, and no specific diagnosis (unmapped reasons included)


def build_payment_required(resource: dict, accepts: list[dict], diagnostic: dict | None) -> dict:
    payment_required = {
        "x402Version": 2,
        "error": "Payment required",
        "resource": resource,     # ResourceInfo: at least {"url": ...}
        "accepts": accepts,       # one or more full PaymentRequirements objects
    }
    if diagnostic:
        payment_required["extensions"] = {
            "diagnostic": {"info": diagnostic, "schema": DIAGNOSTIC_SCHEMA}
        }
    return payment_required


def payment_required_header(payment_required: dict) -> str:
    """Value for the PAYMENT-REQUIRED response header."""
    return base64.b64encode(json.dumps(payment_required).encode()).decode()

def record_payment_success(resource_url: str, verified_payer: str | None, client_ip: str | None) -> None:
    """Call on every successful payment, with the same resource and IP used for failures.

    Clears the payer's counter and the IP-fallback counter, so unpaid requests
    counted under the IP before the payment do not survive it.
    """
    keys = [(resource_url, c) for c in (verified_payer, client_ip) if c]
    tracker.record_success(*keys)
# For a failed verification (402 Payment Failed), send this PAYMENT-REQUIRED header.
# Never send it, or a diagnostic, on a settlement failure.
```

### Client (TypeScript)

```typescript
// code stays an open string so codes added in later versions still parse.
interface DiagnosticInfo {
  code: string;
  message?: string;
  attempts?: number;
  firstAttempt?: string;
  suggestion?: string;
  escalate?: boolean;
}

type Action = 'pay' | 'resign_and_retry_once' | 'halt';

/** Why the client is retrying, carried from the first 402 to the second. */
interface RetryState {
  code: string;
  endpoint?: string;
  correlationId: string;
}

interface RequestContext {
  correlationId: string;
  sentPayment: boolean;   // did this request carry a PAYMENT-SIGNATURE header?
  retry?: RetryState;     // set when this request was the one permitted retry
}

interface Decision {
  action: Action;
  retry?: RetryState;     // pass back in the next RequestContext when action is 'resign_and_retry_once'
}

function decodeBase64Json(value: string): any | undefined {
  try {
    const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)); // UTF-8
  } catch {
    return undefined;
  }
}

// Abbreviated. A conforming client validates the whole PaymentRequired against
// the x402 v2 schema and extensions.diagnostic against its declared schema, and
// ignores the diagnostic as a whole if either fails. readDiagnostic() below only
// checks the two fields this example acts on. Header only; a body copy is a
// non-protocol convenience.
function readPaymentRequired(response: Response): any | undefined {
  const header = response.headers.get('PAYMENT-REQUIRED');
  return header ? decodeBase64Json(header) : undefined;
}

// This function is not a conforming validator. Production clients must perform
// the full validation described above before acting on a diagnostic.
function readDiagnostic(pr: any): DiagnosticInfo | undefined {
  const raw = pr?.extensions?.diagnostic?.info;
  if (!raw || typeof raw.code !== 'string') return undefined;
  if (raw.escalate !== undefined && typeof raw.escalate !== 'boolean') return undefined;
  return raw as DiagnosticInfo;
}

function handle402(
  response: Response,
  ctx: RequestContext,
  onEscalate: (event: object) => void,
): Decision {
  const pr = readPaymentRequired(response);
  const d = readDiagnostic(pr);
  const endpoint: string | undefined = pr?.resource?.url ?? ctx.retry?.endpoint;
  // Without a usable diagnostic: pay on an ordinary challenge, stop after a failed payment.
  const ordinary: Decision = { action: ctx.sentPayment ? 'halt' : 'pay' };

  const escalate = (diagnostic: DiagnosticInfo): Decision => {
    onEscalate({
      type: 'x402_escalation',
      endpoint,
      correlation_id: ctx.correlationId,
      diagnostic,
      timestamp: new Date().toISOString(),
    });
    // Stops this retry loop only. Any suspension of the endpoint is local
    // policy with a time limit, not decided by this field.
    return { action: 'halt' };
  };

  if (ctx.retry && !ctx.sentPayment) {
    // The retry went out without a payment: a local construction or submission
    // failure, not a second failed payment. This rule comes first, so no response
    // to such a retry, even one with escalate: true, is attributed to the server.
    return { action: 'halt' };
  }

  if (d?.escalate) return escalate(d);

  // A 402 in answer to a retry that carried a payment means the retry failed:
  // escalate on the remembered reason if this response gives no better one.
  if (ctx.retry) {
    return escalate(d && d.code !== 'PAYMENT_REQUIRED' ? d : { code: ctx.retry.code });
  }

  if (!d) return ordinary;

  switch (d.code) {
    case 'AUTHORIZATION_EXPIRED':
    case 'PAYMENT_UNVERIFIED':
      // These describe a failed payment. With no payment sent there is nothing to
      // re-sign, so treat the response as an ordinary challenge. Escalation codes
      // below are not guarded: attempt counts include unpaid requests.
      if (!ctx.sentPayment) return { action: 'pay' };
      return {
        action: 'resign_and_retry_once',
        retry: { code: d.code, endpoint, correlationId: ctx.correlationId },
      };
    case 'PAYMENT_ATTEMPTS_EXCEEDED':
    case 'WALLET_INSUFFICIENT_FUNDS':
    case 'OPERATOR_ALERT':
      return escalate(d);
    case 'PAYMENT_REQUIRED':
    default:
      // PAYMENT_REQUIRED and unknown codes never authorise a payment after a failed one.
      return ordinary;
  }
}
```

---

## Acknowledgements

This extension grew out of production experience operating a pay-per-query oracle (myceliasignal.com) and was refined through discussion in issue #1860. Thanks to @0xAxiom for the first spec PR (#1866), which demonstrated the extension format; to @hermesnousagent for the receipt trail and `correlation_id` additions; to @up2itnow0822 (agentwallet-sdk) for the code-to-behaviour mapping behind the client guidance; and to @minia2auk for the review of the v2 carrier, the `escalate` semantics, the reference implementation, tracker identity, settlement responses and the extension surface.
