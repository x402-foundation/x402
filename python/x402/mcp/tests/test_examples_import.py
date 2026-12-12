"""The MCP examples import, and an unpaid tool call returns payment required."""

import importlib.util
import sys
import types
from pathlib import Path

import pytest

from x402.tests.mcp_session import connect_mcp_server

EXAMPLES_DIR = Path(__file__).resolve().parents[4] / "examples" / "python" / "servers" / "mcp"
CLIENT_EXAMPLES_DIR = EXAMPLES_DIR.parents[1] / "clients" / "mcp"

pytestmark = pytest.mark.skipif(
    not EXAMPLES_DIR.is_dir(),
    reason="examples are not shipped in the installed package",
)


def _load_example(
    monkeypatch: pytest.MonkeyPatch, name: str, directory: Path = EXAMPLES_DIR
) -> types.ModuleType:
    """Import one example module from the checkout without starting a server."""
    # The examples read .env through python-dotenv; loading a missing file is a no-op.
    monkeypatch.setenv("EVM_ADDRESS", "0x0000000000000000000000000000000000000001")
    monkeypatch.setenv("EVM_PRIVATE_KEY", "0x" + "11" * 32)

    monkeypatch.syspath_prepend(str(directory))
    path = directory / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"_example_{name}", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, module)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("name", "entrypoint"),
    [
        ("simple", "run_simple"),
        ("advanced", "run_advanced"),
        ("existing_server", "run_existing"),
    ],
)
def test_examples_import(monkeypatch: pytest.MonkeyPatch, name: str, entrypoint: str) -> None:
    """Each example imports and exposes its entry point."""
    module = _load_example(monkeypatch, name)
    assert callable(getattr(module, entrypoint))


@pytest.mark.parametrize(
    ("name", "entrypoint"),
    [
        ("simple", "run_simple"),
        ("advanced", "run_advanced"),
    ],
)
def test_client_examples_import(
    monkeypatch: pytest.MonkeyPatch, name: str, entrypoint: str
) -> None:
    """Each client example imports and exposes its entry point."""
    module = _load_example(monkeypatch, name, CLIENT_EXAMPLES_DIR)
    assert callable(getattr(module, entrypoint))


def test_examples_do_not_import_the_removed_sync_bridge() -> None:
    """``wrap_fastmcp_tool_sync`` is not an ``x402.mcp`` export."""
    import x402.mcp

    assert not hasattr(x402.mcp, "wrap_fastmcp_tool_sync")


def test_async_server_has_no_broken_fastmcp_bridge() -> None:
    """``server_async`` does not export ``wrap_fastmcp_tool``."""
    from x402.mcp import server_async

    assert not hasattr(server_async, "wrap_fastmcp_tool")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("name", "entrypoint"),
    [("simple", "run_simple"), ("advanced", "run_advanced"), ("existing_server", "run_existing")],
)
async def test_example_answers_unpaid_call_with_payment_required(
    monkeypatch: pytest.MonkeyPatch, name: str, entrypoint: str
) -> None:
    """Call a registered example tool through the SDK without contacting a facilitator."""
    from x402.schemas import SupportedKind, SupportedResponse

    module = _load_example(monkeypatch, name)
    supported = SupportedResponse(
        kinds=[SupportedKind(x402_version=2, scheme="exact", network="eip155:84532")],
        extensions=[],
        signers={},
    )
    monkeypatch.setattr(module.HTTPFacilitatorClientSync, "get_supported", lambda self: supported)
    built = []
    monkeypatch.setattr(module, "run_sse", lambda app, port: built.append(app))
    getattr(module, entrypoint)()
    async with connect_mcp_server(built[0]) as session:
        result = await session.call_tool("get_weather", {"city": "SF"})

    wire = result.model_dump(by_alias=True)
    assert wire["isError"] is True
    assert wire["structuredContent"]["error"] == "Payment required to access this tool"
    requirement = wire["structuredContent"]["accepts"][0]
    assert requirement["amount"] == "1000"
    assert requirement["network"] == "eip155:84532"


def test_readme_documented_utility_is_importable() -> None:
    """``is_payment_required_error`` is documented in the README utility section."""
    from x402.mcp import is_payment_required_error

    assert callable(is_payment_required_error)
