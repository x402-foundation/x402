---
"@x402/evm": minor
---

Add `maxCaptureWindowSeconds` to the auth-capture `AuthCaptureEvmScheme` client (second constructor argument, default 7 days). The client now rejects, before signing, a server-announced `captureDeadline` further out than this window, so a malicious server can no longer lock a payer's escrowed funds until the `uint48` maximum. Servers that advertise a capture deadline beyond 7 days need clients to raise the option.
