"""Unit tests for x402.http.middleware.fastapi - FastAPI/Starlette middleware."""

from __future__ import annotations

import asyncio
import logging
import threading
from unittest.mock import ANY, AsyncMock, MagicMock, patch

import pytest

# Skip all tests if fastapi not installed
pytest.importorskip("fastapi")
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.testclient import TestClient
from starlette.background import BackgroundTask
from starlette.datastructures import Headers, QueryParams

from x402 import x402Facilitator, x402ResourceServer
from x402.http.facilitator_client_base import FacilitatorResponseError
from x402.http.middleware.fastapi import (
    _APP_ERROR_SCOPE_KEY,
    FastAPIAdapter,
    PaymentMiddlewareASGI,
    _check_if_bazaar_needed,
    _record_app_error,
    payment_middleware,
    set_settlement_overrides,
)
from x402.http.types import (
    HTTPProcessResult,
    HTTPResponseInstructions,
    PaymentOption,
    ProcessSettleResult,
    RouteConfig,
)
from x402.schemas import PaymentPayload, PaymentRequirements
from x402.schemas.errors import FacilitatorCapabilityError
from x402.schemas.hooks import (
    CompletedSettlement,
    PaymentCancellationDispatcher,
    VerifiedPaymentCancelOptions,
)

from ....mocks import (
    CashFacilitatorClient,
    CashSchemeNetworkFacilitator,
    CashSchemeNetworkServer,
)

# =============================================================================
# Helpers
# =============================================================================


def make_payment_requirements() -> PaymentRequirements:
    """Helper to create valid PaymentRequirements."""
    return PaymentRequirements(
        scheme="exact",
        network="eip155:8453",
        asset="0x0000000000000000000000000000000000000000",
        amount="1000000",
        pay_to="0x1234567890123456789012345678901234567890",
        max_timeout_seconds=300,
    )


def make_v2_payload(signature: str = "0xmock") -> PaymentPayload:
    """Helper to create valid V2 PaymentPayload."""
    return PaymentPayload(
        x402_version=2,
        payload={"signature": signature},
        accepted=make_payment_requirements(),
    )


def make_mock_fastapi_request(
    method: str = "GET",
    path: str = "/api/test",
    headers: dict[str, str] | None = None,
    query_params: dict[str, str] | None = None,
) -> MagicMock:
    """Create a mock FastAPI Request object."""
    mock_request = MagicMock(spec=Request)
    mock_request.method = method
    mock_request.headers = Headers(headers or {})
    mock_request.query_params = QueryParams(query_params or {})
    mock_request.url = MagicMock()
    mock_request.url.path = path
    mock_request.url.__str__ = lambda self: f"https://example.com{path}"
    mock_request.state = MagicMock()
    mock_request.scope = {"raw_path": path.encode("ascii")}
    return mock_request


# =============================================================================
# Extension Check Tests
# =============================================================================


class TestCheckIfBazaarNeeded:
    """Tests for _check_if_bazaar_needed helper."""

    def test_returns_false_for_empty_extensions(self):
        """Test that routes without extensions return False."""
        route = RouteConfig(
            accepts=PaymentOption(
                scheme="exact",
                pay_to="0x1234567890123456789012345678901234567890",
                price="$0.01",
                network="eip155:8453",
            ),
        )
        assert _check_if_bazaar_needed(route) is False

    def test_returns_true_for_bazaar_extension(self):
        """Test that routes with bazaar extension return True."""
        route = RouteConfig(
            accepts=PaymentOption(
                scheme="exact",
                pay_to="0x1234567890123456789012345678901234567890",
                price="$0.01",
                network="eip155:8453",
            ),
            extensions={"bazaar": {"some": "config"}},
        )
        assert _check_if_bazaar_needed(route) is True

    def test_returns_false_for_other_extensions(self):
        """Test that routes with non-bazaar extensions return False."""
        route = RouteConfig(
            accepts=PaymentOption(
                scheme="exact",
                pay_to="0x1234567890123456789012345678901234567890",
                price="$0.01",
                network="eip155:8453",
            ),
            extensions={"other": {"some": "config"}},
        )
        assert _check_if_bazaar_needed(route) is False

    def test_dict_routes_with_bazaar(self):
        """Test dict routes configuration with bazaar extension."""
        routes = {
            "GET /api/test": {
                "accepts": {"scheme": "exact", "network": "eip155:8453"},
                "extensions": {"bazaar": {}},
            }
        }
        assert _check_if_bazaar_needed(routes) is True

    def test_dict_routes_without_bazaar(self):
        """Test dict routes configuration without bazaar extension."""
        routes = {
            "GET /api/test": {
                "accepts": {"scheme": "exact", "network": "eip155:8453"},
            }
        }
        assert _check_if_bazaar_needed(routes) is False

    def test_single_dict_route_with_accepts(self):
        """Test single dict route with accepts key."""
        route = {
            "accepts": {"scheme": "exact", "network": "eip155:8453"},
            "extensions": {"bazaar": {}},
        }
        assert _check_if_bazaar_needed(route) is True


# =============================================================================
# FastAPI Adapter Tests
# =============================================================================


class TestFastAPIAdapter:
    """Tests for FastAPIAdapter."""

    def test_get_header(self):
        """Test getting header value."""
        request = make_mock_fastapi_request(headers={"x-custom": "value"})
        adapter = FastAPIAdapter(request)

        assert adapter.get_header("x-custom") == "value"

    def test_get_header_missing(self):
        """Test getting missing header returns None."""
        request = make_mock_fastapi_request()
        adapter = FastAPIAdapter(request)

        assert adapter.get_header("x-missing") is None

    def test_get_method(self):
        """Test getting HTTP method."""
        request = make_mock_fastapi_request(method="POST")
        adapter = FastAPIAdapter(request)

        assert adapter.get_method() == "POST"

    def test_get_path(self):
        """Test getting request path."""
        request = make_mock_fastapi_request(path="/api/weather/london")
        adapter = FastAPIAdapter(request)

        assert adapter.get_path() == "/api/weather/london"

    def test_get_url(self):
        """Test getting full URL."""
        request = make_mock_fastapi_request(path="/api/test")
        # Override __str__ to return the full URL
        request.url.__str__ = MagicMock(return_value="https://example.com/api/test")
        adapter = FastAPIAdapter(request)

        assert adapter.get_url() == "https://example.com/api/test"

    def test_get_accept_header(self):
        """Test getting Accept header."""
        request = make_mock_fastapi_request(headers={"accept": "application/json"})
        adapter = FastAPIAdapter(request)

        assert adapter.get_accept_header() == "application/json"

    def test_get_accept_header_missing(self):
        """Test getting missing Accept header returns empty string."""
        request = make_mock_fastapi_request()
        adapter = FastAPIAdapter(request)

        assert adapter.get_accept_header() == ""

    def test_get_user_agent(self):
        """Test getting User-Agent header."""
        request = make_mock_fastapi_request(headers={"user-agent": "TestClient/1.0"})
        adapter = FastAPIAdapter(request)

        assert adapter.get_user_agent() == "TestClient/1.0"

    def test_get_user_agent_missing(self):
        """Test getting missing User-Agent returns empty string."""
        request = make_mock_fastapi_request()
        adapter = FastAPIAdapter(request)

        assert adapter.get_user_agent() == ""

    def test_get_query_params(self):
        """Test getting query parameters."""
        request = make_mock_fastapi_request(query_params={"city": "london", "units": "metric"})
        adapter = FastAPIAdapter(request)

        params = adapter.get_query_params()
        assert params["city"] == "london"
        assert params["units"] == "metric"

    def test_get_query_param(self):
        """Test getting single query parameter."""
        request = make_mock_fastapi_request(query_params={"city": "london"})
        adapter = FastAPIAdapter(request)

        assert adapter.get_query_param("city") == "london"

    def test_get_query_param_missing(self):
        """Test getting missing query parameter returns None."""
        request = make_mock_fastapi_request()
        adapter = FastAPIAdapter(request)

        assert adapter.get_query_param("missing") is None

    def test_get_body_returns_none(self):
        """Test that get_body returns None (requires async access in FastAPI)."""
        request = make_mock_fastapi_request()
        adapter = FastAPIAdapter(request)

        # Body requires async access in FastAPI
        assert adapter.get_body() is None


# =============================================================================
# Payment Middleware Tests
# =============================================================================


class TestPaymentMiddleware:
    """Tests for payment_middleware function."""

    def test_creates_middleware_function(self):
        """Test that payment_middleware returns a callable."""
        mock_server = MagicMock()
        routes = {
            "GET /api/test": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        middleware = payment_middleware(routes, mock_server)

        assert callable(middleware)

    @pytest.mark.asyncio
    async def test_non_protected_route_passes_through(self):
        """Test that non-protected routes pass through middleware."""
        mock_server = MagicMock()
        mock_http_server = MagicMock()
        mock_http_server.requires_payment.return_value = False

        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        middleware = payment_middleware(routes, mock_server, sync_facilitator_on_start=False)

        request = make_mock_fastapi_request(path="/api/public")
        expected_response = MagicMock()

        async def call_next(req):
            return expected_response

        # Mock the internal http_server to return no payment required
        with pytest.MonkeyPatch.context() as mp:
            from x402.http import middleware as middleware_module

            mock_http_server_class = MagicMock()
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = False
            mock_http_server_class.return_value = mock_http_server_instance
            mp.setattr(
                middleware_module.fastapi,
                "x402HTTPResourceServer",
                mock_http_server_class,
            )

            middleware = payment_middleware(routes, mock_server, sync_facilitator_on_start=False)
            response = await middleware(request, call_next)

        assert response == expected_response


# =============================================================================
# Integration-style Tests
# =============================================================================


class TestFastAPIMiddlewareIntegration:
    """Integration-style tests for FastAPI payment middleware."""

    def test_sends_declared_text_plain_payment_error_body_without_json_encoding(self):
        """A declared text/plain payment-error string is sent as raw text."""
        expected = "Payment required.\nPreview line 2."
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-error",
                    response=HTTPResponseInstructions(
                        status=402,
                        headers={"Content-Type": "text/plain; charset=utf-8"},
                        body=expected,
                        is_html=False,
                    ),
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.headers.get_list("content-type") == ["text/plain; charset=utf-8"]
                assert response.content == expected.encode("utf-8")

    def test_settlement_success_adds_headers(self):
        """Test that settlement success adds PAYMENT-RESPONSE header."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                return_value=ProcessSettleResult(
                    success=True,
                    headers={"PAYMENT-RESPONSE": "settlement_encoded"},
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert response.json() == {"data": "Protected content"}
                assert "PAYMENT-RESPONSE" in response.headers
                assert response.headers["Cache-Control"] == "private"

    def test_settlement_success_merges_private_into_existing_cache_control(self):
        """Successful settlement appends private without clobbering handler directives."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return JSONResponse(
                content={"data": "Protected content"},
                headers={"Cache-Control": "max-age=60"},
            )

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                return_value=ProcessSettleResult(
                    success=True,
                    headers={"PAYMENT-RESPONSE": "settlement_encoded"},
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert response.headers["Cache-Control"] == "max-age=60, private"
                assert "PAYMENT-RESPONSE" in response.headers

    def test_settlement_success_keeps_repeated_handler_headers(self):
        """Successful settlement keeps every Set-Cookie and one merged Cache-Control."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            response = JSONResponse(
                content={"data": "Protected content"},
                headers={"Cache-Control": "max-age=60"},
            )
            response.set_cookie("session", "abc")
            response.set_cookie("csrf", "xyz")
            return response

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                return_value=ProcessSettleResult(
                    success=True,
                    headers={"PAYMENT-RESPONSE": "settlement_encoded"},
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert response.json() == {"data": "Protected content"}
                assert response.headers.get_list("set-cookie") == [
                    "session=abc; Path=/; SameSite=lax",
                    "csrf=xyz; Path=/; SameSite=lax",
                ]
                assert response.headers.get_list("cache-control") == ["max-age=60, private"]
                assert response.headers["PAYMENT-RESPONSE"] == "settlement_encoded"

    def test_settlement_failure_returns_402(self):
        """Test that settlement failure returns 402 with empty body and PAYMENT-RESPONSE header."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                return_value=ProcessSettleResult(
                    success=False,
                    error_reason="Insufficient funds",
                    response=HTTPResponseInstructions(
                        status=402,
                        headers={
                            "Content-Type": "application/json",
                            "PAYMENT-RESPONSE": "base64encoded",
                        },
                        body={},
                    ),
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.json() == {}
                assert "PAYMENT-RESPONSE" in response.headers

    def test_sends_declared_text_plain_settlement_failure_body_without_json_encoding(self):
        """A declared text/plain settlement-failure string is sent as raw text."""
        expected = "Payment required.\nPreview line 2."
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                return_value=ProcessSettleResult(
                    success=False,
                    error_reason="Insufficient funds",
                    response=HTTPResponseInstructions(
                        status=402,
                        headers={
                            "Content-Type": "text/plain; charset=utf-8",
                            "PAYMENT-RESPONSE": "base64encoded",
                        },
                        body=expected,
                        is_html=False,
                    ),
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.headers.get_list("content-type") == ["text/plain; charset=utf-8"]
                assert response.content == expected.encode("utf-8")
                assert response.headers["PAYMENT-RESPONSE"] == "base64encoded"

    def test_cancels_on_handler_error_status(self):
        """Test that handler 4xx/5xx triggers cancellation without settlement."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return JSONResponse({"error": "failed"}, status_code=500)

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()
        dispatcher = MagicMock(spec=PaymentCancellationDispatcher)
        dispatcher.cancel = AsyncMock()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                    cancellation_dispatcher=dispatcher,
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            dispatcher.cancel.assert_awaited_once_with(
                VerifiedPaymentCancelOptions(reason="handler_failed", response_status=500)
            )
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_strips_settlement_overrides_on_handler_error_status(self):
        """Test that a failing handler's settlement overrides never reach the client."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            response = JSONResponse({"error": "failed"}, status_code=502)
            set_settlement_overrides(response, {"amount": "$0.004"})
            return response

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        dispatcher = MagicMock(spec=PaymentCancellationDispatcher)
        dispatcher.cancel = AsyncMock()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=make_v2_payload(),
                    payment_requirements=make_payment_requirements(),
                    cancellation_dispatcher=dispatcher,
                )
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = {}
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")

            assert response.status_code == 502
            assert "settlement-overrides" not in response.headers
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_cancels_when_handler_throws(self):
        """Test that handler exceptions trigger cancellation without settlement."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            raise RuntimeError("handler failed")

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()
        dispatcher = MagicMock(spec=PaymentCancellationDispatcher)
        dispatcher.cancel = AsyncMock()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                    cancellation_dispatcher=dispatcher,
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app, raise_server_exceptions=False) as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert dispatcher.cancel.await_count == 1
            cancel_options = dispatcher.cancel.await_args.args[0]
            assert cancel_options.reason == "handler_threw"
            assert isinstance(cancel_options.error, RuntimeError)
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_echoes_before_handler_receipt_when_handler_returns_error_status(self):
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return JSONResponse({"error": "failed"}, status_code=500)

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }
        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()
        before_handler_settlement = CompletedSettlement(
            phase="before-handler",
            flow="upfront",
            result=MagicMock(),
            requirements=payment_requirements,
        )

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                    before_handler_settlement=before_handler_settlement,
                )
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = {
                "PAYMENT-RESPONSE": "before-handler-receipt",
                "Cache-Control": "private",
            }
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert response.headers["PAYMENT-RESPONSE"] == "before-handler-receipt"
            assert response.headers["Cache-Control"] == "private"
            headers_fn = mock_http_server_instance.create_failure_path_settlement_headers
            headers_fn.assert_called_once_with(
                None, before_handler_settlement, payment_payload, ANY
            )
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_attaches_cancel_receipt_headers_when_handler_throws(self):
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            raise RuntimeError("handler failed")

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }
        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()
        before_handler_settlement = CompletedSettlement(
            phase="before-handler",
            flow="escrow",
            result=MagicMock(),
            requirements=payment_requirements,
        )
        dispatcher = MagicMock(spec=PaymentCancellationDispatcher)
        dispatcher.cancel = AsyncMock(
            return_value=MagicMock(success=True, amount="0", transaction="0xrefund")
        )

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                    cancellation_dispatcher=dispatcher,
                    before_handler_settlement=before_handler_settlement,
                )
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = {
                "PAYMENT-RESPONSE": "cancel-receipt",
                "Cache-Control": "private",
            }
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert response.json() == {"error": "Internal Server Error"}
            assert response.headers["PAYMENT-RESPONSE"] == "cancel-receipt"
            dispatcher.cancel.assert_awaited_once()
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_unexpected_process_http_request_error_returns_generic_500(self):
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                side_effect=RuntimeError("scheme exploded")
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert response.json() == {"error": "Internal Server Error"}
            assert "scheme exploded" not in response.text

    def test_invalid_facilitator_verify_response_returns_502(self):
        """Test that invalid facilitator data during verify returns 502 instead of 500."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                side_effect=FacilitatorResponseError(
                    "Facilitator verify returned invalid JSON: not-json"
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")
                assert response.status_code == 502
                assert response.json() == {
                    "error": "Facilitator verify returned invalid JSON: not-json"
                }

    def test_invalid_facilitator_settlement_response_returns_502(self):
        """Test that invalid facilitator data during settlement returns 502."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                side_effect=FacilitatorResponseError(
                    "Facilitator settle returned invalid data: {'success': true}"
                )
            )
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with TestClient(app) as client:
                response = client.get("/api/protected")
                assert response.status_code == 502
                assert response.json() == {
                    "error": "Facilitator settle returned invalid data: {'success': true}"
                }

    def test_unexpected_settlement_error_logs_and_returns_402_with_payment_response(self, caplog):
        """An unexpected error during settlement must be LOGGED and surfaced as a
        settle failure (402 + PAYMENT-RESPONSE, success=False) - not a silent
        empty-body 402 with no header and no log (see issue #2603)."""
        app = FastAPI()

        @app.get("/api/protected")
        def protected_route():
            return {"data": "Protected content"}

        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=payment_payload,
                    payment_requirements=payment_requirements,
                )
            )
            mock_http_server_instance.process_settlement = AsyncMock(
                side_effect=RuntimeError("boom: RPC node unreachable mid-settle")
            )
            mock_http_server_instance._create_settlement_headers.return_value = {
                "PAYMENT-RESPONSE": "encoded-settle-failure"
            }
            mock_http_server.return_value = mock_http_server_instance

            @app.middleware("http")
            async def x402_middleware(request: Request, call_next):
                return await payment_middleware(
                    routes, mock_server, sync_facilitator_on_start=False
                )(request, call_next)

            with caplog.at_level(logging.ERROR):
                with TestClient(app, raise_server_exceptions=False) as client:
                    response = client.get("/api/protected")

            assert response.status_code == 402
            assert response.json() == {"error": "settlement_failed"}
            assert "PAYMENT-RESPONSE" in response.headers  # distinguishable settle failure
            assert any("unexpected error while settling" in r.getMessage() for r in caplog.records)


# =============================================================================
# Concurrency Tests
# =============================================================================


class TestFastAPIMiddlewareConcurrency:
    """Tests for concurrency-safe lazy facilitator initialization."""

    @pytest.fixture()
    def lazy_init(self, monkeypatch):
        http_server = MagicMock()
        http_server.initialize.side_effect = FacilitatorResponseError("Startup unavailable")
        http_server.requires_payment.side_effect = lambda ctx: ctx.path == "/paid"
        http_server.process_http_request = AsyncMock(
            return_value=HTTPProcessResult(
                type="payment-error",
                response=HTTPResponseInstructions(status=402, headers={}, body={}),
            )
        )
        monkeypatch.setattr(
            "x402.http.middleware.fastapi.x402HTTPResourceServer",
            lambda *args: http_server,
        )
        middleware = payment_middleware({}, MagicMock())
        http_server.initialize.reset_mock()
        return middleware, http_server

    @pytest.mark.asyncio
    @pytest.mark.parametrize("cancel_waiter", [False, True])
    @pytest.mark.parametrize("fail_init", [False, True])
    async def test_lazy_init_keeps_public_routes_responsive(
        self, lazy_init, cancel_waiter, fail_init
    ):
        middleware, http_server = lazy_init
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def initialize():
            loop.call_soon_threadsafe(started.set)
            assert release.wait(3), "initialization was not released"
            if fail_init:
                raise FacilitatorResponseError("Still unavailable")

        http_server.initialize.side_effect = initialize
        call_next = AsyncMock(return_value=JSONResponse({"healthy": True}))
        first = asyncio.create_task(middleware(make_mock_fastapi_request(path="/paid"), call_next))
        second = None
        try:
            await asyncio.wait_for(started.wait(), 1)
            assert not first.done()
            health = await middleware(make_mock_fastapi_request(path="/health"), call_next)
            assert health.status_code == 200
            assert not release.is_set()
            http_server.process_http_request.assert_not_called()

            if cancel_waiter:
                first.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await first

            entered = asyncio.Event()

            async def another_request():
                entered.set()
                return await middleware(make_mock_fastapi_request(path="/paid"), call_next)

            second = asyncio.create_task(another_request())
            await entered.wait()
            assert not second.done()
            assert http_server.initialize.call_count == 1
            release.set()
            expected_status = 502 if fail_init else 402
            assert (await asyncio.wait_for(second, 1)).status_code == expected_status
            if not cancel_waiter:
                assert (await first).status_code == expected_status
            assert http_server.initialize.call_count == 1
            expected_processed = 0 if fail_init else (1 if cancel_waiter else 2)
            assert http_server.process_http_request.await_count == expected_processed
        finally:
            release.set()
            await asyncio.gather(first, *([second] if second else []), return_exceptions=True)

    @pytest.mark.asyncio
    async def test_failed_lazy_init_can_retry(self, lazy_init):
        middleware, http_server = lazy_init
        http_server.initialize.side_effect = [FacilitatorResponseError("Still unavailable"), None]
        call_next = AsyncMock(return_value=JSONResponse({"healthy": True}))
        request = make_mock_fastapi_request(path="/paid")

        assert (await middleware(request, call_next)).status_code == 502
        http_server.process_http_request.assert_not_called()
        assert (
            await middleware(make_mock_fastapi_request(path="/health"), call_next)
        ).status_code == 200
        assert (await middleware(request, call_next)).status_code == 402
        assert (await middleware(request, call_next)).status_code == 402
        assert http_server.initialize.call_count == 2

    @pytest.mark.asyncio
    async def test_init_error_does_not_block_subsequent_requests(self):
        """Test that a failed init allows subsequent requests to retry."""
        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }

        call_count = 0

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True

            def failing_initialize():
                nonlocal call_count
                call_count += 1
                raise FacilitatorResponseError("Connection refused")

            mock_http_server_instance.initialize.side_effect = failing_initialize
            mock_http_server.return_value = mock_http_server_instance

            mw = payment_middleware(routes, mock_server, sync_facilitator_on_start=True)
            assert call_count == 1

            request = make_mock_fastapi_request(path="/api/protected")

            async def call_next(req):
                return MagicMock()

            # First request retries after the eager attempt failed
            response1 = await mw(request, call_next)
            assert response1.status_code == 502

            # Second request should also attempt init since first failed
            response2 = await mw(request, call_next)
            assert response2.status_code == 502
            assert call_count == 3


# =============================================================================
# Eager background init
# =============================================================================


class TestFastAPIBackgroundInit:
    """Fatal capability errors at eager initialize must exit the process."""

    def test_eager_init_exits_on_capability_mismatch(self):
        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }
        exit_codes: list[int] = []
        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            instance = MagicMock()
            instance.initialize.side_effect = FacilitatorCapabilityError(
                ["upto on solana:devnet: missing"]
            )
            mock_http_server.return_value = instance
            with patch(
                "x402.http.background_init._process_exit",
                lambda code: exit_codes.append(code),
            ):
                payment_middleware(routes, mock_server, sync_facilitator_on_start=True)
        assert exit_codes == [1]

    def test_eager_init_does_not_exit_on_retryable_timeout(self):
        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }
        exit_codes: list[int] = []
        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            instance = MagicMock()
            instance.initialize.side_effect = Exception("facilitator request timed out")
            mock_http_server.return_value = instance
            with patch(
                "x402.http.background_init._process_exit",
                lambda code: exit_codes.append(code),
            ):
                payment_middleware(routes, mock_server, sync_facilitator_on_start=True)
        assert exit_codes == []

    def test_eager_init_does_not_exit_on_empty_supported(self):
        mock_server = MagicMock()
        routes = {
            "GET /api/protected": RouteConfig(
                accepts=PaymentOption(
                    scheme="exact",
                    pay_to="0x1234567890123456789012345678901234567890",
                    price="$0.01",
                    network="eip155:8453",
                ),
            )
        }
        exit_codes: list[int] = []
        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            instance = MagicMock()
            instance.initialize.side_effect = RuntimeError(
                "Failed to initialize: no supported payment kinds loaded from any facilitator."
            )
            mock_http_server.return_value = instance
            with patch(
                "x402.http.background_init._process_exit",
                lambda code: exit_codes.append(code),
            ):
                payment_middleware(routes, mock_server, sync_facilitator_on_start=True)
        assert exit_codes == []


# =============================================================================
# ASGI Middleware Class Tests
# =============================================================================


class TestPaymentMiddlewareASGI:
    """Tests for PaymentMiddlewareASGI class."""

    def test_inherits_from_base_http_middleware(self):
        """Test that PaymentMiddlewareASGI inherits from BaseHTTPMiddleware."""
        from starlette.middleware.base import BaseHTTPMiddleware

        mock_app = MagicMock()
        mock_server = MagicMock()
        routes = {}

        middleware = PaymentMiddlewareASGI(mock_app, routes, mock_server)

        assert isinstance(middleware, BaseHTTPMiddleware)

    def test_stores_middleware_function(self):
        """Test that ASGI middleware stores internal middleware function."""
        mock_app = MagicMock()
        mock_server = MagicMock()
        routes = {}

        middleware = PaymentMiddlewareASGI(mock_app, routes, mock_server)

        assert hasattr(middleware, "_middleware")
        assert callable(middleware._middleware)


class TestPaymentMiddlewareASGIStreaming:
    """A handler that raises while streaming is a handler that threw."""

    RECEIPT = {"PAYMENT-RESPONSE": "receipt"}

    def _get(self, handler, failure_headers=None, outer=None):
        app = FastAPI()
        app.get("/api/protected")(handler)
        dispatcher = MagicMock(spec=PaymentCancellationDispatcher)
        dispatcher.cancel = AsyncMock()

        with patch("x402.http.middleware.fastapi.x402HTTPResourceServer") as mock_http_server:
            http_server = mock_http_server.return_value
            http_server.process_http_request = AsyncMock(
                return_value=HTTPProcessResult(
                    type="payment-verified",
                    payment_payload=make_v2_payload(),
                    payment_requirements=make_payment_requirements(),
                    cancellation_dispatcher=dispatcher,
                )
            )
            http_server.create_failure_path_settlement_headers.return_value = failure_headers or {}
            http_server._extract_settlement_overrides.return_value = None
            http_server.process_settlement = AsyncMock(
                return_value=ProcessSettleResult(success=True, headers=self.RECEIPT)
            )
            app.add_middleware(PaymentMiddlewareASGI, routes={}, server=MagicMock())
            if outer is not None:
                app.add_middleware(outer)
            with TestClient(app, raise_server_exceptions=False) as client:
                response = client.get("/api/protected")
        return response, dispatcher, http_server

    @staticmethod
    def _stream(error: Exception | None):
        async def body():
            yield b"part one, "
            if error is not None:
                raise error
            yield b"part two"

        return lambda: StreamingResponse(body(), media_type="text/plain")

    def test_settles_a_complete_stream(self):
        response, dispatcher, http_server = self._get(self._stream(None))

        assert response.status_code == 200
        assert response.text == "part one, part two"
        assert response.headers["PAYMENT-RESPONSE"] == "receipt"
        http_server.process_settlement.assert_awaited_once()
        dispatcher.cancel.assert_not_awaited()

    def test_cancels_when_the_handler_throws_while_streaming(self):
        error = RuntimeError("upstream died")
        response, dispatcher, http_server = self._get(self._stream(error))

        assert response.status_code == 500
        assert "part one" not in response.text
        http_server.process_settlement.assert_not_called()
        dispatcher.cancel.assert_awaited_once()
        options = dispatcher.cancel.await_args.args[0]
        assert options.reason == "handler_threw"
        assert options.error is error

    def test_echoes_the_receipt_of_a_payment_settled_before_the_handler(self):
        response, _, http_server = self._get(
            self._stream(RuntimeError("upstream died")), failure_headers=self.RECEIPT
        )

        assert response.status_code == 500
        assert response.json() == {"error": "Internal Server Error"}
        assert response.headers["PAYMENT-RESPONSE"] == "receipt"
        http_server.process_settlement.assert_not_called()

    def test_cancels_when_the_stream_throws_before_its_first_chunk(self):
        async def body():
            raise RuntimeError("upstream died")
            yield b""

        response, dispatcher, http_server = self._get(lambda: StreamingResponse(body()))

        assert response.status_code == 500
        http_server.process_settlement.assert_not_called()
        dispatcher.cancel.assert_awaited_once()

    # Starlette handles a cancelled stream differently from ASGI spec version 2.4 on.
    @pytest.mark.parametrize("spec_version", ["2.3", "2.4"])
    def test_cancels_when_the_stream_is_cancelled_from_inside(self, spec_version):
        async def body():
            yield b"part one, "
            raise asyncio.CancelledError

        def with_spec_version(app):
            async def wrapped(scope, receive, send):
                scope["asgi"] = {"version": "3.0", "spec_version": spec_version}
                await app(scope, receive, send)

            return wrapped

        response, dispatcher, http_server = self._get(
            lambda: StreamingResponse(body()), outer=with_spec_version
        )

        assert response.status_code == 500
        http_server.process_settlement.assert_not_called()
        dispatcher.cancel.assert_awaited_once()

    def test_settles_when_the_client_disconnects_while_streaming(self):
        cancelled = []

        async def body():
            yield b"part one, "
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                cancelled.append(True)
                raise

        def disconnects(app):
            async def wrapped(scope, receive, send):
                async def receive_disconnect():
                    await asyncio.sleep(0.05)
                    return {"type": "http.disconnect"}

                scope["asgi"] = {"version": "3.0", "spec_version": "2.3"}
                is_http = scope["type"] == "http"
                await app(scope, receive_disconnect if is_http else receive, send)

            return wrapped

        _, dispatcher, http_server = self._get(lambda: StreamingResponse(body()), outer=disconnects)

        assert cancelled == [True]
        http_server.process_settlement.assert_awaited_once()
        dispatcher.cancel.assert_not_awaited()

    def test_settles_a_retry_after_a_failed_attempt(self):
        class RetryOnce:
            def __init__(self, app):
                self.app = app

            async def __call__(self, scope, receive, send):
                try:
                    await self.app(scope, receive, send)
                except RuntimeError:
                    await self.app(scope, receive, send)

        attempts = []

        def handler():
            attempts.append(1)
            if len(attempts) == 1:
                raise RuntimeError("first attempt failed")
            return StreamingResponse(iter([b"part one, ", b"part two"]))

        response, _, http_server = self._get(handler, outer=RetryOnce)

        assert response.status_code == 200
        assert response.text == "part one, part two"
        http_server.process_settlement.assert_awaited_once()

    def test_settles_when_a_background_task_fails_after_the_response(self):
        def fail():
            raise RuntimeError("background task failed")

        response, dispatcher, http_server = self._get(
            lambda: JSONResponse({"ok": True}, background=BackgroundTask(fail))
        )

        assert response.status_code == 200
        assert response.json() == {"ok": True}
        http_server.process_settlement.assert_awaited_once()
        dispatcher.cancel.assert_not_awaited()

    @pytest.mark.parametrize("more_body", [True, False], ids=["cut_off", "complete"])
    @pytest.mark.asyncio
    async def test_records_an_error_only_when_the_body_is_incomplete(self, more_body):
        async def app(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"page", "more_body": more_body})
            raise RuntimeError("failed")

        scope = {"type": "http"}
        with pytest.raises(RuntimeError):
            await _record_app_error(app)(scope, AsyncMock(), AsyncMock())

        assert (_APP_ERROR_SCOPE_KEY in scope) is more_body


class TestEncodedPathBypass:
    @staticmethod
    def _bypass_routes() -> dict[str, RouteConfig]:
        option = PaymentOption(
            scheme="cash",
            pay_to="Alice",
            price="$0.01",
            network="x402:cash",
        )
        return {
            "GET /api/report/:id": RouteConfig(accepts=option),
            "GET /api/premium/*": RouteConfig(accepts=option),
        }

    @staticmethod
    def _cash_server() -> x402ResourceServer:
        facilitator = x402Facilitator().register(
            ["x402:cash"],
            CashSchemeNetworkFacilitator(),
        )
        server = x402ResourceServer(CashFacilitatorClient(facilitator))
        server.register("x402:cash", CashSchemeNetworkServer())
        server.initialize()
        return server

    @pytest.fixture()
    def client(self):
        app = FastAPI()

        @app.middleware("http")
        async def x402_middleware(request: Request, call_next):
            return await payment_middleware(
                self._bypass_routes(),
                self._cash_server(),
                sync_facilitator_on_start=False,
            )(request, call_next)

        @app.api_route("/{path:path}", methods=["GET"])
        async def catch_all(path: str) -> dict[str, str]:
            return {"status": "ok"}

        return TestClient(app)

    @pytest.mark.parametrize(
        "path",
        [
            "/api/report/baseline",
            "/api/report/a%2Fb",
            "/api/report/a%252Fb",
            "/api/report/a%5Cb",
            "/api/premium/",
            "/api/premium",
        ],
    )
    def test_protected_paths_return_402(self, client, path: str) -> None:
        assert client.get(path).status_code == 402

    def test_unrelated_path_is_not_gated(self, client) -> None:
        assert client.get("/health").status_code == 200


class TestLiteralRoutePercentEncodedSeparatorBypass:
    """A literal route must stay gated when a request encodes its path
    separator, even though Starlette dispatches on the decoded path.
    """

    @staticmethod
    def _routes() -> dict[str, RouteConfig]:
        option = PaymentOption(
            scheme="cash",
            pay_to="Alice",
            price="$0.01",
            network="x402:cash",
        )
        return {"GET /api/premium": RouteConfig(accepts=option)}

    @staticmethod
    def _cash_server() -> x402ResourceServer:
        facilitator = x402Facilitator().register(
            ["x402:cash"],
            CashSchemeNetworkFacilitator(),
        )
        server = x402ResourceServer(CashFacilitatorClient(facilitator))
        server.register("x402:cash", CashSchemeNetworkServer())
        server.initialize()
        return server

    @pytest.fixture()
    def client(self):
        app = FastAPI()

        @app.middleware("http")
        async def x402_middleware(request: Request, call_next):
            return await payment_middleware(
                self._routes(),
                self._cash_server(),
                sync_facilitator_on_start=False,
            )(request, call_next)

        @app.get("/api/premium")
        async def premium() -> dict[str, str]:
            return {"secret": "paid content"}

        return TestClient(app)

    def test_baseline_literal_route_returns_402(self, client) -> None:
        assert client.get("/api/premium").status_code == 402

    @pytest.mark.parametrize(
        "path",
        [
            "/api%2Fpremium",
            "/api%2fpremium",
            "/%61pi%2Fpremium",
        ],
        ids=["encoded-slash", "lowercase-encoded-slash", "encoded-slash-and-letter"],
    )
    def test_percent_encoded_separator_still_returns_402(self, client, path: str) -> None:
        assert client.get(path).status_code == 402

    def test_unrelated_path_is_not_gated(self, client) -> None:
        assert client.get("/health").status_code == 404


class TestLiteralRouteRootPathBypass:
    """A literal route must stay gated when the ASGI server sets root_path
    (e.g. uvicorn --root-path), which Starlette strips before matching.
    """

    @staticmethod
    def _routes() -> dict[str, RouteConfig]:
        option = PaymentOption(
            scheme="cash",
            pay_to="Alice",
            price="$0.01",
            network="x402:cash",
        )
        return {"GET /api/premium": RouteConfig(accepts=option)}

    @staticmethod
    def _cash_server() -> x402ResourceServer:
        facilitator = x402Facilitator().register(
            ["x402:cash"],
            CashSchemeNetworkFacilitator(),
        )
        server = x402ResourceServer(CashFacilitatorClient(facilitator))
        server.register("x402:cash", CashSchemeNetworkServer())
        server.initialize()
        return server

    @pytest.fixture()
    def client(self):
        app = FastAPI()

        @app.middleware("http")
        async def x402_middleware(request: Request, call_next):
            return await payment_middleware(
                self._routes(),
                self._cash_server(),
                sync_facilitator_on_start=False,
            )(request, call_next)

        @app.get("/api/premium")
        async def premium() -> dict[str, str]:
            return {"secret": "paid content"}

        return TestClient(app, root_path="/svc")

    def test_mounted_literal_route_returns_402(self, client) -> None:
        assert client.get("/svc/api/premium").status_code == 402

    @pytest.mark.parametrize(
        "path",
        ["/svc/api%2Fpremium", "/svc/api%2fpremium"],
        ids=["encoded-slash", "lowercase-encoded-slash"],
    )
    def test_mounted_percent_encoded_separator_still_returns_402(self, client, path: str) -> None:
        assert client.get(path).status_code == 402
