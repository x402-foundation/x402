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
| [Consensus Protocol](https://docs.consensus.canister.software/) | Deduplicated HTTP proxying, tunnels, static IPs, and metered WebSocket sessions paid over x402 | TypeScript | [GitHub](https://github.com/Demali-876/consensus) · [npm](https://www.npmjs.com/package/@canister-software/consensus-cli) |
