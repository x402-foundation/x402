"""Live Base Mainnet (eip155:8453) x402 v2 async client example using x402HttpxClient.

Calls live pay-per-call endpoints on https://x402apis.dev (USDC on Base Mainnet):
  - domain  : GET  /v1/domain-trust?domain=stripe.com  ($0.01)
  - sec     : GET  /v1/sec-snapshot?ticker=AAPL        ($0.02)
  - dossier : POST /v1/company-dossier                 ($0.025)

Also exposes remote Streamable HTTP MCP at https://x402apis.dev/mcp
(for agents with an x402-capable client or wallet) with tools:
verify_domain_trust, get_sec_filings, and get_company_dossier.

Usage (from examples/python/clients/httpx):
  # Zero-cost discovery + 402 preflight (no wallet required):
  uv run python x402apis_base_mainnet.py domain stripe.com

  # Live Base Mainnet USDC settlement ($0.01 - $0.025):
  EVM_PRIVATE_KEY=0x... uv run python x402apis_base_mainnet.py domain stripe.com
  EVM_PRIVATE_KEY=0x... uv run python x402apis_base_mainnet.py sec AAPL
  EVM_PRIVATE_KEY=0x... uv run python x402apis_base_mainnet.py dossier stripe.com
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
from typing import Any
from urllib.parse import urlencode

import httpx
from dotenv import load_dotenv
from eth_account import Account
from x402 import x402Client
from x402.http.clients import x402HttpxClient
from x402.mechanisms.evm import EthAccountSigner
from x402.mechanisms.evm.exact.register import register_exact_evm_client

BASE_URL = "https://x402apis.dev"


def build_request(
    mode: str,
    target: str,
    ticker: str | None = None,
) -> tuple[str, str, dict[str, Any] | None]:
    if mode == "domain":
        query = urlencode({"domain": target})
        return "GET", f"{BASE_URL}/v1/domain-trust?{query}", None
    if mode == "sec":
        query = urlencode({"ticker": target})
        return "GET", f"{BASE_URL}/v1/sec-snapshot?{query}", None
    if mode == "dossier":
        payload: dict[str, Any] = {"domain": target}
        if ticker:
            payload["ticker"] = ticker
        return "POST", f"{BASE_URL}/v1/company-dossier", payload
    raise ValueError(f"Unsupported mode '{mode}'. Choose: domain | sec | dossier")


async def run_preflight(method: str, url: str, payload: dict[str, Any] | None) -> None:
    print("EVM_PRIVATE_KEY not set — running zero-cost x402 discovery & 402 preflight.\n")
    async with httpx.AsyncClient(timeout=15.0) as client:
        discovery = await client.get(f"{BASE_URL}/.well-known/x402")
        print(f"Discovery ({BASE_URL}/.well-known/x402): HTTP {discovery.status_code}")

        probe = await client.request(method, url, json=payload)
        has_header = "payment-required" in probe.headers
        print(f"Probe ({method} {url}): HTTP {probe.status_code} | PAYMENT-REQUIRED: {has_header}")
        print(probe.text)


async def main() -> int:
    load_dotenv()

    mode = sys.argv[1] if len(sys.argv) > 1 else "domain"
    default_target = "AAPL" if mode == "sec" else "stripe.com"
    target = sys.argv[2] if len(sys.argv) > 2 else default_target
    optional_ticker = sys.argv[3] if len(sys.argv) > 3 else None

    try:
        method, url, payload = build_request(mode, target, optional_ticker)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    raw_key = os.getenv("EVM_PRIVATE_KEY", "").strip()
    if not raw_key:
        await run_preflight(method, url, payload)
        return 0

    private_key = raw_key if raw_key.startswith("0x") else f"0x{raw_key}"
    account = Account.from_key(private_key)

    client = x402Client()
    register_exact_evm_client(client, EthAccountSigner(account))

    async with x402HttpxClient(client) as http:
        response = await http.request(method, url, json=payload)
        await response.aread()

        print(f"Endpoint: {method} {url}")
        print(f"Status: {response.status_code}")
        print(
            "X-Delivery-Receipt-SHA256:",
            response.headers.get("x-delivery-receipt-sha256", "n/a"),
        )
        try:
            print(json.dumps(response.json(), indent=2))
        except ValueError:
            print(response.text)
        return 0 if response.is_success else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
