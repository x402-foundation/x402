# x402 Batch-Settlement FastAPI Server Example

A FastAPI server that exposes a single usage-based-priced `/weather` endpoint
protected by the **batch-settlement** EVM scheme on Base Sepolia.

Clients first open an on-chain payment channel via a USDC deposit. Subsequent
requests are billed off-chain by signed vouchers, which the server's async
`BatchSettlementChannelManager` periodically claims/settles on-chain in
batches. Idle channels are cooperatively refunded after 3 minutes.

This FastAPI example uses `HTTPFacilitatorClient` with `create_channel_manager`.
For Flask or other sync servers, use `HTTPFacilitatorClientSync` with
`create_channel_manager_sync` (`BatchSettlementChannelManagerSync`).

### Facilitator-managed custody

Set `VOUCHER_STORE_MODE=facilitator` and point `FACILITATOR_URL` at a facilitator
that advertises `voucherManager: ["server", "facilitator"]` in `/supported` (for
example the Go facilitator with its voucher store enabled). The server becomes a
pass-through: every voucher goes through facilitator `/verify` and `/settle`, and
the facilitator owns claim/settle/refund scheduling, so no channel manager runs.

```python
BatchSettlementEvmSchemeServerConfig(
    voucher_store_mode="facilitator",
    refund_authorizer_signer=refund_signer,  # or rely on the facilitator's delegatedRefund: true
)
```

## Setup

```bash
uv sync --reinstall-package x402
```

## Environment

| Variable | Required | Description |
| --- | --- | --- |
| `EVM_ADDRESS` | yes | Receiver/payee address (checksum hex). |
| `FACILITATOR_URL` | yes | URL of a batch-settlement-aware facilitator. |
| `EVM_RECEIVER_AUTHORIZER_PRIVATE_KEY` | no | Local receiver-authorizer key. Defaults to the facilitator. Incompatible with `VOUCHER_STORE_MODE=facilitator`. |
| `VOUCHER_STORE_MODE` | no | `facilitator` for facilitator-managed custody; default is self-managed. |
| `EVM_REFUND_AUTHORIZER_PRIVATE_KEY` | no | Managed mode only: signs cooperative refunds when the facilitator does not advertise `delegatedRefund: true`. |
| `STORAGE_DIR` | no | Directory to persist channel state across restarts. |
| `DEFERRED_WITHDRAW_DELAY_SECONDS` | no | Self-managed channel withdraw delay (default 86400); ignored in managed mode (the facilitator advertises `withdrawDelay`). |
| `PORT` | no | Listen port (default 4021). |

## Run

```bash
uv run python main.py
```

## Endpoints

- `GET /weather` — protected; usage-based-priced at a random 1–100% of `$0.01`. Every 402 also includes `extra.minDeposit` (SDK default `10 × amount`) so clients can size the channel deposit. Override per route with `accepts.extra.minDeposit` (`"$0.10"` on the default asset, or an atomic string). The server announces the hint only; it does not reject smaller deposits unless you set `enforce_min_deposit=True`.
- `GET /health` — unprotected.

The fixed-price `upfront` payment flow (`GET /weather-upfront` in the TypeScript and Go examples) is not supported by the Python SDK yet.
