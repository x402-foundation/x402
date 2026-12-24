"""PAYMENT-REQUIRED header size warnings for async and sync HTTP servers."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from urllib.parse import urlparse

import pytest

from x402 import x402ResourceServer, x402ResourceServerSync
from x402.http.types import HTTPRequestContext, PaymentOption, RouteConfig
from x402.http.utils import decode_payment_required_header
from x402.http.x402_http_server import x402HTTPResourceServer, x402HTTPResourceServerSync
from x402.schemas import AssetAmount, SupportedKind, SupportedResponse

NETWORK = "eip155:8453"
LONG_QUERY = f"?q={'y' * 7000}"


class _ExactScheme:
    scheme = "exact"
    default_asset_transfer_method = "default"
    payment_flows = {
        "default": {"supported": ("authorization",), "default": "authorization"},
    }

    def parse_price(self, price, network):
        return AssetAmount(
            amount="1000000",
            asset="0x0000000000000000000000000000000000000000",
        )

    def enhance_payment_requirements(self, requirements, supported_kind, extensions):
        return requirements


class _FacilitatorClient:
    def get_supported(self) -> SupportedResponse:
        return SupportedResponse(
            kinds=[SupportedKind(x402_version=2, scheme="exact", network=NETWORK)],
            extensions=[],
            signers={},
        )

    async def verify(self, payload, requirements):
        raise AssertionError("verify should not run for an unpaid 402")

    async def settle(self, payload, requirements):
        raise AssertionError("settle should not run for an unpaid 402")


class _FacilitatorClientSync:
    def get_supported(self) -> SupportedResponse:
        return SupportedResponse(
            kinds=[SupportedKind(x402_version=2, scheme="exact", network=NETWORK)],
            extensions=[],
            signers={},
        )

    def verify(self, payload, requirements):
        raise AssertionError("verify should not run for an unpaid 402")

    def settle(self, payload, requirements):
        raise AssertionError("settle should not run for an unpaid 402")


class _Adapter:
    def __init__(self, url: str) -> None:
        self._url = url

    def get_header(self, name: str) -> str | None:
        return None

    def get_method(self) -> str:
        return "GET"

    def get_path(self) -> str:
        return urlparse(self._url).path

    def get_url(self) -> str:
        return self._url

    def get_accept_header(self) -> str:
        return "application/json"

    def get_user_agent(self) -> str:
        return "pytest"

    def get_query_params(self) -> dict[str, str]:
        return {}

    def get_query_param(self, name: str) -> str | None:
        return None

    def get_body(self):
        return None


def _route(example_length: int) -> RouteConfig:
    return RouteConfig(
        accepts=PaymentOption(scheme="exact", pay_to="0xabc", price="$1.00", network=NETWORK),
        extensions={"bazaar": {"info": {"output": {"example": "x" * example_length}}}},
    )


def _route_with_datetime(example_length: int) -> RouteConfig:
    return RouteConfig(
        accepts=PaymentOption(scheme="exact", pay_to="0xabc", price="$1.00", network=NETWORK),
        extensions={
            "bazaar": {
                "info": {
                    "output": {
                        "example": {
                            "created_at": datetime(2026, 12, 24, tzinfo=timezone.utc),
                            "pad": "x" * example_length,
                        }
                    }
                }
            }
        },
    )


def _http_server(mode: str, routes: dict[str, RouteConfig]):
    if mode == "async":
        server = x402ResourceServer(_FacilitatorClient())
        http_cls = x402HTTPResourceServer
    else:
        server = x402ResourceServerSync(_FacilitatorClientSync())
        http_cls = x402HTTPResourceServerSync
    server.register(NETWORK, _ExactScheme())
    server.initialize()
    return http_cls(server, routes)


def _request(http_server, path: str, query: str = "") -> str:
    context = HTTPRequestContext(
        adapter=_Adapter(f"https://example.com{path}{query}"),
        path=path,
        method="GET",
    )
    result = http_server.process_http_request(context)
    if asyncio.iscoroutine(result):
        result = asyncio.run(result)
    if result.type != "payment-error" or result.response is None:
        raise AssertionError(f"expected a 402, got {result.type}")
    return result.response.headers["PAYMENT-REQUIRED"]


def _warnings(caplog: pytest.LogCaptureFixture) -> list[str]:
    return [record.getMessage() for record in caplog.records if record.name == "x402"]


@pytest.fixture(autouse=True)
def _capture_warnings(caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.WARNING, logger="x402")


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_does_not_warn_when_header_is_within_8190_bytes(
    mode: str, caplog: pytest.LogCaptureFixture
):
    http_server = _http_server(mode, {"GET /api/data": _route(5500)})

    header = _request(http_server, "/api/data")

    assert len(header) <= 8190
    assert _warnings(caplog) == []


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_warns_at_8192_bytes_which_aiohttp_already_rejects(
    mode: str, caplog: pytest.LogCaptureFixture
):
    header = ""
    for n in range(5000, 7000):
        caplog.clear()
        http_server = _http_server(mode, {"GET /api/data": _route(n)})
        header = _request(http_server, "/api/data")
        if len(header) == 8192:
            break

    assert len(header) == 8192
    messages = _warnings(caplog)
    assert len(messages) == 1
    assert "bytes encoded, over 8190" in messages[0]


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_warns_once_over_8190_bytes_with_route_size_and_largest_fields(
    mode: str, caplog: pytest.LogCaptureFixture
):
    config = _route(7000)
    http_server = _http_server(mode, {"GET /api/data": config})

    header = _request(http_server, "/api/data")
    _request(http_server, "/api/data")

    assert len(header) > 8190
    assert len(header) <= 16384
    decoded = decode_payment_required_header(header)
    assert decoded.extensions == config.extensions
    messages = _warnings(caplog)
    assert len(messages) == 1
    assert 'Route "GET /api/data"' in messages[0]
    assert f"PAYMENT-REQUIRED header is {len(header)} bytes encoded, over 8190" in messages[0]
    assert "Largest fields: extensions.bazaar (" in messages[0]
    assert " bytes), accepts (" in messages[0]


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_warns_when_oversized_header_has_datetime_in_extensions(
    mode: str, caplog: pytest.LogCaptureFixture
):
    http_server = _http_server(mode, {"GET /api/data": _route_with_datetime(7000)})

    header = _request(http_server, "/api/data")
    _request(http_server, "/api/data")

    assert len(header) > 8190
    messages = _warnings(caplog)
    assert len(messages) == 1
    assert 'Route "GET /api/data"' in messages[0]
    assert f"PAYMENT-REQUIRED header is {len(header)} bytes encoded" in messages[0]
    assert "Largest fields:" in messages[0]


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_warns_a_second_time_differently_over_16_kb(mode: str, caplog: pytest.LogCaptureFixture):
    http_server = _http_server(mode, {"GET /api/data": _route(7000)})

    _request(http_server, "/api/data")
    header = _request(http_server, "/api/data", LONG_QUERY)

    assert len(header) > 16384
    messages = _warnings(caplog)
    assert len(messages) == 2
    first, second = messages
    assert "UND_ERR_HEADERS_OVERFLOW" not in first
    assert "reject a header value over 8190 bytes" in first
    assert "once all response headers together reach 16384 bytes" in first
    assert f"PAYMENT-REQUIRED header is {len(header)} bytes encoded, over 16384" in second
    assert "UND_ERR_HEADERS_OVERFLOW" in second
    assert "once all response headers together reach 16384 bytes" in second
    assert "Largest fields: resource (" in second
    assert " bytes), extensions.bazaar" in second


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_does_not_repeat_a_warning_for_the_same_route(mode: str, caplog: pytest.LogCaptureFixture):
    http_server = _http_server(mode, {"GET /api/data": _route(7000)})

    _request(http_server, "/api/data", LONG_QUERY)
    _request(http_server, "/api/data")
    _request(http_server, "/api/data", LONG_QUERY)

    messages = _warnings(caplog)
    assert len(messages) == 1
    assert "over 16384" in messages[0]


@pytest.mark.parametrize("mode", ["async", "sync"])
def test_warns_for_each_route_independently(mode: str, caplog: pytest.LogCaptureFixture):
    http_server = _http_server(
        mode,
        {
            "GET /api/a": _route(7000),
            "GET /api/b": _route(7000),
        },
    )

    _request(http_server, "/api/a")
    _request(http_server, "/api/b")
    _request(http_server, "/api/a")

    messages = _warnings(caplog)
    assert len(messages) == 2
    assert 'Route "GET /api/a"' in messages[0]
    assert 'Route "GET /api/b"' in messages[1]
