"""In-memory SDK session for MCP transport tests."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from mcp import ClientSession

try:
    from mcp.server.mcpserver import MCPServer
except ModuleNotFoundError:
    from mcp.server.fastmcp import FastMCP as MCPServer


@asynccontextmanager
async def connect_mcp_server(app: MCPServer) -> AsyncIterator[ClientSession]:
    """Open an initialized SDK session without using sockets."""
    try:
        from mcp import Client
    except ImportError:
        from mcp.shared.memory import create_connected_server_and_client_session

        async with create_connected_server_and_client_session(app) as session:
            yield session
    else:
        async with Client(app) as client:
            yield client.session
