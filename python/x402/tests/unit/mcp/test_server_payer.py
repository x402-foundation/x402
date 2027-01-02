"""Unit tests for the payer that the MCP payment wrappers pass to hooks and tool handlers."""

from __future__ import annotations

from collections.abc import Callable
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest

from x402 import x402ResourceServer, x402ResourceServerSync
from x402.mcp.constants import MCP_PAYMENT_META_KEY
from x402.mcp.server import create_payment_wrapper as create_fastmcp_payment_wrapper
from x402.mcp.server_async import PaymentWrapperConfig, create_payment_wrapper
from x402.mcp.server_sync import create_payment_wrapper_sync
from x402.mcp.types import PaymentWrapperHooks, SyncPaymentWrapperConfig
from x402.schemas import (
    PaymentPayload,
    PaymentRequirements,
    SettleResponse,
    SupportedKind,
    SupportedResponse,
    VerifyResponse,
)
from x402.schemas.hooks import SkipHandlerDirective, SkipHandlerResult

NETWORK = "eip155:84532"

REQUIREMENTS = PaymentRequirements(
    scheme="exact",
    network=NETWORK,
    amount="1000",
    asset="0xtoken",
    pay_to="0xrecipient",
    max_timeout_seconds=60,
    extra={},
)

KINDS = ["async", "sync", "fastmcp"]


def _paid_by(address: str) -> PaymentPayload:
    return PaymentPayload(
        x402_version=2,
        accepted=REQUIREMENTS,
        payload={"authorization": {"from": address}},
    )


def _signer(payload: PaymentPayload) -> str:
    return payload.payload["authorization"]["from"]


class _Facilitator:
    def __init__(
        self,
        verify: Callable[[PaymentPayload], VerifyResponse],
        settle: Callable[[PaymentPayload], dict[str, Any]],
        *,
        is_async: bool,
    ) -> None:
        self._verify = verify
        self._settle = settle
        if is_async:
            self.verify = self._verify_async
            self.settle = self._settle_async
        else:
            self.verify = self._verify_sync
            self.settle = self._settle_sync

    def get_supported(self) -> SupportedResponse:
        return SupportedResponse(
            kinds=[SupportedKind(x402_version=2, scheme="exact", network=NETWORK)],
            extensions=[],
            signers={},
        )

    def _verify_sync(self, payload: PaymentPayload, _requirements: Any) -> VerifyResponse:
        return self._verify(payload)

    def _settle_sync(self, payload: PaymentPayload, _requirements: Any) -> SettleResponse:
        return SettleResponse(
            success=True,
            transaction="0xtx",
            network=NETWORK,
            **self._settle(payload),
        )

    async def _verify_async(self, payload: PaymentPayload, requirements: Any) -> VerifyResponse:
        return self._verify_sync(payload, requirements)

    async def _settle_async(self, payload: PaymentPayload, requirements: Any) -> SettleResponse:
        return self._settle_sync(payload, requirements)


def _create_server(
    kind: str,
    flow: str,
    verify: Callable[[PaymentPayload], VerifyResponse],
    settle: Callable[[PaymentPayload], dict[str, Any]] = lambda _payload: {},
) -> x402ResourceServer | x402ResourceServerSync:
    class Scheme:
        scheme = "exact"
        default_asset_transfer_method = "default"
        payment_flows = {"default": {"supported": (flow,), "default": flow}}

        def parse_price(self, _price: Any, _network: str) -> Mock:
            return Mock(asset="0xtoken", amount="1000", extra={})

        def enhance_payment_requirements(self, requirements: Any, _kind: Any, _extensions: Any):
            return requirements

    is_async = kind != "sync"
    server = (x402ResourceServer if is_async else x402ResourceServerSync)(
        _Facilitator(verify, settle, is_async=is_async)
    )
    server.register(NETWORK, Scheme())
    server.initialize()
    return server


async def _call_tool(
    kind: str,
    server: x402ResourceServer | x402ResourceServerSync,
    hooks: PaymentWrapperHooks,
    payload: PaymentPayload,
    handler: Callable[..., Any],
) -> Any:
    """Call a paid tool through the wrapper of the given kind. `handler` gets the tool context."""
    meta = {MCP_PAYMENT_META_KEY: payload.model_dump(by_alias=True)}
    if kind == "async":
        paid = create_payment_wrapper(
            server, PaymentWrapperConfig(accepts=[REQUIREMENTS], hooks=hooks)
        )
        return await paid(handler)({}, {"_meta": meta, "toolName": "paid_tool"})
    if kind == "sync":
        paid_sync = create_payment_wrapper_sync(
            server, SyncPaymentWrapperConfig(accepts=[REQUIREMENTS], hooks=hooks)
        )
        return paid_sync(handler)({}, {"_meta": meta, "toolName": "paid_tool"})
    # FastMCP handlers take no tool context.
    paid_fastmcp = create_fastmcp_payment_wrapper(server, accepts=[REQUIREMENTS], hooks=hooks)
    context = SimpleNamespace(
        request_context=SimpleNamespace(meta=SimpleNamespace(model_extra=meta))
    )
    return await paid_fastmcp(lambda: handler(None, None))(ctx=context)


def _is_error(result: Any) -> bool:
    return bool(getattr(result, "isError", getattr(result, "is_error", False)))


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize(
    ("flow", "verify", "settle", "expected"),
    [
        pytest.param(
            "authorization",
            lambda payload: VerifyResponse(is_valid=True, payer=_signer(payload)),
            None,
            "0xalice",
            id="verify-response",
        ),
        pytest.param(
            "upfront",
            lambda _payload: VerifyResponse(is_valid=True),
            lambda payload: {"payer": _signer(payload)},
            "0xalice",
            id="before-handler-settlement-of-a-flow-without-verify",
        ),
        pytest.param(
            "authorization",
            lambda _payload: VerifyResponse(is_valid=True),
            None,
            None,
            id="facilitator-that-reports-none",
        ),
    ],
)
async def test_payer_reaches_every_hook_and_the_handler(kind, flow, verify, settle, expected):
    if kind == "fastmcp" and flow == "upfront":
        pytest.skip("FastMCP never settles before the handler")

    seen: dict[str, str | None] = {}

    def on_before_execution(context: Any) -> bool:
        seen["before"] = context.payer
        return True

    def handler(_args: Any, context: Any) -> str:
        if context is not None:
            seen["handler"] = context.payer
        return "success"

    hooks = PaymentWrapperHooks(
        on_before_execution=on_before_execution,
        on_after_execution=lambda context: seen.__setitem__("after", context.payer),
        on_after_settlement=lambda context: seen.__setitem__("settlement", context.payer),
    )
    server = _create_server(kind, flow, verify, settle or (lambda _payload: {}))

    result = await _call_tool(kind, server, hooks, _paid_by("0xalice"), handler)

    assert not _is_error(result)
    expected_seen = {"before": expected, "after": expected, "settlement": expected}
    if kind != "fastmcp":
        expected_seen["handler"] = expected
    assert seen == expected_seen


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", KINDS)
async def test_payer_reaches_on_after_settlement_when_the_handler_is_skipped(kind):
    server = _create_server(
        kind,
        "authorization",
        lambda payload: VerifyResponse(is_valid=True, payer=_signer(payload)),
    )
    server.on_after_verify(
        lambda _context: SkipHandlerResult(response=SkipHandlerDirective(body={"body": "refunded"}))
    )
    on_after_settlement = Mock()
    handler = Mock()

    await _call_tool(
        kind,
        server,
        PaymentWrapperHooks(on_after_settlement=on_after_settlement),
        _paid_by("0xalice"),
        handler,
    )

    handler.assert_not_called()
    on_after_settlement.assert_called_once()
    assert on_after_settlement.call_args.args[0].payer == "0xalice"


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", KINDS)
async def test_a_hook_can_limit_calls_per_payer(kind):
    calls: dict[str | None, int] = {}

    def on_before_execution(context: Any) -> bool:
        calls[context.payer] = calls.get(context.payer, 0) + 1
        return calls[context.payer] <= 1

    hooks = PaymentWrapperHooks(on_before_execution=on_before_execution)
    server = _create_server(
        kind,
        "authorization",
        lambda payload: VerifyResponse(is_valid=True, payer=_signer(payload)),
    )

    def call(address: str):
        return _call_tool(kind, server, hooks, _paid_by(address), lambda *_: "success")

    assert not _is_error(await call("0xalice"))
    assert not _is_error(await call("0xbob"))
    assert _is_error(await call("0xalice"))
