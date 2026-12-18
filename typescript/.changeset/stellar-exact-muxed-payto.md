---
"@x402/stellar": patch
---

Accept CAP-67 transfer events in the exact facilitator, so a payment to a muxed (`M...`) `payTo` verifies. The event carries the base account in the `to` topic and `{ amount, to_muxed_id }` as data; both are now checked against the muxed address. Only a u64 `to_muxed_id` counts as a muxed id (a string or bytes memo never matches), and a data map with a missing or mistyped field is rejected as `invalid_exact_stellar_payload_event_malformed`.
