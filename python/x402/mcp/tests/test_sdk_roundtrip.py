"""Exercise payment negotiation over the installed MCP SDK's in-memory transport."""

from unittest.mock import AsyncMock, Mock

import pytest

from x402.mcp.client import x402MCPSession
from x402.mcp.server import create_payment_wrapper
from x402.schemas import PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse
from x402.tests.mcp_session import MCPServer, connect_mcp_server


@pytest.mark.asyncio
async def test_paid_call_round_trip() -> None:
    terms = PaymentRequirements(
        scheme="exact",
        network="eip155:84532",
        amount="1000",
        asset="USDC",
        pay_to="0xrecipient",
        max_timeout_seconds=30,
    )
    payload = PaymentPayload(x402_version=2, accepted=terms, payload={"signature": "test"})
    receipt = SettleResponse(success=True, transaction="confirmed", network=terms.network)
    server = Mock()
    server.verify_payment = AsyncMock(return_value=VerifyResponse(is_valid=True))
    server.settle_payment = AsyncMock(return_value=receipt)
    server.find_matching_requirements.return_value = terms
    client = AsyncMock()
    client.create_payment_payload.return_value = payload
    wrapper = create_payment_wrapper(server, accepts=[terms])
    app = MCPServer("payments")

    @app.tool()
    async def free() -> str:
        return "free"

    @app.tool()
    @wrapper
    async def paid(city: str) -> str:
        return f"Weather in {city}"

    async with connect_mcp_server(app) as session:
        payer = x402MCPSession(session, client)
        free = await payer.call_tool("free")
        assert not free.is_error and not free.payment_made
        probe = x402MCPSession(session, client, auto_payment=False)
        challenge = await probe.call_tool("paid", {"city": "Paris"})
        assert challenge.is_error and not challenge.payment_made
        assert challenge.structured_content["accepts"][0]["amount"] == terms.amount
        client.create_payment_payload.assert_not_awaited()
        result = await payer.call_tool("paid", {"city": "Paris"})

    assert not result.is_error
    assert result.content[0].text == "Weather in Paris"
    assert result.payment_made and result.payment_response == receipt
    client.create_payment_payload.assert_awaited_once()
    assert client.create_payment_payload.await_args.args[0].accepts == [terms]
    server.verify_payment.assert_awaited_once()
    assert server.verify_payment.await_args.args[0].payload == payload.payload
    server.settle_payment.assert_awaited_once()
