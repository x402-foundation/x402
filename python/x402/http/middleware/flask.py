"""Flask middleware for x402 payment handling.

Provides payment-gated route protection for Flask applications.
Uses x402HTTPResourceServerSync for synchronous request processing without asyncio overhead.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable, Iterator
from typing import TYPE_CHECKING, Any

try:
    from flask import Flask, Request, g, request
except ImportError as e:
    raise ImportError(
        "Flask middleware requires the flask package. Install with: uv add x402[flask]"
    ) from e

from ...schemas import SettleResponse, VerifiedPaymentCancelOptions
from ..background_init import handle_background_init_error
from ..constants import SETTLEMENT_OVERRIDES_HEADER
from ..facilitator_client_base import FacilitatorResponseError
from ..types import (
    HTTPAdapter,
    HTTPRequestContext,
    HTTPResponseInstructions,
    HTTPTransportContext,
    PaywallConfig,
    RoutesConfig,
)
from ..x402_http_server import PaywallProvider, x402HTTPResourceServerSync
from ..x402_http_server_base import (
    PAYMENT_REQUIRED_CACHE_CONTROL,
    apply_payment_response_headers,
    with_private_cache_control,
)

if TYPE_CHECKING:
    from ...server import x402ResourceServerSync


# ============================================================================
# Extension Auto-Registration
# ============================================================================

from ._bazaar_utils import (
    check_if_bazaar_needed as _check_if_bazaar_needed,
)
from ._bazaar_utils import (
    register_bazaar_extension as _register_bazaar_extension,
)
from ._bazaar_utils import (
    validate_bazaar_extensions as _validate_bazaar_extensions,
)

logger = logging.getLogger(__name__)


def _route_matching_path(environ: dict[str, Any]) -> str:
    """Return the escaped request path used for route matching."""
    raw = environ.get("RAW_URI") or environ.get("REQUEST_URI")
    if raw:
        return str(raw).split("?")[0]
    return str(environ.get("PATH_INFO", "/"))


# ============================================================================
# Flask Adapter
# ============================================================================


class FlaskAdapter(HTTPAdapter):
    """Adapter for Flask Request.

    Implements HTTPAdapter protocol for Flask framework.
    """

    def __init__(self, request: Request) -> None:
        """Create adapter from Flask request.

        Args:
            request: Flask request object.
        """
        self._request = request

    def get_header(self, name: str) -> str | None:
        """Get header value (case-insensitive).

        Args:
            name: Header name.

        Returns:
            Header value or None.
        """
        return self._request.headers.get(name)

    def get_method(self) -> str:
        """Get HTTP method.

        Returns:
            HTTP method (GET, POST, etc.).
        """
        return self._request.method

    def get_path(self) -> str:
        """Get request path.

        Returns:
            Request path.
        """
        return self._request.path

    def get_url(self) -> str:
        """Get full request URL.

        Returns:
            Full URL string.
        """
        return self._request.url

    def get_accept_header(self) -> str:
        """Get Accept header.

        Returns:
            Accept header value.
        """
        return self._request.headers.get("accept", "")

    def get_user_agent(self) -> str:
        """Get User-Agent header.

        Returns:
            User-Agent header value.
        """
        return self._request.headers.get("user-agent", "")

    def get_query_params(self) -> dict[str, str | list[str]]:
        """Get query parameters.

        Returns:
            Dict of query parameters.
        """
        return dict(self._request.args)

    def get_query_param(self, name: str) -> str | None:
        """Get single query parameter.

        Args:
            name: Parameter name.

        Returns:
            Parameter value or None.
        """
        return self._request.args.get(name)

    def get_body(self) -> Any:
        """Get request body.

        Returns:
            Parsed JSON body or None.
        """
        return self._request.get_json(silent=True)


# ============================================================================
# Response Wrapper for Settlement
# ============================================================================


def _facilitator_error_wsgi_response(
    start_response: Callable[..., Any],
    error: FacilitatorResponseError,
) -> list[bytes]:
    """Map invalid facilitator responses to a stable HTTP error."""
    body = json.dumps({"error": str(error)}).encode("utf-8")
    start_response(
        "502 Bad Gateway",
        [("Content-Type", "application/json")],
    )
    return [body]


def _internal_error_wsgi_response(
    start_response: Callable[..., Any],
    extra_headers: dict[str, str] | None = None,
) -> list[bytes]:
    """Return a generic 500 without leaking unexpected exception details."""
    body = json.dumps({"error": "Internal Server Error"}).encode("utf-8")
    headers = [("Content-Type", "application/json")]
    if extra_headers:
        headers.extend(extra_headers.items())
    start_response("500 Internal Server Error", headers)
    return [body]


def _declared_plain_text_body(response: HTTPResponseInstructions) -> str | None:
    content_type = (
        response.headers.get("Content-Type") or response.headers.get("content-type") or ""
    )
    media_type = content_type.split(";", 1)[0].strip().lower()
    if media_type == "text/plain" and isinstance(response.body, str):
        return response.body
    return None


class ResponseWrapper:
    """Wrapper to capture and buffer WSGI response for settlement.

    Captures status, headers, and body from the WSGI response so we can
    process settlement before releasing to the client.
    """

    def __init__(self, start_response: Callable[..., Any]) -> None:
        """Create response wrapper.

        Args:
            start_response: Original WSGI start_response callable.
        """
        self._original_start_response = start_response
        self.status: str | None = None
        self.status_code: int | None = None
        self.headers: list[tuple[str, str]] = []
        self._write_chunks: list[bytes] = []

    def __call__(
        self,
        status: str,
        headers: list[tuple[str, str]],
        exc_info: Any = None,
    ) -> Callable[[bytes], None]:
        """Capture status and headers, return buffered write function.

        Args:
            status: HTTP status string.
            headers: Response headers.
            exc_info: Exception info (if any).

        Returns:
            Buffered write function.
        """
        self.status = status
        self.status_code = int(status.split()[0])
        self.headers = list(headers)

        def buffered_write(data: bytes) -> None:
            if data:
                self._write_chunks.append(data)

        return buffered_write

    def add_header(self, name: str, value: str) -> None:
        """Add header to response.

        Args:
            name: Header name.
            value: Header value.
        """
        self.headers.append((name, value))

    def get_header_values(self, name: str) -> list[str]:
        """Return every value captured for a header (case-insensitive).

        Args:
            name: Header name.

        Returns:
            Header values in order.
        """
        return [v for k, v in self.headers if k.lower() == name.lower()]

    def set_header(self, name: str, value: str) -> None:
        """Replace every captured value for a header (case-insensitive).

        Args:
            name: Header name.
            value: Header value.
        """
        self.headers = [(k, v) for k, v in self.headers if k.lower() != name.lower()]
        self.headers.append((name, value))

    def send_response(self, body_chunks: list[bytes]) -> None:
        """Send buffered response to client.

        Args:
            body_chunks: Response body chunks.
        """
        write = self._original_start_response(self.status, self.headers)

        # Send write() chunks first
        for chunk in self._write_chunks:
            if chunk:
                write(chunk)

        # Then body iterator chunks
        for chunk in body_chunks:
            if chunk:
                write(chunk)


# ============================================================================
# Flask Middleware Class
# ============================================================================


class PaymentMiddleware:
    """Flask WSGI middleware for x402 payment handling.

    Example:
        ```python
        from flask import Flask
        from x402 import x402ResourceServer
        from x402.http import HTTPFacilitatorClient
        from x402.http.middleware import FlaskPaymentMiddleware

        app = Flask(__name__)

        # Configure server
        facilitator = HTTPFacilitatorClient()
        server = x402ResourceServer(facilitator)

        # Define routes
        routes = {
            "GET /api/weather/*": {
                "accepts": {...}
            }
        }

        # Add middleware
        middleware = FlaskPaymentMiddleware(app, routes, server)
        ```
    """

    def __init__(
        self,
        app: Flask,
        routes: RoutesConfig,
        server: x402ResourceServerSync,
        paywall_config: PaywallConfig | None = None,
        paywall_provider: PaywallProvider | None = None,
        sync_facilitator_on_start: bool = True,
    ) -> None:
        """Initialize Flask payment middleware.

        Args:
            app: Flask application.
            routes: Route configuration.
            server: x402ResourceServerSync instance (must be sync variant).
            paywall_config: Optional paywall configuration.
            paywall_provider: Optional custom paywall provider.
            sync_facilitator_on_start: Initialize when the middleware is created.
        """
        # Auto-register bazaar extension if routes declare it
        if _check_if_bazaar_needed(routes):
            _register_bazaar_extension(server)
            _validate_bazaar_extensions(routes)

        self._app = app
        self._http_server = x402HTTPResourceServerSync(server, routes)
        self._paywall_config = paywall_config
        self._sync_on_start = sync_facilitator_on_start
        self._init_done = False
        self._init_lock = threading.Lock()
        self._original_wsgi = app.wsgi_app

        if paywall_provider:
            self._http_server.register_paywall_provider(paywall_provider)

        # Initialize if requested - queries facilitator /supported to populate
        # facilitator clients. Fatal capability / route mismatches exit the process
        # so a misconfigured server does not stay up until the first paid request.
        if self._sync_on_start:
            try:
                self._http_server.initialize()
                self._init_done = True
            except Exception as error:
                handle_background_init_error(error)

        # Replace WSGI app
        app.wsgi_app = self._wsgi_middleware  # type: ignore

    def _wsgi_middleware(
        self,
        environ: dict[str, Any],
        start_response: Callable[..., Any],
    ) -> Iterator[bytes]:
        """WSGI middleware entry point.

        Args:
            environ: WSGI environment.
            start_response: WSGI start_response callable.

        Returns:
            Response body iterator.
        """
        with self._app.request_context(environ):
            # Create adapter and context
            adapter = FlaskAdapter(request)
            # Werkzeug dispatches literal routes on decoded PATH_INFO but
            # wildcard/param routes on the escaped path, so match both.
            context = HTTPRequestContext(
                adapter=adapter,
                path=_route_matching_path(environ),
                decoded_path=str(environ.get("PATH_INFO", "/")),
                method=request.method,
                payment_header=(
                    adapter.get_header("payment-signature") or adapter.get_header("x-payment")
                ),
            )

            # Check if route requires payment
            if not self._http_server.requires_payment(context):
                return self._original_wsgi(environ, start_response)

            # Initialize on first protected request (double-checked locking)
            if self._sync_on_start and not self._init_done:
                with self._init_lock:
                    if not self._init_done:
                        try:
                            self._http_server.initialize()
                        except FacilitatorResponseError as error:
                            return _facilitator_error_wsgi_response(start_response, error)
                        self._init_done = True

            # Process payment request synchronously (no asyncio overhead)
            try:
                result = self._http_server.process_http_request(context, self._paywall_config)
            except FacilitatorResponseError as error:
                return _facilitator_error_wsgi_response(start_response, error)
            except Exception:
                logger.exception("x402: unexpected error while processing an HTTP payment request")
                return _internal_error_wsgi_response(start_response)

            if result.type == "no-payment-required":
                return self._original_wsgi(environ, start_response)

            if result.type == "payment-error":
                # Return 402 response
                response = result.response
                if response is None:
                    status = "402 Payment Required"
                    headers = [("Content-Type", "application/json")]
                    body = json.dumps({"error": "Payment required"}).encode("utf-8")
                    start_response(status, headers)
                    return [body]

                status = f"{response.status} Payment Required"
                headers = list(response.headers.items())
                plain_text = _declared_plain_text_body(response)

                if response.is_html:
                    content_type = "text/html; charset=utf-8"
                    for index, (key, _value) in enumerate(headers):
                        if key.lower() == "content-type":
                            headers[index] = (key, content_type)
                            break
                    else:
                        headers.append(("Content-Type", content_type))
                    body = (
                        response.body.encode("utf-8")
                        if isinstance(response.body, str)
                        else response.body
                    )
                elif plain_text is not None:
                    body = plain_text.encode("utf-8")
                else:
                    if not any(key.lower() == "content-type" for key, _value in headers):
                        headers.append(("Content-Type", "application/json"))
                    body = json.dumps(response.body or {}).encode("utf-8")

                start_response(status, headers)
                return [body]

            if result.type == "payment-verified":
                # Store in Flask g object
                g.payment_payload = result.payment_payload
                g.payment_requirements = result.payment_requirements
                dispatcher = result.cancellation_dispatcher
                transport_context = HTTPTransportContext(request=context)

                # Capture response
                response_wrapper = ResponseWrapper(start_response)
                body_chunks: list[bytes] = []

                try:
                    app_iter = self._original_wsgi(environ, response_wrapper)
                    try:
                        for chunk in app_iter:
                            body_chunks.append(chunk)
                    finally:
                        # The server iterates a new body, never this one, so it never calls close().
                        # close() runs call_on_close callbacks and closes send_file.
                        close = getattr(app_iter, "close", None)
                        if callable(close):
                            close()
                except BaseException as error:
                    cancel_settlement = None
                    if dispatcher is not None:
                        cancel_settlement = dispatcher.cancel_sync(
                            VerifiedPaymentCancelOptions(reason="handler_threw", error=error)
                        )
                    failure_headers = self._http_server.create_failure_path_settlement_headers(
                        cancel_settlement,
                        result.before_handler_settlement,
                        result.payment_payload,
                    )
                    if not isinstance(failure_headers, dict) or not failure_headers:
                        raise
                    return _internal_error_wsgi_response(start_response, failure_headers)

                if response_wrapper.status_code is not None and response_wrapper.status_code >= 400:
                    # Overrides only apply when a settlement runs; never send the
                    # internal header to the client.
                    response_wrapper.headers = [
                        (k, v)
                        for k, v in response_wrapper.headers
                        if k.lower() != SETTLEMENT_OVERRIDES_HEADER.lower()
                    ]
                    cancel_settlement = None
                    if dispatcher is not None:
                        cancel_settlement = dispatcher.cancel_sync(
                            VerifiedPaymentCancelOptions(
                                reason="handler_failed",
                                response_status=response_wrapper.status_code,
                            )
                        )
                    existing_cache_control = next(
                        (
                            value
                            for key, value in response_wrapper.headers
                            if key.lower() == "cache-control"
                        ),
                        None,
                    )
                    failure_headers = self._http_server.create_failure_path_settlement_headers(
                        cancel_settlement,
                        result.before_handler_settlement,
                        result.payment_payload,
                        existing_cache_control,
                    )
                    if isinstance(failure_headers, dict):
                        apply_payment_response_headers(
                            failure_headers,
                            response_wrapper.get_header_values,
                            response_wrapper.set_header,
                        )
                    response_wrapper.send_response(body_chunks)
                    return []

                # Check if successful response
                if response_wrapper.status_code is not None and response_wrapper.status_code < 400:
                    # Extract settlement overrides from response headers and strip them
                    overrides = self._http_server._extract_settlement_overrides(
                        response_wrapper.headers,
                    )
                    response_wrapper.headers = [
                        (k, v)
                        for k, v in response_wrapper.headers
                        if k.lower() != SETTLEMENT_OVERRIDES_HEADER.lower()
                    ]
                    transport_context.response_headers = dict(response_wrapper.headers)

                    # Settle payment
                    try:
                        settle_result = self._http_server.process_settlement(
                            result.payment_payload,
                            result.payment_requirements,
                            context=context,
                            settlement_overrides=overrides,
                            declared_extensions=result.declared_extensions,
                            transport_context=transport_context,
                            before_handler_settlement=result.before_handler_settlement,
                        )

                        if settle_result.success:
                            # Add settlement headers, merging any expose list the
                            # app (e.g. flask-cors in after_request) already set
                            apply_payment_response_headers(
                                settle_result.headers,
                                response_wrapper.get_header_values,
                                response_wrapper.set_header,
                            )
                            existing_cache_control = next(
                                (
                                    value
                                    for key, value in response_wrapper.headers
                                    if key.lower() == "cache-control"
                                ),
                                None,
                            )
                            private_cache_control = with_private_cache_control(
                                existing_cache_control
                            )
                            cache_control_updated = False
                            for index, (key, _) in enumerate(response_wrapper.headers):
                                if key.lower() == "cache-control":
                                    response_wrapper.headers[index] = (
                                        key,
                                        private_cache_control,
                                    )
                                    cache_control_updated = True
                                    break
                            if not cache_control_updated:
                                response_wrapper.add_header(
                                    "Cache-Control",
                                    private_cache_control,
                                )
                        else:
                            # Settlement failed - use response from process_settlement
                            # (includes PAYMENT-RESPONSE header and empty body by default)
                            response = settle_result.response
                            if response is None:
                                status = "402 Payment Required"
                                headers = [("Content-Type", "application/json")]
                                body = json.dumps({}).encode("utf-8")
                            else:
                                status = f"{response.status} Payment Required"
                                headers = list(response.headers.items())
                                plain_text = _declared_plain_text_body(response)
                                if response.is_html:
                                    body = (
                                        response.body.encode("utf-8")
                                        if isinstance(response.body, str)
                                        else response.body
                                    )
                                elif plain_text is not None:
                                    body = plain_text.encode("utf-8")
                                else:
                                    body = json.dumps(response.body or {}).encode("utf-8")
                            start_response(status, headers)
                            return [body]

                    except FacilitatorResponseError as error:
                        return _facilitator_error_wsgi_response(start_response, error)

                    except Exception:
                        # An unexpected error here (RPC failure, bug, ...) is a
                        # server-side failure, not a payment problem. Log it so
                        # operators get a signal (the module otherwise logs
                        # nothing), and surface it as a settle failure
                        # (402 + PAYMENT-RESPONSE, success=False) - consistent with
                        # the not-settle_result.success path and distinguishable
                        # from a genuine "payment required". The client-facing
                        # reason stays generic; the raw exception detail is logged
                        # only. Mirrors the FastAPI fix in #2622.
                        logger.exception("x402: unexpected error while settling a verified payment")
                        settle_response = SettleResponse(
                            success=False,
                            error_reason="unexpected_settle_error",
                            error_message="Unexpected error during settlement",
                            transaction="",
                            network=result.payment_requirements.network,
                        )
                        settle_headers = self._http_server._create_settlement_headers(
                            settle_response, result.payment_requirements
                        )
                        start_response(
                            "402 Payment Required",
                            [
                                ("Content-Type", "application/json"),
                                ("Cache-Control", PAYMENT_REQUIRED_CACHE_CONTROL),
                                *settle_headers.items(),
                            ],
                        )
                        return [json.dumps({"error": "settlement_failed"}).encode("utf-8")]

                # Send buffered response
                response_wrapper.send_response(body_chunks)
                return []

        # Fallthrough
        return self._original_wsgi(environ, start_response)


# ============================================================================
# Convenience Functions
# ============================================================================


def set_settlement_overrides(response: Any, overrides: dict[str, Any]) -> None:
    """Set settlement overrides on a Flask response for partial settlement.

    The middleware extracts these before settlement and strips the header
    from the client response.

    Args:
        response: Flask ``Response`` object (or ``make_response()`` result).
        overrides: Settlement overrides, e.g. ``{"amount": "500"}``.
    """
    response.headers[SETTLEMENT_OVERRIDES_HEADER] = json.dumps(overrides)


def payment_middleware(
    app: Flask,
    routes: RoutesConfig,
    server: x402ResourceServerSync,
    paywall_config: PaywallConfig | None = None,
    paywall_provider: PaywallProvider | None = None,
    sync_facilitator_on_start: bool = True,
) -> PaymentMiddleware:
    """Create Flask payment middleware with pre-configured server.

    Args:
        app: Flask application.
        routes: Route configuration for protected endpoints.
        server: Pre-configured x402ResourceServerSync (must be sync variant).
        paywall_config: Optional paywall UI configuration.
        paywall_provider: Optional custom paywall provider.
        sync_facilitator_on_start: Fetch facilitator support when the middleware is created.

    Returns:
        PaymentMiddleware instance.
    """
    return PaymentMiddleware(
        app, routes, server, paywall_config, paywall_provider, sync_facilitator_on_start
    )


def payment_middleware_from_config(
    app: Flask,
    routes: RoutesConfig,
    facilitator_client: Any = None,
    schemes: list[dict[str, Any]] | None = None,
    paywall_config: PaywallConfig | None = None,
    paywall_provider: PaywallProvider | None = None,
    sync_facilitator_on_start: bool = True,
) -> PaymentMiddleware:
    """Create Flask payment middleware from configuration.

    Args:
        app: Flask application.
        routes: Route configuration for protected endpoints.
        facilitator_client: Facilitator client(s) for payment processing.
        schemes: Scheme registrations for server-side processing.
        paywall_config: Optional paywall UI configuration.
        paywall_provider: Optional custom paywall provider.
        sync_facilitator_on_start: Fetch facilitator support when the middleware is created.

    Returns:
        PaymentMiddleware instance.
    """
    # Flask's PaymentMiddleware drives x402HTTPResourceServerSync, which rejects a
    # server whose verify_payment is async. Use the sync server; the async
    # x402ResourceServer would raise TypeError at construction. (The FastAPI
    # factory correctly uses the async x402ResourceServer for its async server.)
    from ...server import x402ResourceServerSync

    server = x402ResourceServerSync(facilitator_client)

    if schemes:
        for registration in schemes:
            server.register(registration["network"], registration["server"])

    return PaymentMiddleware(
        app, routes, server, paywall_config, paywall_provider, sync_facilitator_on_start
    )
