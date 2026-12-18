"""Guard the session API used by x402 against MCP SDK version differences."""

from datetime import timedelta
from unittest.mock import AsyncMock, Mock

import pytest

from mcp import ClientSession
from mcp.types import CallToolResult
from x402.mcp.client import x402MCPSession


@pytest.mark.asyncio
async def test_sdk_session_timeout_units() -> None:
    """The client keeps a timedelta public API for both SDKs."""
    session = Mock(spec=ClientSession)
    session.call_tool = AsyncMock(return_value=CallToolResult(content=[]))
    timeout = timedelta(milliseconds=1500)
    await x402MCPSession(session, Mock()).call_tool("free", read_timeout_seconds=timeout)

    expected = 1.5 if "is_error" in CallToolResult.model_fields else timeout
    assert session.call_tool.await_args.kwargs["read_timeout_seconds"] == expected
