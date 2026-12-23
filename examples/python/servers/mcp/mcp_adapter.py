"""Adapt the synchronous x402 wrapper and SSE setup to either MCP Python SDK."""

from typing import Any

from mcp.types import CallToolResult

try:
    from mcp.server.mcpserver import Context, MCPServer
except ModuleNotFoundError:
    from mcp.server.fastmcp import Context
    from mcp.server.fastmcp import FastMCP as MCPServer

    # SDK 1.x configures SSE on the server, SDK 2.x configures it at startup.
    def create_server(name: str, port: int) -> MCPServer:
        return MCPServer(name, host="0.0.0.0", port=port)

    def run_sse(server: MCPServer, port: int) -> None:
        server.run(transport="sse")
else:

    def create_server(name: str, port: int) -> MCPServer:
        return MCPServer(name)

    def run_sse(server: MCPServer, port: int) -> None:
        server.run(transport="sse", host="0.0.0.0", port=port)


def call_paid_tool(
    paid_tool: Any,
    tool_name: str,
    arguments: dict[str, Any],
    ctx: Context,
) -> CallToolResult:
    """Call a sync payment wrapper from an MCP tool.

    ``extra["_meta"]`` carries the payment payload from the request metadata.
    """
    request_meta = ctx.request_context.meta
    meta = (
        request_meta
        if isinstance(request_meta, dict)
        else getattr(request_meta, "model_extra", None)
    )
    result = paid_tool(arguments, {"_meta": meta or {}, "toolName": tool_name})
    return CallToolResult(
        content=result.content,
        isError=result.is_error,
        structuredContent=result.structured_content,
        _meta=result.meta,
    )
