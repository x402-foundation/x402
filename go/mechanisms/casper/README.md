# Casper Mechanisms

This directory contains payment mechanism implementations for **Casper Network**.

## What This Exports

This package provides scheme implementations for Casper networks that can be used by clients, servers, and facilitators.

## Exact Payment Scheme

The **exact** scheme implementation enables fixed-amount payments of CEP-18 tokens using [CEP-3009](https://github.com/casper-network/ceps/blob/master/text/3009-transfer-with-authorization.md) `transfer_with_authorization`. The client signs an EIP-712 authorization off-chain; the facilitator relays it on-chain and pays the gas. Casper supports the exact and [upto](#upto-payment-scheme) schemes, on x402 v2.

### Export Paths

The exact scheme is organized by role:

#### For Clients

**Import Path:**
```
github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/client
```

**Exports:**
- `NewExactCasperScheme(signer)` - Creates client-side Casper exact payment mechanism
- Used for creating payment payloads signed with an ed25519 or secp256k1 key
- Requires `extra.name` and `extra.version`, and rejects invalid `payTo` addresses before signing

#### For Servers

**Import Path:**
```
github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/server
```

**Exports:**
- `NewExactCasperScheme()` - Creates server-side Casper exact payment mechanism
- Used for building payment requirements and parsing prices
- Supports custom money parsers via `RegisterMoneyParser()`
- Fills in the network's default asset when none is given, converts decimal amounts for registered assets, and adds the asset's EIP-712 `name`/`version` to `extra`

Custom tokens must be priced in atomic units and must supply `extra.name` and `extra.version`, since their decimals and domain cannot be inferred.

#### For Facilitators

**Import Path:**
```
github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/facilitator
```

**Exports:**
- `NewExactCasperScheme(signer, config)` - Creates facilitator-side Casper exact payment mechanism
- Used for verifying authorization signatures and settling payments on-chain
- Requires a facilitator signer with Casper RPC integration, e.g. `signers/casper.NewFacilitatorSigner`
- `SetPendingSettlementStore(store)` - Replaces the in-memory settlement-pending store, e.g. with a shared one for multi-replica facilitators

`ExactCasperSchemeConfig` fields (all optional):

| Field | Purpose |
|---|---|
| `LimitedPaymentMotes` | Gas payment for the settlement transaction (default 2.5 CSPR) |
| `LegacyPackagesWithAmountArg` | Token packages whose entry point takes `amount` instead of `value` |
| `SettlementCache` | Duplicate-settlement cache; share one instance across scheme instances |

## Upto Payment Scheme

The **upto** scheme lets a client authorize a maximum amount while the resource server settles whatever was actually used (including zero). The client signs an EIP-712 `PermitWitnessTransferFrom` over a Permit2 contract; the facilitator submits it through the `x402UptoPermit2Proxy`, which pulls the settled amount with `transfer_from` and pays the gas. Upto is deployed on **`casper:casper-test` only**; every role fails on `casper:casper` with an "upto not deployed on network" error. Permit2 and proxy addresses always come from the SDK's built-in table, never from the payload or `extra`.

### Export Paths

| Role | Import path | Constructor |
|---|---|---|
| Client | `github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/client` | `NewUptoCasperScheme(signer)` |
| Server | `github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/server` | `NewUptoCasperScheme()` (supports `RegisterMoneyParser()`) |
| Facilitator | `github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/facilitator` | `NewUptoCasperScheme(signer, config)` |

The scheme id is `casper.SchemeUpto` (`"upto"`). `casper.GetUptoContracts(network)` returns the canonical Permit2 and proxy packages, or an error on networks without a deployment. On networks with an upto deployment the facilitator announces its own 00-tagged `facilitatorAddress` in `GetExtra` (nil elsewhere); the client binds it into the signed witness. `GetSigners` returns the signer's addresses unchanged, like exact.

```go
import (
    uptoclient "github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/client"
    uptoserver "github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/server"
    uptofacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/casper/upto/facilitator"
)

client.Register("casper:casper-test", uptoclient.NewUptoCasperScheme(clientSigner))
resourceServer.Register("casper:casper-test", uptoserver.NewUptoCasperScheme())
facilitator.Register([]x402.Network{"casper:casper-test"}, uptofacilitator.NewUptoCasperScheme(facilitatorSigner, nil))
```

### Facilitator Configuration

`UptoCasperSchemeConfig` fields (all optional; pass `nil` for defaults):

| Field | Purpose |
|---|---|
| `LimitedPaymentMotes` | Gas payment for the proxy settlement transaction (default 5.5 CSPR) |
| `SettlementCache` | Duplicate-settlement cache; may be shared with exact scheme instances (keys differ) |
| `DeadlineSkewSeconds` | Clock skew allowed beyond `maxTimeoutSeconds` when bounding `deadline` (default 60) |

`SetPendingSettlementStore(store)` replaces the in-memory settlement-pending store, e.g. with a shared one for multi-replica facilitators.

### One-Time Permit2 Approval (Phase 1)

The payer must approve Permit2 on the CEP-18 token once, before the first upto payment: `token.approve(Permit2, amount)`. The SDK does not send this transaction. Verification fails with `permit2_allowance_required` when the allowance does not cover the authorized maximum; a balance below the maximum returns `insufficient_funds`. For the e2e harness, the client account must have approved Permit2 on the token beforehand.

### Verification and Settlement

- **Verification**: uses chain time from the latest block; checks the signature, payer, recipient, facilitator binding, validity window, the Permit2 nonce, that Permit2 is not paused (`invalid_upto_casper_permit2_paused`), and the CEP-18 allowance to Permit2 and balance at one block. When a speculative RPC URL is configured, it also runs a `speculative_exec` simulation (`permit2_simulation_failed` on failure).
- **Trusted speculative endpoint**: the simulation sends the speculative RPC endpoint (signer `SpeculativeRpcURLs`) a settle deploy signed by the facilitator, for the full permitted amount at verify and for the settlement amount at settle, with a 16-second TTL. The endpoint could broadcast it within that window: the payer would be charged, and the facilitator's own settle transaction would then revert with `permit2_invalid_nonce`. Configure only your own node or an endpoint you trust.
- **Settlement**: the resource server may settle any amount from 0 up to the authorized maximum; a larger amount is rejected (`invalid_upto_casper_payload_settlement_exceeds_amount`).
- **Access control**: expose `/settle` only to trusted resource servers. Anyone holding a copied `PAYMENT-SIGNATURE` header could settle for 0 (locking the authorization until its deadline) or for a tiny amount.
- **Zero settlement**: submits no transaction and checks only the payload, bindings, signature and `amount <= permitted.amount`; the validity window, nonce, pause, allowance and balance are not checked, and no RPC call is made. The authorization is blocked from replay until its `deadline`.
- **Deduplication**: keyed on (network, payer, nonce); a concurrent second settle returns `duplicate_settlement`.
- **Confirmation**: a confirmation timeout returns `settlement_pending` with the transaction hash; the resource server's retry reconciles instead of broadcasting again.

Error codes follow the [Upto Casper scheme specification](../../../specs/schemes/upto/scheme_upto_casper.md); on-chain reverts map to the Casper-specific codes (e.g. `permit2_invalid_nonce`, `insufficient_funds`). The Go SDK has no HTTP-status hook for `permit2_allowance_required`, so it is returned as a reason only.

## Supported Networks

Casper networks using CAIP-2 network identifiers:

- **Casper Mainnet**: `casper:casper`
- **Casper Testnet**: `casper:casper-test`

Use `casper:*` wildcard to support all Casper networks. Other `casper:<chain_name>` networks work when the signer is configured with an RPC URL for them.

### Default Assets

| Network | Asset | Contract package hash | Decimals |
|---|---|---|---|
| `casper:casper` | csprUSD | `23036be872bd574590a2c43d4a4eff76b18b4bca815790742841002fdab22cee` | 6 |
| `casper:casper-test` | csprUSD | `0cb6f94834c60510d532b0ae077b18b4100874a4c867396d61c2b13c790ead52` | 6 |

## Scheme Implementation

The **exact** scheme implements fixed-amount payments:

- **Method**: CEP-3009 `transfer_with_authorization` on a CEP-18 token
- **Signing**: client signs an EIP-712 `TransferWithAuthorization` digest; `publicKey` and `signature` carry a 1-byte algorithm tag (`01` ed25519, `02` secp256k1, low-s enforced)
- **Fees**: transaction gas paid by the facilitator
- **Verification**: signature, payer derived from the public key, amount, recipient, strict validity window, then either `speculative_exec` (when a speculative RPC URL is configured) or targeted state checks of the token contract, payer balance, and nonce at one block
- **Confirmation**: settlement waits for execution; a confirmation timeout returns `settlement_pending` with the transaction hash so the resource server's retry reconciles instead of broadcasting again

## Duplicate Settlement Protection

The facilitator rejects a second concurrent `/settle` of the same authorization (token, payer, nonce) with `duplicate_settlement`, so it never broadcasts two transactions for one nonce and pays gas for the one that fails. Entries are evicted after `casper.SettlementTTL` (120 seconds). Share one cache when several scheme instances serve the same tokens:

```go
import casper "github.com/x402-foundation/x402/go/v2/mechanisms/casper"
import casperfacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/facilitator"

cache := casper.NewSettlementCache()
config := &casperfacilitator.ExactCasperSchemeConfig{SettlementCache: cache}

mainnetScheme := casperfacilitator.NewExactCasperScheme(signer, config)
testnetScheme := casperfacilitator.NewExactCasperScheme(signer, config)
```

## Related Documentation

- **[Mechanisms Overview](../README.md)** - About mechanisms in general
- **[Casper Signers](../../signers/casper/README.md)** - Client and facilitator signer helpers
- **[Upto Casper Scheme Specification](../../../specs/schemes/upto/scheme_upto_casper.md)** - Wire format, verification rules and error codes
- **[Exact Casper Scheme Specification](../../../specs/schemes/exact/scheme_exact_casper.md)** - Wire format and verification rules
