# x402 Upto Example Server (Python)

FastAPI server demonstrating usage-based billing with the `upto` scheme. The client authorizes a maximum price; the handler settles only what the request used.

```python
@app.get("/api/generate")
async def generate(response: Response) -> dict[str, object]:
    tokens_used = run_model()
    set_settlement_overrides(response, {"amount": f"{tokens_used * 100 / MAX_TOKENS:.2f}%"})
    return {...}
```

`amount` accepts raw atomic units (`"50000"`), a percentage of the route maximum with up to two decimals (`"50%"`) or a dollar price (`"$0.05"`). See [Upto](../../../../docs/schemes/upto.mdx) for the scheme and the supported formats.

## Prerequisites

- Python 3.10+
- uv (install via [docs.astral.sh/uv](https://docs.astral.sh/uv/getting-started/installation/))
- An EVM address to receive payments
- URL of a facilitator that supports `upto` on Base Sepolia, see [facilitator list](https://www.x402.org/ecosystem?category=facilitators)

## Setup

1. Copy `.env-local` to `.env`:

```bash
cp .env-local .env
```

and fill required environment variables:

- `EVM_ADDRESS` — Ethereum address to receive payments
- `FACILITATOR_URL` — facilitator endpoint URL

2. Install dependencies:

```bash
uv sync --reinstall-package x402
```

3. Run the server:

```bash
uv run python main.py
```

## Testing the Server

The example clients register only the `exact` scheme. To pay this server, register `upto` on the client as well:

```python
from x402.mechanisms.evm import EthAccountSignerWithRPC
from x402.mechanisms.evm.upto import UptoEvmScheme

client.register("eip155:*", UptoEvmScheme(EthAccountSignerWithRPC(account, rpc_url=rpc_url)))
```

The route declares EIP-2612 gas sponsoring, so a wallet without a Permit2 allowance can still pay. Signing that permit needs a signer that can read the chain, hence `EthAccountSignerWithRPC`.

Then run the httpx client with `ENDPOINT_PATH=/api/generate`:

```bash
cd ../../clients/httpx
# Ensure .env is setup
uv run python main.py
```

The 402 response advertises `scheme: "upto"` with the $0.10 maximum. The `PAYMENT-RESPONSE` header carries the settled amount, which is at most the maximum.

## Example Endpoint

`GET /api/generate` authorizes up to 0.10 USDC on Base Sepolia and settles a share of it based on simulated token usage.
