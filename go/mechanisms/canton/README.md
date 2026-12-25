# Canton Mechanisms

This directory contains payment mechanism implementations for the **Canton Network**.

## What This Exports

This package provides scheme implementations for Canton networks that can be used by clients, servers, and facilitators, plus the shared types, constants, reason codes, and the inline payload codec they build on.

## Exact Payment Scheme

The **exact** scheme settles a fixed amount with a CIP-56 `TransferFactory_Transfer`. The payer's participant prepares the transfer naming the merchant as receiver; the payer signs the prepared transaction but does not submit it. The signed transaction travels inline (gzip-compressed) in the payment payload, so any facilitator can relay it. The facilitator submits the payer-signed transaction onchain and pays the network traffic fee. Canton supports the exact scheme only, on x402 v2, with one asset transfer method, `transfer-factory`.

### Export Paths

The exact scheme is organized by role:

#### For Clients

**Import Path:**
```
github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/client
```

**Exports:**
- `NewExactCantonScheme(signer, config)` - Creates the client-side Canton exact mechanism. `config` may be `nil`. `RegistryTrustedParties` lets a registry token's transfer name the registry parties trusted for its admin. `MaxExecuteBeforeSeconds` (600 by default) limits the deadline that the payer signs, whatever the 402 asks for: until it passes, whoever holds the signed transfer can execute it.
- Has the signer prepare the transfer, checks the prepared bytes against the requirements before the payer signs them, then carries the signed transaction inline.
- Register it for every Canton network with the `canton:*` family.

#### For Servers

**Import Path:**
```
github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/server
```

**Exports:**
- `NewExactCantonScheme()` - Creates the server-side Canton exact mechanism. It takes no options.
- Declares the payment flows, merges the facilitator's `feePayer` and `synchronizerId` into the 402 `extra`, and checks that `asset` agrees with `extra.instrumentId`.
- Prices must be an explicit `AssetAmount` (`{ amount, asset }`); dollar-string pricing is rejected because Canton Coin has no dollar peg.

#### For Facilitators

**Import Path:**
```
github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/facilitator
```

**Exports:**
- `NewExactCantonScheme(signer, config)` - Creates the facilitator-side Canton exact mechanism. It panics when `config.Networks` is empty: a scheme registered under `canton:*` must still refuse a network it does not settle on.
- `SetPendingSettlementStore(store)` - Replaces the settlement-pending store, e.g. with a shared one for multi-replica facilitators.
- Requires a facilitator signer with participant access, e.g. `signers/canton.NewFacilitatorSigner`.

`Config` fields:

| Field | Purpose |
|---|---|
| `Networks` | Canton networks this scheme settles on; requirements on any other network are refused with `invalid_network`. Required. |
| `SynchronizerID` | The Global Synchronizer this facilitator settles on, advertised as `extra.synchronizerId`. When set, a transfer must be signed for it. |
| `PendingSettlementStore` | Remembers relays whose outcome could not be read, so a retry reconciles instead of relaying again. The default lives in memory and keeps a relay for 5 minutes. In production, pass one that survives a restart and keeps each relay until `LedgerTimeTolerance` after the transfer's deadline. Replicas need a shared one and one participant, since a record holds an offset of its ledger, and every settle of a payment routed to the same replica. |
| `LedgerTimeTolerance` | Added to a transaction's deadline to know when it can no longer commit. Zero means 120s. |
| `SchemeConfig` | Embedded trust anchors supplied out of band: `MerchantPolicy`, `MerchantAllowlist`, `MaxExecuteBeforeSeconds`, `RegistryTrustedParties`. |

## Supported Networks

Canton networks using CAIP-2 network identifiers. The identifier names the tier; the Global Synchronizer travels in `extra.synchronizerId`.

- **Canton Mainnet**: `canton:mainnet`
- **Canton Testnet**: `canton:testnet`
- **Canton Devnet**: `canton:devnet`

Use the `canton:*` wildcard to support all Canton networks.

### Default Assets

| Asset | `instrumentId` | Decimals |
|---|---|---|
| Canton Coin (`CC`, alias `canton-coin`) | `{ admin: "<DSO-party>", id: "Amulet" }` | 10 |

Canton Coin is the native unit: 1 CC = 1e10 atomic units. A registry token is priced in its own atomic units and named by its `{ admin, id }` instrument id.

## Scheme Implementation

The **exact** scheme implements fixed-amount payments:

- **Method**: CIP-56 `TransferFactory_Transfer`, relayed in one transaction (`assetTransferMethod` `transfer-factory`).
- **Signing**: the payer signs the Canton V2 hash recomputed from the prepared transaction bytes, never a hash supplied by a relay.
- **Fees**: the facilitator submits the transaction and pays the network traffic fee.
- **Verification**: proves the payer-signed transfer against the requirements from the signed bytes alone, in a fixed order: payload well-formed, payer signature over the recomputed hash, the prepared transfer's receiver, amount, instrument, memo, fee payer, and time bounds.
- **Confirmation**: settlement relays the transaction and returns its committed `updateId` as the transaction. When the outcome cannot be read it returns `settlement_pending` with a key, so the resource server's retry reconciles the earlier relay instead of submitting again.

Reason codes are identical across SDKs: `invalid_exact_canton_*` for scheme-specific refusals, plus the shared `invalid_network`, `settlement_pending`, and `unsupported_scheme`.

## Money Safety

Verify proves the payment from the signed bytes and treats anything it cannot prove as a refusal, not an internal error. A malformed payload, a forged proof, or a transient ledger read failure returns a structured `VerifyError` with a reason code, never a 5xx, so the resource server sees a clean invalid result.

On settle, an unreadable submission outcome stays `settlement_pending` with the transaction hash rather than being reported as a success or a final failure. Settle the same payload again to look the outcome up: until it is known, verify accepts the payment even after its expiry and settle gives it no other failure. A pending transfer fails for good only once the participant has seen the time after which it can no longer commit, and has no trace of it.

## Related Documentation

- **[Mechanisms Overview](../README.md)** - About mechanisms in general
- **[Canton Signers](../../signers/canton/README.md)** - Client and facilitator signer helpers
- **[Exact Canton Scheme Specification](../../../specs/schemes/exact/scheme_exact_canton.md)** - Wire format and verification rules
