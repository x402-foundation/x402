---
title: "Third-Party Extensions"
description: "Community packages that read or write x402 protocol extensions or provide adjacent utilities for x402 clients and servers."
---

Extensions are a canonical x402 concept introduced in [x402 v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md). Resource servers advertise supported extensions on `PaymentRequired`, clients echo them on `PaymentPayload`, and normative extension definitions live under [specs/extensions](https://github.com/x402-foundation/x402/tree/main/specs/extensions).

The tables below split community packages by whether they touch the `extensions` field on x402 wire payloads.

## Interoperable x402 extensions

Packages that **read or write** the `extensions` property on x402 payloads (`PaymentRequired`, `PaymentPayload`, or settlement responses). That includes official extension keys such as `offer-receipt`, `builder-code`, or `reputation`, and third-party extension namespaces. A package does not need to depend on `@x402/core` as long as it can be registered into the canonical TypeScript, Go, or Python SDKs and remains wire-compatible.

| Name | Description | Languages | Links |
| ---- | ----------- | --------- | ----- |
| [World AgentKit](https://docs.world.org/agents/agent-kit/integrate) | Verify human-backed agents | TypeScript | [GitHub](https://github.com/worldcoin/agentkit) · [npm](https://www.npmjs.com/package/@worldcoin/agentkit) |
| [PEAC Protocol](https://x402.peacprotocol.org) | Verifiable receipts for x402 payments | TypeScript | [GitHub](https://github.com/peacprotocol/peac) · [npm](https://www.npmjs.com/package/@peac/adapter-x402) |
| [x402aff](https://github.com/MiroShark/x402aff) | Affiliate builder-code revenue splits | Python, TypeScript | [GitHub](https://github.com/MiroShark/x402aff) · [PyPI](https://pypi.org/project/x402aff/) · [npm](https://www.npmjs.com/package/x402aff) |
| [x402r](https://x402r.org) | Non-custodial refund and arbitration protocol | TypeScript | [GitHub](https://github.com/BackTrackCo/x402r-sdk) · [npm](https://www.npmjs.com/package/@x402r/sdk) |

## Third-party utilities

Tools that **never touch** `extensions` on x402 payloads—pre-payment guards, fetch wrappers, monitoring middleware, standalone paid verification endpoints, or verification of detached signed artifacts without reading the payload `extensions` bag.

| Name | Description | Languages | Links |
| ---- | ----------- | --------- | ----- |
| [AffixIO](https://github.com/AffixIO/SDK) | Optional client-side policy gate using x402's pre-payment hook before a payment payload is created | TypeScript | [GitHub example](https://github.com/AffixIO/SDK/tree/main/examples/x402-before-pay) · [npm](https://www.npmjs.com/package/affixio) |
| [OMATrust](https://www.omatrust.org/x402) | Key authorizations for Signed Offers and Receipts | TypeScript | [GitHub](https://github.com/oma3dao/omatrust-sdk) · [npm](https://www.npmjs.com/package/@oma3/omatrust) |
| [zauth](https://zauthx402.com) | Monitoring, verification, and refund SDK | TypeScript | [GitHub](https://github.com/zauthofficial/zauthSDK) · [npm](https://www.npmjs.com/package/@zauthx402/sdk) |
| [Tanilo x402 Guard](https://tanilo.io/docs/x402-guard) | Pre-payment check of price and spend cap against the buyer's own terms, using published rules; optional signed receipts | JavaScript | [GitHub](https://github.com/TKCollective/tanilo-x402-guard) · [npm](https://www.npmjs.com/package/@tanilo/x402-guard) |
| [Hosannaith](https://hosannaith.com) | Reliability oracle for x402 endpoints — verified uptime, correct-402, and latency scores on Algorand | TypeScript | [GitHub](https://github.com/cameron4316/x402-oracle-server) · [npm](https://www.npmjs.com/package/hosannaith-client) |
| [Elara](https://navigatorbuilds.github.io/elara-mesh/) | Post-quantum (ML-DSA-65) record verification; attestation bound to the x402 payment id | Rust | [GitHub](https://github.com/navigatorbuilds/elara-mesh) · [crates.io](https://crates.io/crates/elara-verify) |
| [Teppi](https://teppi.xyz) | Check a seller's paid delivery record before signing, and verify signed receipts | TypeScript | [GitHub](https://github.com/teppi-xyz/teppi-client) · [Docs](https://api.teppi.xyz/docs/integrations) · [npm](https://www.npmjs.com/package/teppi-client) |
| [presign-guard-payer-screen](https://fizzl.eu/sanctions/) | Screen x402 payers against the OFAC SDN sanctions list before settlement (EVM, Solana, Algorand, XRPL) | TypeScript | [GitHub](https://github.com/Fizzl13/x402-examples/tree/main/payer-screen) · [npm](https://www.npmjs.com/package/presign-guard-payer-screen) |
| [presign-guard](https://presign-guard.fizzl.eu) | Pre-sign checks for x402 payments and agent transactions, plus an OFAC wallet screen, paid per call over x402 | TypeScript, Python | [GitHub](https://github.com/Fizzl13/presign-guard) · [npm](https://www.npmjs.com/package/presign-guard-wallet) · [PyPI](https://pypi.org/project/fizzl/) |
| [x402 Doctor preflight hook](https://x402-doctor.fizzl.eu) | One-line `onBeforePaymentCreation` hook that runs x402 Doctor's preflight (go / caution / no_go: broken 402, payee changes, price over budget) before the client signs a payment | TypeScript, Python | [GitHub](https://github.com/Fizzl13/x402-examples/tree/main/safe-fetch) · [npm](https://www.npmjs.com/package/x402-safe-fetch) · [PyPI](https://pypi.org/project/fizzl/) |
