# `@x402/svm` [![npm version](https://img.shields.io/npm/v/%40x402%2Fsvm.svg)](https://www.npmjs.com/package/@x402/svm)

SVM (Solana Virtual Machine) implementation of the x402 payment protocol.

**Payment schemes:**
- **Exact** — fixed-price SPL Token transfers (client pays the advertised amount)
- **Upto** — usage-based billing via [payment-channels](https://github.com/solana-foundation/payment-channels) (client authorizes a max; server settles actual usage)
- **Batch settlement** — long-lived payment channels with cumulative vouchers and periodic payouts

## Installation

```bash
npm install @x402/svm
```

## Overview

This package provides three main components for handling x402 payments on Solana:

- **Client** - For applications that need to make payments (have wallets/signers)
- **Facilitator** - For payment processors that verify and execute on-chain transactions
- **Service** - For resource servers that accept payments and build payment requirements

## Package Exports

### Main Package (`@x402/svm`)

**V2 Protocol Support** - Modern x402 protocol with CAIP-2 network identifiers

**Client:**
- `ExactSvmScheme` - V2 exact client using SPL Token
- `toClientSvmSigner(keypair)` - Converts Solana keypairs to x402 signers
- `ClientSvmSigner` - TypeScript type for client signers
- `ClientSvmConfig` - Optional RPC configuration

**Facilitator:**
- `ExactSvmScheme` - V2 exact facilitator for payment verification and settlement
- `toFacilitatorSvmSigner(keypair)` - Converts Solana keypairs to facilitator signers
- `FacilitatorSvmSigner` - TypeScript type for facilitator signers (`getSigner` optional; required by upto)
- `FacilitatorRpcClient` - RPC client interface

**Service:**
- `ExactSvmScheme` - V2 exact service for building payment requirements

**Utilities:**
- Network validation, asset info lookup, amount formatting, transaction encoding

### Upto Scheme (`@x402/svm/upto/*`)

Usage-based payments: authorize a ceiling, settle actual usage. See [Upto SVM Scheme](./src/upto/README.md).

| Role | Import |
|------|--------|
| Client | `@x402/svm/upto/client` → `UptoSvmScheme` |
| Server | `@x402/svm/upto/server` → `UptoSvmScheme` (requires `receiverAuthorizerSigner` unless the facilitator's `receiverAuthorizer` is delegated to) |
| Facilitator | `@x402/svm/upto/facilitator` → `UptoSvmScheme` (requires `getSigner` on the facilitator signer) |

### Batch Settlement (`@x402/svm/batch-settlement/*`)

Long-lived payment channels with cumulative vouchers (client-signed) or operator-metered server-signed mode. See [Batch-Settlement SVM Scheme](./src/batch-settlement/README.md).

| Role | Import |
|------|--------|
| Client | `@x402/svm/batch-settlement/client` → `BatchSvmScheme` |
| Server | `@x402/svm/batch-settlement/server` → `BatchSvmScheme`, `BatchChannelManager` |
| Facilitator | `@x402/svm/batch-settlement/facilitator` → `BatchSvmScheme` |

#### Recovery and payouts

Distribution keeps its existing request: `type: "settle"` with `channelId` and `channelConfig` for each channel. It sweeps what is currently owed; a later retry may also pay newly claimed earnings. No payout idempotency key or request watermarks are required.

The facilitator records signed bytes and their signature before submission, then reconciles or resends that same transaction after an uncertain outcome. Unresolved operations remain `settlement_pending`; a timeout or unavailable transaction history does not justify building a replacement. The one conclusive expiry signal is the transaction's own blockhash: when the signer reports it invalid (`isBlockhashValid`) and a history lookup (`getConfirmedTransaction`) still finds no record of the signature, the bytes can never land, so the operation is reported as `transaction_failed` and its queue released instead of staying pending. Confirmed account reads use the execution slot as `minContextSlot` when supplied by the signer; a read the backend rejects for that floor is retried before it fails the request.

Distribution `amount` is the receiver's actual token credit in the identified transaction, including on recovery. Deduplicate accounting by network, transaction, asset and recipient rather than summing HTTP responses. The optional facilitator `onDistributionConfirmed` callback runs before recovery completion and may run more than once; it must be idempotent. Recording failures leave the original signature pending.

After distribution, `BatchChannelManager` reads the confirmed channel payout watermark before marking local claims paid. An older recovered payout cannot mark newer earnings paid. Pass `rpcUrl` to `createChannelManager` for that read; `readPayoutWatermark` can replace it. Omitting both does not fall back to a public Solana RPC. A confirmed claim without `extra.accepts` is recorded at the voucher amount unless `readSettledWatermark` or `rpcUrl` is set. A distribute without `readPayoutWatermark` or `rpcUrl` leaves the channel payable. Stale or unavailable results leave work for a later pass. Keep redemption outside the metered-request handler when payout latency should not delay responses.

`InMemoryBatchPendingSettlementStore` is the default single-process reference store and does not survive restarts. Persistent stores must retain unresolved records and implement `setIfAbsent` and `deleteIfEquals` atomically across processes. Shared deployments must also serialize overlapping distribution batches; these primitives do not provide a distributed scheduler. Stores without atomic methods provide only local serialization. Completed-result retention is an operator policy; unresolved records must not silently expire.

Custom signers should return the execution slot from `confirmTransaction`, honor `minContextSlot`, and implement `getConfirmedTransaction` with confirmed token-balance metadata. The default adapter supports these capabilities. Missing payout metadata leaves the original transaction pending.

When a channel's receiver is also its payer or the protocol treasury, aggregate token balances can combine earnings with other credits. A sweep, seal or cooperative refund of that channel is answered with `invalid_batch_settlement_svm_payout_attribution_ambiguous` and the transaction signature instead of the combined amount, and a sweep releases its queue so later sweeps of those channels are not blocked. The transaction has completed onchain: reconcile it by signature, and never repeat it as a replacement payment. The `onDistributionConfirmed` callback is not invoked for it because no amount can be attributed.

### V1 Package (`@x402/svm/v1`)

**V1 Protocol Support** - Legacy x402 protocol with simple network names

**Exports:**
- `ExactSvmSchemeV1` - V1 client implementation
- `ExactSvmSchemeV1` (from `@x402/svm/exact/v1/facilitator`) - V1 facilitator implementation
- `NETWORKS` - Array of all supported V1 network names

**Supported V1 Networks:**
```typescript
[
  "solana",          // Mainnet
  "solana-devnet",   // Devnet
  "solana-testnet"   // Testnet
]
```

### Client Registration (`@x402/svm/exact/client`)

**Convenience helper** for registering SVM support on an `x402Client`

**Exports:**
- `registerExactSvmScheme(client, config)` - Registers the exact SVM schemes on an x402Client
- `SvmClientConfig` - Configuration interface (`signer`, optional `networks` and `policies`)

**What it does:**
- Registers the V2 wildcard scheme (`solana:*`) and all V1 networks from `NETWORKS`, or only those matching `networks` when set
- Optionally applies payment policies

**Example:**
```typescript
import { x402Client } from "@x402/core/client";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import { toClientSvmSigner } from "@x402/svm";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { base58 } from "@scure/base";

const keypair = await createKeyPairSignerFromBytes(
  base58.decode(process.env.SVM_PRIVATE_KEY)
);
const signer = toClientSvmSigner(keypair);

const client = new x402Client();
registerExactSvmScheme(client, { signer });
```

## Version Differences

### V2 (Main Package)
- Network format: CAIP-2 (`solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`)
- Wildcard support: Yes (`solana:*`)
- Payload structure: Partial (core wraps with metadata)
- Extensions: Full support
- Transaction: Pre-signed by client, completed by facilitator

### V1 (V1 Package)
- Network format: Simple names (`solana-devnet`)
- Wildcard support: No (fixed list)
- Payload structure: Complete
- Extensions: Limited
- Transaction: Pre-signed by client, completed by facilitator

## Usage Patterns

### 1. Using the Registration Helper (Recommended)

```typescript
import { x402Client } from "@x402/core/client";
import { registerExactSvmScheme } from "@x402/svm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";

const client = new x402Client();
registerExactSvmScheme(client, { signer: mySvmSigner });
const paidFetch = wrapFetchWithPayment(fetch, client);
```

### 2. Direct Registration (Full Control)

```typescript
import { x402Client } from "@x402/core/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { UptoSvmScheme } from "@x402/svm/upto/client";
import { ExactSvmSchemeV1 } from "@x402/svm/v1";

const client = new x402Client()
  .register("solana:*", new ExactSvmScheme(signer)) // fixed-price
  .register("solana:*", new UptoSvmScheme(signer))  // usage-based
  .registerV1("solana-devnet", new ExactSvmSchemeV1(signer))
  .registerV1("solana", new ExactSvmSchemeV1(signer));
```

### 3. Using Config (Flexible)

```typescript
import { x402Client } from "@x402/core/client";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { ExactSvmSchemeV1 } from "@x402/svm/v1";

const client = x402Client.fromConfig({
  schemes: [
    { network: "solana:*", client: new ExactSvmScheme(signer) },
    { 
      network: "solana-devnet", 
      client: new ExactSvmSchemeV1(signer), 
      x402Version: 1 
    }
  ]
});
```

## Supported Networks

**V2 Networks** (via CAIP-2):
- `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` - Mainnet Beta
- `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` - Devnet
- `solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z` - Testnet
- `solana:*` - Wildcard (matches all Solana networks)

**V1 Networks** (simple names):
- `solana` - Mainnet
- `solana-devnet` - Devnet  
- `solana-testnet` - Testnet

## Asset Support

Supports SPL Token and Token-2022 program tokens:
- USDC (primary)
- Any SPL token with associated token accounts
- Automatically detects token program (Token vs Token-2022)

## Transaction Structure

**Exact** uses SPL Token `TransferChecked` with:
- Compute budget optimizations (unit limit + price)
- Source/destination ATAs (Associated Token Accounts)
- Partial signing (client signs, facilitator completes and submits)

**Upto** uses the payment-channels program (`open` → escrow deposit, then `settle_and_seal` + `distribute` with a server voucher for the actual amount). Details in [Upto SVM Scheme](./src/upto/README.md).

## Multi-Payee Splits (Exact)

An `exact` payment can pay the merchant and up to eight other recipients in one transaction, as specified in [scheme_exact_svm.md §5](../../../../specs/schemes/exact/scheme_exact_svm.md). The server declares each split as a carve-out in the route's `extra`; `payTo` receives the remainder.

```typescript
extra: {
  splits: [{ payTo: platformAddress, amount: "50000", memo: "platform fee" }],
}
```

A split's `amount` can be:

| Format | Example | Meaning |
|---|---|---|
| Base units | `"50000"` | Used as is |
| Price | `"$0.05"`, `0.05`, `{ amount, asset }` | Resolved like the route `price`, through the registered money parsers; the asset must match the payment asset |
| Percent | `"10%"` | Share of the total, up to two decimals, floored to a base unit like the settlement override |

The server resolves these to base units before building the requirements, so the payload is unchanged. `payTo` keeps the remainder, including any rounding dust, and the splits must leave it a positive amount (for example, percentages summing to 100 or more are rejected).

- **Facilitator**: splits are off by default. Pass `maxSplits` (0–8) to accept them and `ataCreationSponsored: true` to fund `CreateIdempotent` for recipients marked `ataCreationRequired`; both are advertised in `/supported`. Each sponsored creation spends about 0.002 SOL of facilitator funds. A recipient can close its ATA, reclaim the rent, and trigger sponsorship again on the next charge. Enabling this option therefore permits repeated rent extraction unless the operator enforces out-of-band limits per owner and mint. Splits do not automatically charge for sponsorship; fee negotiation is not implemented.
- **Server**: `enhancePaymentRequirements` throws when a route asks for more splits, or ATA sponsorship, than the selected facilitator advertises.
- **Client**: valid split requirements are accepted by default. The quoted total is distributed among `payTo` and the split recipients; the facilitator pays transaction fees and authorized ATA rent. Applications that screen recipients can inspect `selectedRequirements.extra.splits` in `x402Client.onBeforePaymentCreation` and return `{ abort: true, reason }` before construction or signing, just as for `payTo`.
- **Transaction versions**: splits work on version 0 and version 1. The client checks the built transaction against its version's size limit (1232 bytes for version 0, 4096 for version 1), so a charge with many splits and ATA creations may only fit as version 1.

## Duplicate Settlement Protection

This package includes a built-in `SettlementCache` that prevents a known race condition on Solana where the same payment transaction could be settled multiple times before on-chain confirmation. When the facilitator scheme is registered via `registerExactSvmScheme`, a single `SettlementCache` instance is automatically shared across both V1 and V2 scheme versions.

The cache rejects concurrent `/settle` calls that carry the same transaction payload, returning a `duplicate_settlement` error for the second and subsequent attempts. Entries are automatically evicted after 120 seconds (approximately twice the Solana blockhash lifetime).

**No additional configuration is required** — duplicate settlement protection is enabled by default when using the standard registration helpers.

For full details on the race condition and mitigation strategy, see the [Exact SVM Scheme Specification](../../../../specs/schemes/exact/scheme_exact_svm.md#duplicate-settlement-mitigation-recommended).

## Development

```bash
# Build
pnpm build

# Test
pnpm test

# Integration tests
pnpm test:integration

# Lint & Format
pnpm lint
pnpm format
```

## Related Packages

- `@x402/core` - Core protocol types and client
- `@x402/fetch` - HTTP wrapper with automatic payment handling
- `@x402/evm` - EVM/Ethereum implementation
- `@x402/stellar` - Stellar implementation
- `@solana/web3.js` - Solana JavaScript SDK (peer dependency)
