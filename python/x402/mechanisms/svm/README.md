# x402 SVM Mechanism

Solana implementation of the x402 payment protocol using the **Exact** payment scheme with SPL Token transfers.

## Installation

```bash
uv add 'x402[svm]'
```

## Overview

Three components for handling x402 payments on Solana:

- **Client** (`ExactSvmClientScheme`) - Creates signed token transfer transactions
- **Server** (`ExactSvmServerScheme`) - Builds payment requirements, parses prices
- **Facilitator** (`ExactSvmFacilitatorScheme`) - Verifies transactions, completes and submits

## Quick Start

### Client

```python
from x402 import x402Client
from x402.mechanisms.svm.exact import ExactSvmScheme
from x402.mechanisms.svm import KeypairSigner
from solders.keypair import Keypair

keypair = Keypair.from_base58_string("...")
signer = KeypairSigner(keypair)

client = x402Client()
client.register("solana:*", ExactSvmScheme(signer=signer))

payload = await client.create_payment_payload(payment_required)
```

### Server

```python
from x402 import x402ResourceServer
from x402.mechanisms.svm.exact import ExactSvmServerScheme

server = x402ResourceServer(facilitator_client)
server.register(
    "solana:*",
    ExactSvmServerScheme(rpc_url="https://api.mainnet-beta.solana.com"),
)
```

The optional server RPC URL adds `recentBlockhash` and `lastValidBlockHeight`
transaction-construction hints to payment requirements. If it is omitted or the
lookup fails, clients fetch a fresh blockhash from their configured network RPC.

### Facilitator

```python
from x402 import x402Facilitator
from x402.mechanisms.svm.exact import ExactSvmFacilitatorScheme
from x402.mechanisms.svm import FacilitatorKeypairSigner

signer = FacilitatorKeypairSigner(keypair, rpc_client)

facilitator = x402Facilitator()
facilitator.register(
    ["solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"],  # Mainnet
    ExactSvmFacilitatorScheme(wallet=signer),
)
```

## Exports

### `x402.mechanisms.svm.exact`

| Export | Description |
|--------|-------------|
| `ExactSvmScheme` | Client scheme (alias for `ExactSvmClientScheme`) |
| `ExactSvmClientScheme` | Client-side transaction creation |
| `ExactSvmServerScheme` | Server-side requirement building |
| `ExactSvmFacilitatorScheme` | Facilitator verification/settlement |
| `register_exact_svm_client()` | Helper to register client |
| `register_exact_svm_server()` | Helper to register server |
| `register_exact_svm_facilitator()` | Helper to register facilitator |

### `x402.mechanisms.svm`

| Export | Description |
|--------|-------------|
| `ClientSvmSigner` | Protocol for client signers |
| `FacilitatorSvmSigner` | Protocol for facilitator signers |
| `KeypairSigner` | Client signer using Solana keypair |
| `FacilitatorKeypairSigner` | Facilitator signer with RPC client |
| `TransactionOnchainFailureError` | Confirmed or finalized execution failure |
| `DEFAULT_ASSETS` | USD-pegged default asset table (CAIP-2 → asset list) |
| `get_default_asset` / `find_default_asset` | Forward and reverse default-asset lookups |
| `NETWORK_CONFIGS` / `get_network_config` | Per-network transport endpoints (`rpc_url`, `ws_url`) |
| `V1_NETWORKS` | List of V1 network names |

Custom facilitator signers must raise `TransactionOnchainFailureError` from
`confirm_transaction` only for execution errors at `confirmed` or `finalized`.
V2 returns `transaction_failed` with the original signature and releases the
pending and duplicate entries. Other confirmation exceptions, including timeouts
and RPC errors, retain `settlement_pending` for reconciliation. Continue polling
for `processed` results, even when they contain an execution error.

## Supported Networks

**V2 Networks** (CAIP-2 format):
- `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` - Mainnet Beta
- `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` - Devnet
- `solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z` - Testnet
- `solana:*` - Wildcard (all Solana networks)

**V1 Networks** (legacy names):
- `solana` - Mainnet
- `solana-devnet` - Devnet
- `solana-testnet` - Testnet

## Asset Support

Supports SPL Token and Token-2022:
- USDC (primary)
- Any SPL token with associated token accounts
- Automatic token program detection (Token vs Token-2022)

## Technical Details

### Transaction Structure

The Exact scheme creates a partially-signed transaction:

1. Compute budget instructions (unit limit + price)
2. SPL Token `TransferChecked` instruction
3. Client signs payer portion
4. Facilitator completes signature and submits

### Associated Token Accounts

Automatic ATA derivation for source and destination addresses.

## Duplicate Settlement Protection

This package includes a built-in `SettlementCache` that prevents a known race condition on Solana where the same payment transaction could be settled multiple times before on-chain confirmation. When the facilitator scheme is registered via `register_exact_svm_facilitator()`, a single `SettlementCache` instance is automatically shared across both V1 and V2 scheme versions.

The cache rejects concurrent `/settle` calls that carry the same transaction payload, returning a `duplicate_settlement` error for the second and subsequent attempts. Entries are automatically evicted after 120 seconds (approximately twice the Solana blockhash lifetime).

**No additional configuration is required** — duplicate settlement protection is enabled by default when using the standard registration helpers.

For full details on the race condition and mitigation strategy, see the [Exact SVM Scheme Specification](../../../../specs/schemes/exact/scheme_exact_svm.md#duplicate-settlement-mitigation-recommended).

## Multi-payee splits

Valid SVM exact requirements with `extra.splits` are accepted by default. The quoted total is distributed among the primary `payTo` and the declared split recipients; splits do not add to that total. The facilitator pays transaction fees and any authorized ATA rent.

A split's `amount` on the server accepts a base-unit string (`"50000"`), a percent of the total (`"10%"`), or any price the route accepts (`"$0.05"`, a number, an `AssetAmount`), which is resolved to base units before the requirements are built. `payTo` keeps the remainder, including rounding dust, and the splits must leave it a positive amount.

Applications that screen recipients can inspect all split terms in the core client's `on_before_payment_creation` hook and abort before construction or signing, just as for `payTo`. Recipient policy is optional; schema, amount, transfer-matching, and sponsorship validation remain mandatory.
