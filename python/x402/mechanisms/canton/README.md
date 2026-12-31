# x402 Canton Mechanism

Canton Network implementation of the x402 payment protocol using the **Exact** payment scheme. A payment is a [CIP-56](https://github.com/canton-foundation/cips/blob/main/cip-0056/cip-0056.md) transfer of Canton Coin or of a registry token. x402 V2 only.

The payer signs a transfer to the merchant but does not submit it. The signed transaction travels in the payment payload. The facilitator verifies it, submits it through its own participant and pays the traffic fee.

## Installation

```bash
uv add x402[canton]
```

## Quick Start

### Client

```python
import os

from x402 import x402Client
from x402.mechanisms.canton import ExternalPartySigner, LedgerClient, ScanClient
from x402.mechanisms.canton.exact import ExactCantonClientScheme

signer = ExternalPartySigner(
    os.environ["CANTON_PARTY"],
    os.environ["CANTON_PRIVATE_KEY"],
    ledger=LedgerClient(
        os.environ["CANTON_PARTICIPANT_URL"],
        user_id=os.environ["CANTON_USER_ID"],
        synchronizer_id=os.environ["CANTON_SYNCHRONIZER_ID"],
        token=os.environ["CANTON_TOKEN"],
    ),
    scan=ScanClient(os.environ["CANTON_SCAN_URL"]),
)

client = x402Client()
client.register("canton:*", ExactCantonClientScheme(signer))
```

- `CANTON_PARTY` is an external party hosted on the participant, `CANTON_PRIVATE_KEY` its Ed25519 key in PKCS8 PEM.
- `CANTON_PARTICIPANT_URL` is the JSON Ledger API of a participant on Canton 3.5 or later.
- `CANTON_TOKEN` is an access token of the ledger user `CANTON_USER_ID`, which needs the `CanReadAs` right for the party. `token` may also be a function that returns the current one.
- `CANTON_SYNCHRONIZER_ID` is the id of the Global Synchronizer. The participant lists it under `/v2/state/connected-synchronizers`.
- `CANTON_SCAN_URL` is the Scan of a super validator, which supplies the contracts of a Canton Coin transfer.

The client checks the prepared transaction before it signs, and refuses anything but the transfer that the merchant requires.

Until its deadline passes, whoever holds the signed transfer can execute it. The client signs deadlines of up to 10 minutes; `max_execute_before_seconds` sets another limit.

Default spend controls recognize Canton Coin and cap a payment at 1 CC. A registry token needs an `allowed_assets` entry.

### Server

```python
import os

from x402 import x402ResourceServer
from x402.http import PaymentOption
from x402.mechanisms.canton.exact import ExactCantonServerScheme
from x402.schemas import AssetAmount

server = x402ResourceServer(facilitator_client)
server.register("canton:*", ExactCantonServerScheme())

option = PaymentOption(
    scheme="exact",
    network="canton:mainnet",
    pay_to=os.environ["CANTON_ADDRESS"],
    price=AssetAmount(
        amount="100000000",  # 0.01 CC
        asset="CC",
        extra={
            "instrumentId": {"admin": os.environ["CANTON_INSTRUMENT_ADMIN"], "id": "Amulet"},
        },
    ),
)
```

Prices are explicit amounts in atomic units, 10 decimals for Canton Coin. Dollar prices are refused, because Canton Coin has no fixed exchange rate.

| `extra` field          | Purpose                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `instrumentId`         | The token to pay, required. `admin` is the party that issues it, the DSO for Canton Coin. |
| `memo`                 | Text of up to 256 bytes that the transfer must carry.                                     |
| `executeBeforeSeconds` | How long the transfer stays valid: 60 by default, at most the client's limit.             |
| `paymentFlow`          | `upfront` settles before the handler runs, `authorization` (the default) after it.        |

Scan returns the DSO party under `/api/scan/v0/dso-party-id`.

The merchant needs a live `TransferPreapproval` for the token, otherwise the payment is refused:

- For Canton Coin, `pnpm setup:canton-preapproval` in the [advanced server example](../../../../examples/typescript/servers/advanced/README.md) creates and renews it. The merchant pays a small fee in Canton Coin. On DevNet, get some from a [CC tap](https://docs.canton.network/sdks-tools/sdks/wallet-sdk/guides/performing-a-cc-tap).
- For a registry token, create it with the token's registry.

A signed transaction makes a large header. Let servers and proxies accept `PAYMENT-SIGNATURE` headers of 16 KiB.

### Facilitator

```python
import os

from x402 import x402FacilitatorSync
from x402.mechanisms.canton import FacilitatorLedgerSigner, LedgerClient
from x402.mechanisms.canton.exact import ExactCantonFacilitatorScheme

signer = FacilitatorLedgerSigner(
    [os.environ["CANTON_FACILITATOR_PARTY"]],
    LedgerClient(
        os.environ["CANTON_PARTICIPANT_URL"],
        user_id=os.environ["CANTON_USER_ID"],
        synchronizer_id=os.environ["CANTON_SYNCHRONIZER_ID"],
        token=os.environ["CANTON_TOKEN"],
    ),
)

facilitator = x402FacilitatorSync()
facilitator.register(
    ["canton:mainnet"],
    ExactCantonFacilitatorScheme(
        signer,
        ["canton:mainnet"],
        synchronizer_id=os.environ["CANTON_SYNCHRONIZER_ID"],
    ),
)
```

Verification and settlement are synchronous. Run them in a worker thread of an async application:

```python
result = await asyncio.to_thread(facilitator.settle, payload, requirements)
```

`CANTON_FACILITATOR_PARTY` is the party that the facilitator advertises as `extra.feePayer`.

The ledger user needs `CanExecuteAs` and `CanReadAs` for the payers. To serve any payer, grant it `CanExecuteAsAnyParty` and `CanReadAsAnyParty`.

The payer's public keys are read from the participant, which serves them from Canton 3.5.10 on. For an older one, pass `read_signing_keys` to `FacilitatorLedgerSigner`, a function that returns the Ed25519 keys of a party.

| Option                          | Purpose                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `synchronizer_id`               | Advertised in `extra.synchronizerId`. Every transfer must be signed for it.                  |
| `registry_trusted_parties`      | The registry tokens to accept, see [Registry Tokens](#registry-tokens).                      |
| `merchant_policy`               | Whom to relay for: `open` (default), `provider`, `allowlist` or `provider-or-allowlist`.     |
| `merchant_allowlist`            | The merchants that an allowlist policy admits.                                               |
| `max_execute_before_seconds`    | How far ahead a transfer may expire. No limit by default.                                    |
| `ledger_time_tolerance_seconds` | How long after its expiry a transfer may still be recorded. 120 by default.                  |
| `pending_store`                 | Remembers relays whose outcome is not known yet. In memory by default.                       |

The `provider` policy admits merchants whose Canton Coin preapproval is provided by a party of the facilitator.

## Settlement

`settle` succeeds once the transfer is committed, and returns its `updateId`.

When the outcome cannot be read, `settle` returns `settlement_pending` with the hash of the transaction. Settle the same payload again: the facilitator then looks the outcome up and does not relay a second time. Do not ask the payer for a new payment, the first one may have been made.

Until the outcome is known, `verify` accepts the payment even after its expiry, and `settle` gives it no other failure.

A pending transfer is reported as failed once the participant has seen the time after which it can no longer be recorded, and has no trace of it. This takes a participant that hosts the payer and is connected to the synchronizer. On any other one the payment stays pending.

The outcome can only be looked up while the store remembers the relay. The default store lives in one process and keeps a relay for 5 minutes. In production, pass a `pending_store` that survives a restart and keeps each relay until `ledger_time_tolerance_seconds` after the transfer's expiry. Several replicas need a shared store and one participant, since an entry holds an offset of its ledger. Route every settle of a payment to the same replica.

## Registry Tokens

A registry token names its registrar in `instrumentId.admin`. Its transfers also involve parties of the registry, which both sides have to know:

```python
trusted = {registrar: [registry_operator]}

ScanClient(scan_url, token_registries={registrar: registry_url})
ExactCantonClientScheme(client_signer, registry_trusted_parties=trusted)
ExactCantonFacilitatorScheme(facilitator_signer, networks, registry_trusted_parties=trusted)
```

A facilitator accepts only registrars listed there. Canton Coin needs no entry.

## Supported Networks

- `canton:mainnet` - Canton MainNet
- `canton:testnet` - Canton TestNet
- `canton:devnet` - Canton DevNet
- `canton:*` - Wildcard for clients and servers

## Custom Signers

`ExternalPartySigner` and `FacilitatorLedgerSigner` implement the `ClientCantonSigner` and `FacilitatorCantonSigner` protocols. Implement these to sign with another wallet or to reach the ledger another way. The schemes check the transfer with any signer, but only `verify_signature` checks the hash and the signature.

## Technical Details

See the [Exact Canton scheme specification](../../../../specs/schemes/exact/scheme_exact_canton.md) for the wire format, the verification rules and the reason codes.
