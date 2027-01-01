import os
import random

from dotenv import load_dotenv
from fastapi import FastAPI, Response

from x402.extensions.eip2612_gas_sponsoring import declare_eip2612_gas_sponsoring_extension
from x402.http import FacilitatorConfig, HTTPFacilitatorClient, PaymentOption
from x402.http.middleware.fastapi import PaymentMiddlewareASGI, set_settlement_overrides
from x402.http.types import RouteConfig
from x402.mechanisms.evm.upto import UptoEvmServerScheme
from x402.schemas import Network
from x402.server import x402ResourceServer

load_dotenv()

EVM_ADDRESS = os.getenv("EVM_ADDRESS")
EVM_NETWORK: Network = "eip155:84532"  # Base Sepolia
FACILITATOR_URL = os.getenv("FACILITATOR_URL")

if not EVM_ADDRESS or not FACILITATOR_URL:
    raise ValueError("Missing required EVM_ADDRESS or FACILITATOR_URL environment variable")

# The client authorizes up to MAX_PRICE; the handler settles only what it used.
MAX_PRICE = "$0.10"
MAX_TOKENS = 1000

app = FastAPI()

facilitator = HTTPFacilitatorClient(FacilitatorConfig(url=FACILITATOR_URL))
server = x402ResourceServer(facilitator)
server.register(EVM_NETWORK, UptoEvmServerScheme())

routes = {
    "GET /api/generate": RouteConfig(
        accepts=[
            PaymentOption(
                scheme="upto",
                pay_to=EVM_ADDRESS,
                price=MAX_PRICE,
                network=EVM_NETWORK,
            ),
        ],
        mime_type="application/json",
        description="AI text generation billed by token usage",
        extensions=declare_eip2612_gas_sponsoring_extension(),
    ),
}
app.add_middleware(PaymentMiddlewareASGI, routes=routes, server=server)


@app.get("/api/generate")
async def generate(response: Response) -> dict[str, object]:
    # Stand-in for real metering: LLM tokens, bytes served, compute time, etc.
    tokens_used = random.randint(0, MAX_TOKENS)
    charged = f"{tokens_used * 100 / MAX_TOKENS:.2f}%"

    # Settle a share of the authorized maximum instead of the full amount.
    set_settlement_overrides(response, {"amount": charged})

    return {
        "result": "Here is your generated text...",
        "usage": {"tokens": tokens_used, "maxTokens": MAX_TOKENS, "charged": charged},
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=4021)
