# Canton Signers

Client and facilitator signer helpers for Canton-based x402 payments, built on a participant's JSON Ledger API and an SV Scan.

## Client Signer

The client signer prepares and signs a CIP-56 `TransferFactory_Transfer` for an external party that holds its own Ed25519 key.

```go
import (
    "os"

    x402CantonClient "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/client"
    "github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
    cantonsigners "github.com/x402-foundation/x402/go/v2/signers/canton"
)

signer, err := cantonsigners.NewClientSigner(cantonsigners.ClientSignerConfig{
    Ledger: ledger.Config{
        ParticipantURL: os.Getenv("CANTON_PARTICIPANT_URL"),
        Token:          os.Getenv("CANTON_TOKEN"),
        UserID:         os.Getenv("CANTON_USER_ID"),
        SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
    },
    Scan:          ledger.ScanConfig{ScanURL: os.Getenv("CANTON_SCAN_URL")},
    Party:         os.Getenv("CANTON_PARTY"),
    PrivateKeyPEM: os.Getenv("CANTON_PRIVATE_KEY"),
})
if err != nil {
    log.Fatal(err)
}

cantonScheme := x402CantonClient.NewExactCantonScheme(signer, nil)
```

`NewClientSigner` fails when `PrivateKeyPEM` is not a PKCS8 Ed25519 key. The signer implements `canton.ClientCantonSigner`:

- `Party()` - the payer party this signer acts as.
- `PrepareTransfer(ctx, req)` - reads the payer's holdings, resolves the transfer factory on Scan (or the instrument admin's token registry), and interactive-prepares the transfer, returning the prepared transaction bytes.
- `SignPrepared(ctx, bytes)` - recomputes the Canton V2 hash of the prepared bytes and signs it with the payer's key.

## Facilitator Signer

The facilitator signer relays payer-signed transactions through a participant. It holds no payer key.

```go
import (
    "os"

    "github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
    cantonsigners "github.com/x402-foundation/x402/go/v2/signers/canton"
)

signer := cantonsigners.NewFacilitatorSigner(cantonsigners.FacilitatorSignerConfig{
    Ledger: ledger.Config{
        ParticipantURL: os.Getenv("CANTON_PARTICIPANT_URL"),
        Token:          os.Getenv("CANTON_TOKEN"),
        UserID:         os.Getenv("CANTON_USER_ID"),
        SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
    },
    FacilitatorParties: []string{os.Getenv("CANTON_FACILITATOR_PARTY")},
})
```

The signer implements `canton.FacilitatorCantonSigner`:

- `GetAddresses()` - the facilitator parties this deployment relays as; a payment's `feePayer` must be one of them.
- `VerifySignature(ctx, req)` - recomputes the V2 hash from the prepared bytes, requires it to equal the claimed hash, and verifies the payer's Ed25519 signature over it against each of the payer's published signing keys.
- `ExecuteSubmission(ctx, req)` - relays the payer-signed transaction and returns its committed `updateId`.
- `LookupSubmission(ctx, req)` - finds the outcome of a relay whose result could not be read.

By default the payer's signing keys are read from the participant's JOSE route for `Ledger.SynchronizerID`. A participant older than Canton 3.5.10 does not serve that route and needs a `FetchPayerSigningKeys` lookup in the config.

## Configuration

Both signers take a `ledger.Config` for the JSON Ledger API of a participant on Canton 3.5 or later:

| Field | Purpose |
|---|---|
| `ParticipantURL` | JSON Ledger API base URL |
| `Token` / `TokenProvider` | Bearer token, or a per-request provider |
| `UserID` | Ledger user that prepares, executes, and reads completions |
| `SynchronizerID` | Synchronizer to prepare and settle on and to read topology keys from |
| `Timeout` | Per-request timeout; zero means 10s |
| `HTTPClient` | Defaults to `http.DefaultClient` |

The client signer also takes a `ledger.ScanConfig` for the SV Scan:

| Field | Purpose |
|---|---|
| `ScanURL` | SV Scan base URL |
| `Flavor` | `sv` (default) or `validator`; only an SV Scan resolves Canton Coin factories |
| `FallbackURLs` | Further SV Scan bases, tried when `ScanURL` keeps failing transiently |
| `Token` / `TokenProvider` | Bearer for SV Scan bases; never sent to a token registry |
| `TokenRegistries` | Maps an instrument admin party to its token registry base URL |

Suggested environment variables: `CANTON_PARTICIPANT_URL`, `CANTON_TOKEN`, `CANTON_USER_ID`, `CANTON_SYNCHRONIZER_ID`, `CANTON_SCAN_URL`, `CANTON_PARTY`, `CANTON_PRIVATE_KEY`, and `CANTON_FACILITATOR_PARTY` for the facilitator.

## Supported Networks

Works with all Canton networks the mechanism supports:

- `canton:mainnet` - Canton Mainnet
- `canton:testnet` - Canton Testnet
- `canton:devnet` - Canton Devnet
- `canton:*` - Wildcard for all Canton networks

## Money Safety

The client recomputes the Canton hash from the prepared bytes it has already checked against the payment requirements and signs that hash, so a relay cannot substitute the hash of another transaction. The facilitator rebinds the hash the same way before checking the signature. A failure to read the payer's signing keys is returned as an error, not a silent refusal, so verify answers a ledger error and a pending settlement stays pending instead of being mistaken for an invalid signature.

## Testing

```bash
go test github.com/x402-foundation/x402/go/v2/signers/canton -v
```

The package tests use `httptest` fakes for the participant and Scan, so they make no network calls.

## Related

- [../README.md](../README.md) - Signers package overview
- [../../mechanisms/canton/README.md](../../mechanisms/canton/README.md) - Canton mechanism documentation
- [../../../specs/schemes/exact/scheme_exact_canton.md](../../../specs/schemes/exact/scheme_exact_canton.md) - Wire format and verification rules
