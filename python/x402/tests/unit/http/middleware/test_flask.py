"""Unit tests for x402.http.middleware.flask - Flask WSGI middleware."""

from __future__ import annotations

import io
import json
import logging
import threading
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

# Skip all tests if flask not installed
pytest.importorskip("flask")
from flask import Flask, redirect, send_file
from werkzeug.datastructures import Headers, ImmutableMultiDict

from x402 import x402ClientSync, x402FacilitatorSync, x402ResourceServerSync
from x402.http import x402HTTPClientSync
from x402.http.facilitator_client_base import FacilitatorResponseError
from x402.http.middleware.flask import (
    FlaskAdapter,
    PaymentMiddleware,
    ResponseWrapper,
    _check_if_bazaar_needed,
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
    CashFacilitatorClientSync,
    CashSchemeNetworkClient,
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


def make_mock_flask_request(
    method: str = "GET",
    path: str = "/api/test",
    headers: dict[str, str] | None = None,
    query_params: dict[str, str] | None = None,
    json_body: Any = None,
) -> MagicMock:
    """Create a mock Flask Request object."""
    mock_request = MagicMock()
    mock_request.method = method
    mock_request.path = path
    mock_request.url = f"https://example.com{path}"
    mock_request.headers = Headers(headers or {})
    mock_request.args = ImmutableMultiDict(query_params or {})
    mock_request.get_json = MagicMock(return_value=json_body)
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


# =============================================================================
# Flask Adapter Tests
# =============================================================================


class TestFlaskAdapter:
    """Tests for FlaskAdapter."""

    def test_get_header(self):
        """Test getting header value."""
        request = make_mock_flask_request(headers={"x-custom": "value"})
        adapter = FlaskAdapter(request)

        assert adapter.get_header("x-custom") == "value"

    def test_get_header_missing(self):
        """Test getting missing header returns None."""
        request = make_mock_flask_request()
        adapter = FlaskAdapter(request)

        assert adapter.get_header("x-missing") is None

    def test_get_method(self):
        """Test getting HTTP method."""
        request = make_mock_flask_request(method="POST")
        adapter = FlaskAdapter(request)

        assert adapter.get_method() == "POST"

    def test_get_path(self):
        """Test getting request path."""
        request = make_mock_flask_request(path="/api/weather/london")
        adapter = FlaskAdapter(request)

        assert adapter.get_path() == "/api/weather/london"

    def test_get_url(self):
        """Test getting full URL."""
        request = make_mock_flask_request(path="/api/test")
        adapter = FlaskAdapter(request)

        assert adapter.get_url() == "https://example.com/api/test"

    def test_get_accept_header(self):
        """Test getting Accept header."""
        request = make_mock_flask_request(headers={"accept": "application/json"})
        adapter = FlaskAdapter(request)

        assert adapter.get_accept_header() == "application/json"

    def test_get_accept_header_missing(self):
        """Test getting missing Accept header returns empty string."""
        request = make_mock_flask_request()
        adapter = FlaskAdapter(request)

        assert adapter.get_accept_header() == ""

    def test_get_user_agent(self):
        """Test getting User-Agent header."""
        request = make_mock_flask_request(headers={"user-agent": "TestClient/1.0"})
        adapter = FlaskAdapter(request)

        assert adapter.get_user_agent() == "TestClient/1.0"

    def test_get_user_agent_missing(self):
        """Test getting missing User-Agent returns empty string."""
        request = make_mock_flask_request()
        adapter = FlaskAdapter(request)

        assert adapter.get_user_agent() == ""

    def test_get_query_params(self):
        """Test getting query parameters."""
        request = make_mock_flask_request(query_params={"city": "london", "units": "metric"})
        adapter = FlaskAdapter(request)

        params = adapter.get_query_params()
        assert params["city"] == "london"
        assert params["units"] == "metric"

    def test_get_query_param(self):
        """Test getting single query parameter."""
        request = make_mock_flask_request(query_params={"city": "london"})
        adapter = FlaskAdapter(request)

        assert adapter.get_query_param("city") == "london"

    def test_get_query_param_missing(self):
        """Test getting missing query parameter returns None."""
        request = make_mock_flask_request()
        adapter = FlaskAdapter(request)

        assert adapter.get_query_param("missing") is None

    def test_get_body(self):
        """Test getting JSON body."""
        request = make_mock_flask_request(json_body={"key": "value"})
        adapter = FlaskAdapter(request)

        assert adapter.get_body() == {"key": "value"}

    def test_get_body_returns_none_for_non_json(self):
        """Test that get_body returns None for non-JSON body."""
        request = make_mock_flask_request()
        request.get_json.return_value = None
        adapter = FlaskAdapter(request)

        assert adapter.get_body() is None


# =============================================================================
# Response Wrapper Tests
# =============================================================================


class TestResponseWrapper:
    """Tests for ResponseWrapper class."""

    def test_captures_status(self):
        """Test that status is captured."""
        original_start_response = MagicMock()
        wrapper = ResponseWrapper(original_start_response)

        wrapper("200 OK", [("Content-Type", "application/json")])

        assert wrapper.status == "200 OK"
        assert wrapper.status_code == 200

    def test_captures_headers(self):
        """Test that headers are captured."""
        original_start_response = MagicMock()
        wrapper = ResponseWrapper(original_start_response)

        wrapper("200 OK", [("Content-Type", "application/json"), ("X-Custom", "value")])

        assert ("Content-Type", "application/json") in wrapper.headers
        assert ("X-Custom", "value") in wrapper.headers

    def test_add_header(self):
        """Test adding headers."""
        original_start_response = MagicMock()
        wrapper = ResponseWrapper(original_start_response)
        wrapper("200 OK", [])

        wrapper.add_header("X-Payment-Response", "encoded_value")

        assert ("X-Payment-Response", "encoded_value") in wrapper.headers

    def test_buffered_write_function(self):
        """Test that buffered write function captures data."""
        original_start_response = MagicMock()
        wrapper = ResponseWrapper(original_start_response)

        write_func = wrapper("200 OK", [])
        write_func(b"chunk1")
        write_func(b"chunk2")

        assert b"chunk1" in wrapper._write_chunks
        assert b"chunk2" in wrapper._write_chunks

    def test_send_response(self):
        """Test sending buffered response."""
        write_mock = MagicMock()
        original_start_response = MagicMock(return_value=write_mock)
        wrapper = ResponseWrapper(original_start_response)
        wrapper("200 OK", [("Content-Type", "text/plain")])
        wrapper._write_chunks = [b"write_data"]

        wrapper.send_response([b"body_data"])

        original_start_response.assert_called_once_with("200 OK", [("Content-Type", "text/plain")])
        write_mock.assert_any_call(b"write_data")
        write_mock.assert_any_call(b"body_data")

    def test_parses_status_code_from_string(self):
        """Test parsing various status code formats."""
        original_start_response = MagicMock()
        wrapper = ResponseWrapper(original_start_response)

        wrapper("402 Payment Required", [])
        assert wrapper.status_code == 402

        wrapper2 = ResponseWrapper(original_start_response)
        wrapper2("500 Internal Server Error", [])
        assert wrapper2.status_code == 500


# =============================================================================
# Payment Middleware Tests
# =============================================================================


class TestPaymentMiddleware:
    """Tests for PaymentMiddleware class."""

    def test_wraps_flask_app(self):
        """Test that middleware wraps Flask app WSGI."""
        app = Flask(__name__)
        mock_server = MagicMock()
        routes = {}

        original_wsgi = app.wsgi_app
        PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

        # wsgi_app should be replaced
        assert app.wsgi_app != original_wsgi

    def test_stores_original_wsgi(self):
        """Test that original WSGI app is stored."""
        app = Flask(__name__)
        mock_server = MagicMock()
        routes = {}

        original_wsgi = app.wsgi_app
        middleware = PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

        assert middleware._original_wsgi == original_wsgi


class TestFlaskMiddlewareConcurrency:
    """Tests for concurrency-safe lazy facilitator initialization."""

    def test_concurrent_threads_initialize_only_once(self):
        """Test that concurrent threads only trigger one initialization call."""
        import concurrent.futures

        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        init_call_count = 0
        count_lock = threading.Lock()

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-error",
                response=HTTPResponseInstructions(
                    status=402,
                    headers={"PAYMENT-REQUIRED": "encoded"},
                    body={"error": "Payment required"},
                ),
            )

            def counting_initialize():
                nonlocal init_call_count
                with count_lock:
                    init_call_count += 1

            mock_http_server_instance.initialize.side_effect = counting_initialize
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=True)

            def make_request():
                with app.test_client() as client:
                    return client.get("/api/protected")

            with concurrent.futures.ThreadPoolExecutor(max_workers=5) as executor:
                futures = [executor.submit(make_request) for _ in range(5)]
                responses = [f.result() for f in futures]

            assert init_call_count == 1, (
                f"Expected initialize() to be called exactly once, got {init_call_count}"
            )
            for resp in responses:
                assert resp.status_code == 402

    def test_init_error_does_not_block_subsequent_requests(self):
        """Test that a failed init allows subsequent requests to retry."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True

            def failing_initialize():
                nonlocal call_count
                call_count += 1
                raise FacilitatorResponseError("Connection refused")

            mock_http_server_instance.initialize.side_effect = failing_initialize
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=True)
            assert call_count == 1

            with app.test_client() as client:
                # First request retries after the eager attempt failed
                response1 = client.get("/api/protected")
                assert response1.status_code == 502

                # Second request retries init since first failed
                response2 = client.get("/api/protected")
                assert response2.status_code == 502
                assert call_count == 3


class TestFlaskBackgroundInit:
    """Fatal capability errors at eager initialize must exit the process."""

    def test_eager_init_exits_on_capability_mismatch(self):
        app = Flask(__name__)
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
        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            instance = MagicMock()
            instance.initialize.side_effect = FacilitatorCapabilityError(
                ["upto on solana:devnet: missing"]
            )
            mock_http_server.return_value = instance
            with patch(
                "x402.http.background_init._process_exit",
                lambda code: exit_codes.append(code),
            ):
                PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=True)
        assert exit_codes == [1]

    def test_eager_init_does_not_exit_on_retryable_timeout(self):
        app = Flask(__name__)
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
        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            instance = MagicMock()
            instance.initialize.side_effect = Exception("facilitator request timed out")
            mock_http_server.return_value = instance
            with patch(
                "x402.http.background_init._process_exit",
                lambda code: exit_codes.append(code),
            ):
                PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=True)
        assert exit_codes == []

    def test_eager_init_does_not_exit_on_empty_supported(self):
        app = Flask(__name__)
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
        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            instance = MagicMock()
            instance.initialize.side_effect = RuntimeError(
                "Failed to initialize: no supported payment kinds loaded from any facilitator."
            )
            mock_http_server.return_value = instance
            with patch(
                "x402.http.background_init._process_exit",
                lambda code: exit_codes.append(code),
            ):
                PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=True)
        assert exit_codes == []


class TestPaymentMiddlewareFunction:
    """Tests for payment_middleware convenience function."""

    def test_returns_middleware_instance(self):
        """Test that payment_middleware returns PaymentMiddleware."""
        app = Flask(__name__)
        mock_server = MagicMock()
        routes = {}

        result = payment_middleware(app, routes, mock_server, sync_facilitator_on_start=False)

        assert isinstance(result, PaymentMiddleware)

    def test_passes_all_config_options(self):
        """Test that all config options are passed through."""
        app = Flask(__name__)
        mock_server = MagicMock()
        routes = {}
        paywall_config = MagicMock()
        paywall_provider = MagicMock()

        middleware = payment_middleware(
            app,
            routes,
            mock_server,
            paywall_config=paywall_config,
            paywall_provider=paywall_provider,
            sync_facilitator_on_start=False,
        )

        assert middleware._paywall_config == paywall_config


# =============================================================================
# Integration-style Tests
# =============================================================================


class TestFlaskMiddlewareIntegration:
    """Integration-style tests for Flask middleware."""

    def test_non_protected_route_passes_through(self):
        """Test that non-protected routes bypass payment check."""
        app = Flask(__name__)

        @app.route("/public")
        def public_route():
            return "Public content"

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

        # Create middleware with mocked http server
        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = False
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/public")
                assert response.status_code == 200
                assert response.data == b"Public content"

    def test_protected_route_returns_402_without_payment(self):
        """Test that protected routes return 402 without payment."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        # Create middleware with mocked http server
        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-error",
                response=HTTPResponseInstructions(
                    status=402,
                    headers={"PAYMENT-REQUIRED": "encoded_header"},
                    body={"error": "Payment required"},
                    is_html=False,
                ),
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 402

    def test_sends_declared_text_plain_payment_error_body_without_json_encoding(self):
        """A declared text/plain payment-error string is sent as raw text."""
        expected = "Payment required.\nPreview line 2."
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-error",
                response=HTTPResponseInstructions(
                    status=402,
                    headers={"Content-Type": "text/plain; charset=utf-8"},
                    body=expected,
                    is_html=False,
                ),
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.headers.getlist("Content-Type") == ["text/plain; charset=utf-8"]
                assert response.data == expected.encode("utf-8")

    def test_unpaid_json_402_sends_one_content_type_from_core_headers(self):
        """An unpaid JSON 402 keeps the Content-Type core already set."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-error",
                response=HTTPResponseInstructions(
                    status=402,
                    headers={
                        "Content-Type": "application/json",
                        "PAYMENT-REQUIRED": "encoded_header",
                    },
                    body={"error": "Payment required"},
                    is_html=False,
                ),
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.headers.getlist("Content-Type") == ["application/json"]
                assert response.headers["PAYMENT-REQUIRED"] == "encoded_header"
                assert response.get_json() == {"error": "Payment required"}

    def test_unpaid_paywall_402_replaces_content_type_with_one_html_value(self):
        """An unpaid paywall 402 replaces core text/html with one charset value."""
        html = "<!DOCTYPE html><html><body>pay</body></html>"
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-error",
                response=HTTPResponseInstructions(
                    status=402,
                    headers={
                        "Content-Type": "text/html",
                        "PAYMENT-REQUIRED": "encoded_header",
                    },
                    body=html,
                    is_html=True,
                ),
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.headers.getlist("Content-Type") == ["text/html; charset=utf-8"]
                assert response.headers["PAYMENT-REQUIRED"] == "encoded_header"
                assert response.data == html.encode("utf-8")

    def test_verified_payment_proceeds_to_route(self):
        """Test that verified payment allows route access."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
                success=True,
                headers={"PAYMENT-RESPONSE": "settlement_encoded"},
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert b"Protected content" in response.data
                assert "PAYMENT-RESPONSE" in response.headers
                assert response.headers["Cache-Control"] == "private"

    def test_verified_payment_merges_private_into_existing_cache_control(self):
        """Successful settlement appends private without clobbering handler directives."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            response = app.response_class("Protected content")
            response.headers["Cache-Control"] = "max-age=300"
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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
                success=True,
                headers={"PAYMENT-RESPONSE": "settlement_encoded"},
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert b"Protected content" in response.data
                assert response.headers["Cache-Control"] == "max-age=300, private"
                assert "PAYMENT-RESPONSE" in response.headers

    def test_verified_payment_settles_on_redirect(self):
        """Test that verified payment settles on 3xx redirect responses."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return redirect("https://cdn.example/signed", 302)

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
                success=True,
                headers={"PAYMENT-RESPONSE": "settlement_encoded"},
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 302
                assert response.headers["Location"] == "https://cdn.example/signed"
                assert "PAYMENT-RESPONSE" in response.headers
                mock_http_server_instance.process_settlement.assert_called_once()

    def test_settlement_failure_returns_402(self):
        """Test that settlement failure returns 402 with empty body and PAYMENT-RESPONSE header."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

        mock_server = MagicMock()
        routes = {}

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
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
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                data = json.loads(response.data)
                assert data == {}
                assert "PAYMENT-RESPONSE" in response.headers

    def test_closes_handler_response_after_settlement(self):
        """Test that the buffered handler response is closed so call_on_close callbacks run."""
        app = Flask(__name__)
        closed: list[str] = []

        @app.route("/api/protected")
        def protected_route():
            response = app.response_class("Protected content")
            response.call_on_close(lambda: closed.append("protected"))
            return response

        mock_server = MagicMock()
        routes = {}

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=make_v2_payload(),
                payment_requirements=make_payment_requirements(),
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
                success=True,
                headers={"PAYMENT-RESPONSE": "settlement_encoded"},
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert response.data == b"Protected content"
                assert "PAYMENT-RESPONSE" in response.headers

        assert closed == ["protected"]

    def test_closes_send_file_handle_after_settlement(self):
        """Test that a file served with send_file is closed on a paid route."""
        app = Flask(__name__)
        file_handle = io.BytesIO(b"%PDF paid content")

        @app.route("/api/protected")
        def protected_route():
            return send_file(file_handle, mimetype="application/pdf")

        mock_server = MagicMock()
        routes = {}

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=make_v2_payload(),
                payment_requirements=make_payment_requirements(),
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
                success=True,
                headers={"PAYMENT-RESPONSE": "settlement_encoded"},
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 200
                assert response.data == b"%PDF paid content"

        assert file_handle.closed

    def test_closes_handler_response_on_error_status(self):
        """Test that the handler response is closed when the payment is cancelled."""
        app = Flask(__name__)
        closed: list[str] = []

        @app.route("/api/protected")
        def protected_route():
            response = app.response_class("Upstream failed", status=500)
            response.call_on_close(lambda: closed.append("protected"))
            return response

        mock_server = MagicMock()
        routes = {}

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=make_v2_payload(),
                payment_requirements=make_payment_requirements(),
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = None
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get(
                    "/api/protected",
                    headers={"PAYMENT-SIGNATURE": "valid_payment"},
                )
                assert response.status_code == 500
                assert response.data == b"Upstream failed"
                mock_http_server_instance.process_settlement.assert_not_called()

        assert closed == ["protected"]

    def test_sends_declared_text_plain_settlement_failure_body_without_json_encoding(self):
        """A declared text/plain settlement-failure string is sent as raw text."""
        expected = "Payment required.\nPreview line 2."
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

        mock_server = MagicMock()
        routes = {}

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.return_value = ProcessSettleResult(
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
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 402
                assert response.headers.getlist("Content-Type") == ["text/plain; charset=utf-8"]
                assert response.data == expected.encode("utf-8")
                assert response.headers["PAYMENT-RESPONSE"] == "base64encoded"

    def test_settlement_unexpected_exception_returns_402_with_payment_response(self, caplog):
        """An unexpected settlement error must be LOGGED and surfaced as a settle
        failure (402 + PAYMENT-RESPONSE, success=False) - not a silent empty-body
        402 with no header and no log (see issue #2603). The raw exception detail
        is logged only, not leaked to the client."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

        mock_server = MagicMock()
        routes = {}

        payment_payload = make_v2_payload()
        payment_requirements = make_payment_requirements()

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.side_effect = RuntimeError(
                "boom: RPC node unreachable mid-settle"
            )
            mock_http_server_instance._create_settlement_headers.return_value = {
                "PAYMENT-RESPONSE": "base64encoded"
            }
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with caplog.at_level(logging.ERROR):
                with app.test_client() as client:
                    response = client.get("/api/protected")

            assert response.status_code == 402
            assert json.loads(response.data) == {"error": "settlement_failed"}
            assert "PAYMENT-RESPONSE" in response.headers
            # raw exception detail is logged for operators...
            assert "boom: RPC node unreachable mid-settle" in caplog.text
            # ...but not leaked to the client
            assert "boom" not in response.get_data(as_text=True)

    def test_cancels_on_handler_error_status(self):
        """Test that handler 4xx/5xx triggers cancellation without settlement."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "failed", 500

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
        dispatcher.cancel_sync = MagicMock()

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
                cancellation_dispatcher=dispatcher,
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            dispatcher.cancel_sync.assert_called_once_with(
                VerifiedPaymentCancelOptions(reason="handler_failed", response_status=500)
            )
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_strips_settlement_overrides_on_handler_error_status(self):
        """Test that a failing handler's settlement overrides never reach the client."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            response = app.make_response(("failed", 502))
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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=make_v2_payload(),
                payment_requirements=make_payment_requirements(),
                cancellation_dispatcher=MagicMock(spec=PaymentCancellationDispatcher),
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = {}
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")

            assert response.status_code == 502
            assert "Settlement-Overrides" not in response.headers
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_cancels_when_handler_throws(self):
        """Test that WSGI handler exceptions trigger cancellation without settlement."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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
        dispatcher.cancel_sync = MagicMock()

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
                cancellation_dispatcher=dispatcher,
            )
            mock_http_server.return_value = mock_http_server_instance

            middleware = PaymentMiddleware(
                app, routes, mock_server, sync_facilitator_on_start=False
            )

            def raising_wsgi(_environ, _start_response):
                raise RuntimeError("handler failed")

            middleware._original_wsgi = raising_wsgi

            with app.test_client() as client:
                with pytest.raises(RuntimeError, match="handler failed"):
                    client.get("/api/protected")

            dispatcher.cancel_sync.assert_called_once()
            cancel_options = dispatcher.cancel_sync.call_args.args[0]
            assert cancel_options.reason == "handler_threw"
            assert isinstance(cancel_options.error, RuntimeError)
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_echoes_before_handler_receipt_when_handler_returns_error_status(self):
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return {"error": "failed"}, 500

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
                before_handler_settlement=before_handler_settlement,
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = {
                "PAYMENT-RESPONSE": "before-handler-receipt",
                "Cache-Control": "private",
            }
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert response.headers["PAYMENT-RESPONSE"] == "before-handler-receipt"
            assert response.headers["Cache-Control"] == "private"
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_attaches_cancel_receipt_headers_when_handler_throws(self):
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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
        dispatcher.cancel_sync = MagicMock(
            return_value=MagicMock(success=True, amount="0", transaction="0xrefund")
        )

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
                cancellation_dispatcher=dispatcher,
                before_handler_settlement=before_handler_settlement,
            )
            mock_http_server_instance.create_failure_path_settlement_headers.return_value = {
                "PAYMENT-RESPONSE": "cancel-receipt",
                "Cache-Control": "private",
            }
            mock_http_server.return_value = mock_http_server_instance

            middleware = PaymentMiddleware(
                app, routes, mock_server, sync_facilitator_on_start=False
            )

            def raising_wsgi(_environ, _start_response):
                raise RuntimeError("handler failed")

            middleware._original_wsgi = raising_wsgi

            with app.test_client() as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert response.get_json() == {"error": "Internal Server Error"}
            assert response.headers["PAYMENT-RESPONSE"] == "cancel-receipt"
            dispatcher.cancel_sync.assert_called_once()
            mock_http_server_instance.process_settlement.assert_not_called()

    def test_unexpected_process_http_request_error_returns_generic_500(self):
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.side_effect = RuntimeError(
                "scheme exploded"
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")

            assert response.status_code == 500
            assert response.get_json() == {"error": "Internal Server Error"}
            assert b"scheme exploded" not in response.data

    def test_invalid_facilitator_verify_response_returns_502(self):
        """Test that invalid facilitator data during verify returns 502 instead of 500."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.side_effect = FacilitatorResponseError(
                "Facilitator verify returned invalid JSON: not-json"
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 502
                assert response.get_json() == {
                    "error": "Facilitator verify returned invalid JSON: not-json"
                }

    def test_invalid_facilitator_settlement_response_returns_502(self):
        """Test that invalid facilitator data during settlement returns 502."""
        app = Flask(__name__)

        @app.route("/api/protected")
        def protected_route():
            return "Protected content"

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

        with patch("x402.http.middleware.flask.x402HTTPResourceServerSync") as mock_http_server:
            mock_http_server_instance = MagicMock()
            mock_http_server_instance.requires_payment.return_value = True
            mock_http_server_instance.process_http_request.return_value = HTTPProcessResult(
                type="payment-verified",
                payment_payload=payment_payload,
                payment_requirements=payment_requirements,
            )
            mock_http_server_instance.process_settlement.side_effect = FacilitatorResponseError(
                "Facilitator settle returned invalid data: {'success': true}"
            )
            mock_http_server.return_value = mock_http_server_instance

            PaymentMiddleware(app, routes, mock_server, sync_facilitator_on_start=False)

            with app.test_client() as client:
                response = client.get("/api/protected")
                assert response.status_code == 502
                assert response.get_json() == {
                    "error": "Facilitator settle returned invalid data: {'success': true}"
                }


def test_payment_middleware_from_config_builds_with_sync_server():
    """flask_payment_middleware_from_config must construct without raising.

    Regression: the factory used to instantiate the async x402ResourceServer,
    which x402HTTPResourceServerSync rejects at construction with TypeError
    ("requires a sync server"). It must use x402ResourceServerSync instead,
    mirroring how the FastAPI factory uses the async server for its async path.
    """
    from x402.http.middleware.flask import payment_middleware_from_config

    app = Flask(__name__)
    facilitator = MagicMock()

    # Must not raise TypeError about async methods on a sync server.
    middleware = payment_middleware_from_config(
        app,
        {"/api/protected": {"price": "$0.01", "pay_to": "0x" + "1" * 40}},
        facilitator_client=facilitator,
        sync_facilitator_on_start=False,
    )

    assert middleware is not None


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
    def _cash_server() -> x402ResourceServerSync:
        facilitator = x402FacilitatorSync().register(
            ["x402:cash"],
            CashSchemeNetworkFacilitator(),
        )
        server = x402ResourceServerSync(CashFacilitatorClientSync(facilitator))
        server.register("x402:cash", CashSchemeNetworkServer())
        server.initialize()
        return server

    @pytest.fixture()
    def client(self):
        app = Flask(__name__)
        payment_middleware(
            app,
            self._bypass_routes(),
            self._cash_server(),
            sync_facilitator_on_start=False,
        )

        @app.route("/", defaults={"path": ""})
        @app.route("/<path:path>")
        def catch_all(path: str) -> tuple[str, int]:
            return "ok", 200

        return app.test_client()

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
    """A literal route must stay gated when a WSGI server reports an escaped
    ``RAW_URI`` that diverges from the decoded ``PATH_INFO`` Werkzeug dispatches on.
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
    def _cash_server() -> x402ResourceServerSync:
        facilitator = x402FacilitatorSync().register(
            ["x402:cash"],
            CashSchemeNetworkFacilitator(),
        )
        server = x402ResourceServerSync(CashFacilitatorClientSync(facilitator))
        server.register("x402:cash", CashSchemeNetworkServer())
        server.initialize()
        return server

    @pytest.fixture()
    def client(self):
        app = Flask(__name__)
        payment_middleware(
            app,
            self._routes(),
            self._cash_server(),
            sync_facilitator_on_start=False,
        )

        @app.route("/api/premium")
        def premium() -> tuple[str, int]:
            return "paid content", 200

        return app.test_client()

    def test_baseline_literal_route_returns_402(self, client) -> None:
        assert client.get("/api/premium").status_code == 402

    def test_head_uses_get_payment_rule(self, client) -> None:
        assert client.head("/api/premium").status_code == 402

    @pytest.mark.parametrize(
        "raw_uri",
        [
            "/api%2Fpremium",
            "/api%2fpremium",
            "/%61pi%2Fpremium",
        ],
        ids=["encoded-slash", "lowercase-encoded-slash", "encoded-slash-and-letter"],
    )
    def test_percent_encoded_raw_uri_still_returns_402(self, client, raw_uri: str) -> None:
        # PATH_INFO stays decoded; RAW_URI carries the escaped target.
        response = client.get("/api/premium", environ_overrides={"RAW_URI": raw_uri})
        assert response.status_code == 402

    def test_unrelated_path_is_not_gated(self, client) -> None:
        assert client.get("/health").status_code == 404


class TestPaymentCorsExposeHeaders:
    """Browsers can only read PAYMENT-REQUIRED / PAYMENT-RESPONSE cross-origin when
    the response names them on Access-Control-Expose-Headers.

    PaymentMiddleware replaces ``app.wsgi_app``, so the 402 it builds never reaches
    Flask's ``after_request`` hooks (which is where flask-cors writes its headers).
    The 402 must therefore carry the expose list itself, and on paid responses an
    expose list written by an ``after_request`` hook must be merged, not replaced.
    """

    ORIGIN = "https://app.example"

    @staticmethod
    def _routes() -> dict[str, RouteConfig]:
        option = PaymentOption(
            scheme="cash",
            pay_to="merchant@example.com",
            price="$0.10",
            network="x402:cash",
        )
        return {"GET /api/paid": RouteConfig(accepts=option)}

    @staticmethod
    def _cash_server() -> x402ResourceServerSync:
        facilitator = x402FacilitatorSync().register(
            ["x402:cash"],
            CashSchemeNetworkFacilitator(),
        )
        server = x402ResourceServerSync(CashFacilitatorClientSync(facilitator))
        server.register("x402:cash", CashSchemeNetworkServer())
        server.initialize()
        return server

    def _app(self, *, app_cors_hook: bool = False, outer_wsgi_cors: bool = False) -> Flask:
        app = Flask(__name__)

        @app.route("/api/paid")
        def paid() -> dict[str, str]:
            return {"ok": "paid"}

        if app_cors_hook:
            # What flask-cors does: write CORS headers from an after_request hook.
            @app.after_request
            def add_cors(response):
                response.headers["Access-Control-Allow-Origin"] = self.ORIGIN
                response.headers["Access-Control-Expose-Headers"] = "X-Request-Id, payment-required"
                response.headers.add("Access-Control-Expose-Headers", "X-Trace")
                return response

        PaymentMiddleware(app, self._routes(), self._cash_server())

        if outer_wsgi_cors:
            # WSGI-level CORS wrapped after PaymentMiddleware, so it also sees the 402.
            inner = app.wsgi_app
            origin = self.ORIGIN

            def cors_wsgi(environ, start_response):
                def start(status, headers, exc_info=None):
                    if not any(k.lower() == "access-control-allow-origin" for k, _ in headers):
                        headers = [*headers, ("Access-Control-Allow-Origin", origin)]
                    return start_response(status, headers, exc_info)

                return inner(environ, start)

            app.wsgi_app = cors_wsgi  # type: ignore[method-assign]
        return app

    @staticmethod
    def _payment_headers(response) -> dict[str, str]:
        payer = x402HTTPClientSync(
            x402ClientSync()
            .register("x402:cash", CashSchemeNetworkClient("John"))
            .set_spend_controls(False)
        )
        payment_required = payer.get_payment_required_response(
            lambda name: response.headers.get(name), response.get_json()
        )
        payload = payer.create_payment_payload(payment_required)
        return payer.encode_payment_signature_header(payload)

    def test_402_exposes_payment_headers_without_after_request_hooks(self) -> None:
        client = self._app(app_cors_hook=True).test_client()
        response = client.get("/api/paid", headers={"Origin": self.ORIGIN})

        assert response.status_code == 402
        assert response.headers.getlist("Access-Control-Expose-Headers") == [
            "PAYMENT-REQUIRED, PAYMENT-RESPONSE"
        ]
        # after_request hooks (flask-cors) never ran, and the SDK does not set it.
        assert "Access-Control-Allow-Origin" not in response.headers

    def test_402_behind_outer_wsgi_cors_is_readable(self) -> None:
        client = self._app(outer_wsgi_cors=True).test_client()
        response = client.get("/api/paid", headers={"Origin": self.ORIGIN})

        assert response.status_code == 402
        assert response.headers.getlist("Access-Control-Allow-Origin") == [self.ORIGIN]
        assert response.headers.getlist("Access-Control-Expose-Headers") == [
            "PAYMENT-REQUIRED, PAYMENT-RESPONSE"
        ]

    def test_settled_response_exposes_payment_headers(self) -> None:
        client = self._app().test_client()
        unpaid = client.get("/api/paid", headers={"Origin": self.ORIGIN})
        response = client.get(
            "/api/paid",
            headers={"Origin": self.ORIGIN, **self._payment_headers(unpaid)},
        )

        assert response.status_code == 200
        assert response.headers.get("PAYMENT-RESPONSE")
        assert response.headers.getlist("Access-Control-Expose-Headers") == [
            "PAYMENT-REQUIRED, PAYMENT-RESPONSE"
        ]
        assert "Access-Control-Allow-Origin" not in response.headers

    def test_settled_response_merges_after_request_expose_list(self) -> None:
        client = self._app(app_cors_hook=True).test_client()
        unpaid = client.get("/api/paid", headers={"Origin": self.ORIGIN})
        response = client.get(
            "/api/paid",
            headers={"Origin": self.ORIGIN, **self._payment_headers(unpaid)},
        )

        assert response.status_code == 200
        assert response.headers.get("PAYMENT-RESPONSE")
        assert response.headers.getlist("Access-Control-Expose-Headers") == [
            "X-Request-Id, payment-required, X-Trace, PAYMENT-RESPONSE"
        ]
        assert response.headers.getlist("Access-Control-Allow-Origin") == [self.ORIGIN]

    def test_flask_cors_hook_and_outer_wsgi_cors_send_one_allow_origin(self) -> None:
        client = self._app(app_cors_hook=True, outer_wsgi_cors=True).test_client()
        unpaid = client.get("/api/paid", headers={"Origin": self.ORIGIN})
        paid = client.get(
            "/api/paid",
            headers={"Origin": self.ORIGIN, **self._payment_headers(unpaid)},
        )

        for response in (unpaid, paid):
            assert response.headers.getlist("Access-Control-Allow-Origin") == [self.ORIGIN]
        assert unpaid.headers.getlist("Access-Control-Expose-Headers") == [
            "PAYMENT-REQUIRED, PAYMENT-RESPONSE"
        ]
        assert paid.headers.getlist("Access-Control-Expose-Headers") == [
            "X-Request-Id, payment-required, X-Trace, PAYMENT-RESPONSE"
        ]
