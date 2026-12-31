---
"@x402/evm": patch
---

The auth-capture facilitator threw from `verify` and `settle` when a payload field was malformed, such as a non-numeric amount or salt. It now rejects the payload with `invalid_auth_capture_evm_payload_format`, a malformed `accepted.amount` with `invalid_auth_capture_evm_amount_mismatch`, and an undecodable ERC-6492 signature with `invalid_auth_capture_evm_signature`. `isAuthCapturePayload` checks the same field formats, and `verify` rejects a mixed-case `authorization.from` whose checksum is wrong, which `settle` already threw on.
