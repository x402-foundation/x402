"""All Networks Server Example.

Demonstrates how to create a server that supports all available networks with
optional chain configuration via environment variables.

New chain support should be added here in alphabetic order by network prefix
(e.g., "canton" before "cardano" before "eip155" before "solana" before "tvm").
"""

import os
import sys

from dotenv import load_dotenv
from fastapi import FastAPI
from pydantic import BaseModel

from x402.http import FacilitatorConfig, HTTPFacilitatorClient, PaymentOption
from x402.http.middleware.fastapi import PaymentMiddlewareASGI
from x402.http.types import RouteConfig
from x402.mechanisms.canton import CANTON_MAINNET_CAIP2
from x402.mechanisms.canton.exact import ExactCantonServerScheme
from x402.mechanisms.cardano.exact import ExactCardanoServerScheme
from x402.mechanisms.evm.exact import ExactEvmServerScheme
from x402.mechanisms.svm.exact import ExactSvmServerScheme
from x402.mechanisms.tvm import TVM_TESTNET
from x402.mechanisms.tvm.exact import ExactTvmServerScheme
from x402.schemas import AssetAmount, Network
from x402.server import x402ResourceServer

load_dotenv()

# Configuration - optional per network
CANTON_ADDRESS = os.getenv("CANTON_ADDRESS")
CARDANO_ADDRESS = os.getenv("CARDANO_ADDRESS")
EVM_ADDRESS = os.getenv("EVM_ADDRESS")
SVM_ADDRESS = os.getenv("SVM_ADDRESS")
TVM_ADDRESS = os.getenv("TVM_ADDRESS")

# Validate at least one address is provided
if not any((CANTON_ADDRESS, CARDANO_ADDRESS, EVM_ADDRESS, SVM_ADDRESS, TVM_ADDRESS)):
    print("❌ Configure CANTON_ADDRESS, CARDANO_ADDRESS, EVM_ADDRESS, SVM_ADDRESS, or TVM_ADDRESS")
    sys.exit(1)

# Network configuration
CANTON_NETWORK: Network = os.getenv("CANTON_NETWORK", CANTON_MAINNET_CAIP2)
CARDANO_NETWORK: Network = os.getenv("CARDANO_NETWORK", "cardano:preprod")
EVM_NETWORK: Network = "eip155:84532"  # Base Sepolia
SVM_NETWORK: Network = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"  # Solana Devnet
TVM_NETWORK: Network = os.getenv("TVM_NETWORK", TVM_TESTNET)  # TON testnet by default
FACILITATOR_URL = os.getenv("FACILITATOR_URL", "https://x402.org/facilitator")


# Response schemas
class WeatherReport(BaseModel):
    weather: str
    temperature: int


class WeatherResponse(BaseModel):
    report: WeatherReport


# App
app = FastAPI(
    title="All Networks Server",
    description="x402 server supporting Canton, Cardano, EVM, SVM, and TVM networks",
    version="2.0.0",
)


# Build accepts array dynamically based on configured addresses
accepts: list[PaymentOption] = []
if CANTON_ADDRESS:
    # Canton Coin has no dollar peg, so its price is an amount in atomic units.
    accepts.append(
        PaymentOption(
            scheme="exact",
            pay_to=CANTON_ADDRESS,
            price=AssetAmount(
                amount="100000000",  # 0.01 CC
                asset="CC",
                extra={
                    "instrumentId": {
                        "admin": os.environ["CANTON_INSTRUMENT_ADMIN"],
                        "id": "Amulet",
                    }
                },
            ),
            network=CANTON_NETWORK,
        )
    )
if CARDANO_ADDRESS:
    accepts.append(
        PaymentOption(
            scheme="exact", pay_to=CARDANO_ADDRESS, price="$0.001", network=CARDANO_NETWORK
        )
    )
if EVM_ADDRESS:
    accepts.append(
        PaymentOption(
            scheme="exact",
            pay_to=EVM_ADDRESS,
            price="$0.001",
            network=EVM_NETWORK,
        )
    )
if SVM_ADDRESS:
    accepts.append(
        PaymentOption(
            scheme="exact",
            pay_to=SVM_ADDRESS,
            price="$0.001",
            network=SVM_NETWORK,
        )
    )
if TVM_ADDRESS:
    accepts.append(
        PaymentOption(
            scheme="exact",
            pay_to=TVM_ADDRESS,
            price="$0.001",
            network=TVM_NETWORK,
        )
    )

# x402 Middleware
facilitator = HTTPFacilitatorClient(FacilitatorConfig(url=FACILITATOR_URL))
server = x402ResourceServer(facilitator)

# Register schemes dynamically based on configured addresses
if CANTON_ADDRESS:
    server.register(CANTON_NETWORK, ExactCantonServerScheme())
if CARDANO_ADDRESS:
    server.register(CARDANO_NETWORK, ExactCardanoServerScheme())
if EVM_ADDRESS:
    server.register(EVM_NETWORK, ExactEvmServerScheme())
if SVM_ADDRESS:
    server.register(SVM_NETWORK, ExactSvmServerScheme())
if TVM_ADDRESS:
    server.register(TVM_NETWORK, ExactTvmServerScheme())

routes = {
    "GET /weather": RouteConfig(
        accepts=accepts,
        mime_type="application/json",
        description="Weather report",
    ),
}
app.add_middleware(PaymentMiddlewareASGI, routes=routes, server=server)


# Routes
@app.get("/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/weather")
async def get_weather() -> WeatherResponse:
    return WeatherResponse(report=WeatherReport(weather="sunny", temperature=70))


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("PORT", "4021"))
    print(f"🚀 All Networks Server listening on http://localhost:{port}")
    if CANTON_ADDRESS:
        print(f"   Canton: {CANTON_ADDRESS} on {CANTON_NETWORK}")
    if CARDANO_ADDRESS:
        print(f"   Cardano: {CARDANO_ADDRESS} on {CARDANO_NETWORK}")
    if EVM_ADDRESS:
        print(f"   EVM: {EVM_ADDRESS} on {EVM_NETWORK}")
    if SVM_ADDRESS:
        print(f"   SVM: {SVM_ADDRESS} on {SVM_NETWORK}")
    if TVM_ADDRESS:
        print(f"   TVM: {TVM_ADDRESS} on {TVM_NETWORK}")
    print(f"   Facilitator: {FACILITATOR_URL}")
    print()
    uvicorn.run(app, host="0.0.0.0", port=port)
