"""httpx client wrapper with automatic x402 payment handling.

Provides transport wrapper and convenience classes for httpx AsyncClient.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import TYPE_CHECKING, Any

try:
    import httpx
    from httpx import AsyncBaseTransport, Request, Response
except ImportError as e:
    raise ImportError(
        "httpx client requires the httpx package. Install with: uv add x402[httpx]"
    ) from e

from ..utils import ResponseBodyTooLargeError, aread_limited_body


def _bound_request(response: Response, fallback: Request) -> Request:
    """Request attached to a transport response, or the caller's request.

    httpx leaves ``Response.request`` unset until ``AsyncClient`` returns from
    the transport, and the property raises ``RuntimeError`` in that case.
    ``getattr`` does not catch that.
    """
    try:
        req = response.request
    except RuntimeError:
        return fallback
    if not isinstance(req, Request):
        return fallback
    return req


async def _cap_returned_payment_required(response: Response, request: Request) -> Response:
    """Bound a 402 that will be returned to the caller. Paid payloads are unchanged."""
    if response.status_code != 402:
        return response
    try:
        body = await aread_limited_body(response.aiter_bytes())
    finally:
        await response.aclose()
    req = _bound_request(response, request)
    extensions = getattr(response, "extensions", None)
    if not isinstance(extensions, dict):
        extensions = dict(request.extensions)
    # aiter_bytes() is already decoded, so these headers do not describe that body.
    headers = response.headers.copy()
    for name in ("content-encoding", "content-length"):
        if name in headers:
            del headers[name]
    return Response(
        status_code=402,
        headers=headers,
        content=body,
        request=req,
        extensions=extensions,
    )


if TYPE_CHECKING:
    from ...client import x402Client, x402ClientConfig
    from ..x402_http_client import x402HTTPClient


class PaymentError(Exception):
    """Base class for payment-related errors."""

    pass


class PaymentAlreadyAttemptedError(PaymentError):
    """Raised when payment has already been attempted for this request."""

    pass


class MissingRequestConfigError(PaymentError):
    """Raised when request configuration is missing."""

    pass


# ============================================================================
# Transport Implementation (replaces event hooks which can't modify responses)
# ============================================================================


class x402AsyncTransport(AsyncBaseTransport):
    """Async transport that handles 402 Payment Required responses.

    Wraps another transport to intercept 402 responses, create payment
    payloads, and retry with payment headers automatically.

    Unlike event hooks, transports can control the response returned.
    """

    RETRY_KEY = "_x402_is_retry"
    RECOVERY_KEY = "_x402_is_recovery"

    def __init__(
        self,
        client: x402Client | x402HTTPClient,
        transport: AsyncBaseTransport | None = None,
    ) -> None:
        """Initialize payment transport.

        Args:
            client: x402Client or x402HTTPClient for payment handling.
            transport: Optional underlying transport. If None, uses httpx default.
        """
        from ..x402_http_client import x402HTTPClient as HTTPClient

        if isinstance(client, HTTPClient):
            self._http_client = client
        else:
            self._http_client = HTTPClient(client)
        self._client = client
        self._transport = transport or httpx.AsyncHTTPTransport()

    async def _send_retry(
        self,
        request: Request,
        extra_headers: dict[str, str],
        *,
        payment_retry: bool = False,
        recovery_retry: bool = False,
    ) -> Response:
        # Clone request with additional headers
        new_headers = dict(request.headers)
        new_headers.update(extra_headers)
        new_extensions = dict(request.extensions)
        if payment_retry:
            # Mark as retry in extensions
            new_extensions[self.RETRY_KEY] = True
        if recovery_retry:
            new_extensions[self.RECOVERY_KEY] = True
        retry_request = Request(
            method=request.method,
            url=request.url,
            headers=new_headers,
            content=request.content,
            extensions=new_extensions,
        )
        return await self._transport.handle_async_request(retry_request)

    async def handle_async_request(self, request: Request) -> Response:
        """Handle request with automatic 402 payment retry.

        Args:
            request: The outgoing HTTP request.

        Returns:
            Response (original or retried with payment).
        """
        # A 402 response requires replaying the request with payment headers.
        # Buffer streaming bodies before the first send so retries preserve them.
        await request.aread()

        # Send the initial request
        response = await self._transport.handle_async_request(request)

        # Not a 402, return as-is
        if response.status_code != 402:
            return response

        # Check if already a retry (via request extensions)
        if request.extensions.get(self.RETRY_KEY) or request.extensions.get(self.RECOVERY_KEY):
            return await _cap_returned_payment_required(response, request)

        try:
            # Read response body before parsing
            try:
                body_bytes = await aread_limited_body(response.aiter_bytes())
            finally:
                await response.aclose()

            # Parse PaymentRequired (try header first for V2, then body for V1)
            def get_header(name: str) -> str | None:
                return response.headers.get(name)

            body = None
            try:
                body = json.loads(body_bytes)
            except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
                pass

            payment_required = self._http_client.get_payment_required_response(get_header, body)

            try:
                request_url = str(response.url)
            except RuntimeError:
                request_url = ""
            request_url = request_url or str(request.url)
            hook_headers = await self._http_client.handle_payment_required(
                payment_required, request_url
            )
            if hook_headers:
                hook_response = await self._send_retry(request, hook_headers)
                if hook_response.status_code != 402:
                    return hook_response
                try:
                    await aread_limited_body(hook_response.aiter_bytes())
                finally:
                    await hook_response.aclose()

            # Create payment payload
            payment_payload = await self._client.create_payment_payload(payment_required)

            # Encode payment headers
            payment_headers = self._http_client.encode_payment_signature_header(payment_payload)

            # Retry using same transport
            paid_response = await self._send_retry(request, payment_headers, payment_retry=True)

            process_result = await self._http_client.process_payment_result(
                payment_payload,
                paid_response.headers.get,
                paid_response.status_code,
            )

            if process_result.recovered:
                if paid_response.status_code == 402:
                    try:
                        await aread_limited_body(paid_response.aiter_bytes())
                    finally:
                        await paid_response.aclose()
                # Retry once with a fresh payload after recovery
                fresh_payload = await self._client.create_payment_payload(payment_required)
                fresh_headers = self._http_client.encode_payment_signature_header(fresh_payload)
                recovery_response = await self._send_retry(
                    request, fresh_headers, recovery_retry=True
                )
                # Fire hooks on retry response — no further recovery
                await self._http_client.process_payment_result(
                    fresh_payload,
                    recovery_response.headers.get,
                    recovery_response.status_code,
                )
                return await _cap_returned_payment_required(recovery_response, request)

            return await _cap_returned_payment_required(paid_response, request)

        except PaymentError:
            raise
        except ResponseBodyTooLargeError:
            raise
        except Exception as e:
            detail = str(e)
            label = type(e).__name__
            if detail.strip():
                message = f"Failed to handle payment: {label}: {detail}"
            else:
                message = f"Failed to handle payment: {label}"
            raise PaymentError(message) from e

    async def aclose(self) -> None:
        """Close the underlying transport."""
        await self._transport.aclose()


def x402_httpx_transport(
    client: x402Client | x402HTTPClient,
    transport: AsyncBaseTransport | None = None,
) -> x402AsyncTransport:
    """Create an httpx transport with 402 payment handling.

    Args:
        client: x402Client or x402HTTPClient for payment handling.
        transport: Optional underlying transport. If None, uses httpx default.

    Returns:
        Transport that handles 402 responses with automatic payment retry.

    Example:
        ```python
        from x402 import x402Client
        from x402.http.clients import x402_httpx_transport
        import httpx

        client = x402Client()
        # ... register schemes ...

        async with httpx.AsyncClient(
            transport=x402_httpx_transport(client)
        ) as http:
            response = await http.get("https://api.example.com/paid")
        ```
    """
    return x402AsyncTransport(client, transport)


# Legacy alias for backwards compatibility (event hooks don't work correctly)
def x402_httpx_hooks(
    client: x402Client | x402HTTPClient,
) -> dict[str, list[Callable[..., Any]]]:
    """DEPRECATED: Event hooks cannot modify responses in httpx.

    Use x402_httpx_transport() instead, or x402HttpxClient class.

    This function is kept for API compatibility but logs a warning.
    """
    import warnings

    warnings.warn(
        "x402_httpx_hooks is deprecated because httpx event hooks cannot modify "
        "responses. Use x402_httpx_transport() or x402HttpxClient instead.",
        DeprecationWarning,
        stacklevel=2,
    )

    # Return empty hooks - the transport approach should be used
    return {"request": [], "response": []}


# ============================================================================
# Wrapper Functions
# ============================================================================

# AsyncClient applies these only to the transport it builds itself, so they are
# passed to the transport that x402AsyncTransport wraps.
_TRANSPORT_OPTIONS = ("verify", "cert", "trust_env", "http1", "http2", "limits", "proxy")


def _payment_transport(
    x402_client: x402Client | x402HTTPClient,
    httpx_kwargs: dict[str, Any],
) -> x402AsyncTransport:
    """Build the payment transport. Removes ``proxy`` from ``httpx_kwargs``."""
    options = {name: httpx_kwargs[name] for name in _TRANSPORT_OPTIONS if name in httpx_kwargs}
    # A client-level proxy would be mounted as its own transport and skip payment handling.
    httpx_kwargs.pop("proxy", None)
    return x402AsyncTransport(x402_client, httpx.AsyncHTTPTransport(**options))


def wrapHttpxWithPayment(
    x402_client: x402Client | x402HTTPClient,
    **httpx_kwargs: Any,
) -> httpx.AsyncClient:
    """Create an httpx AsyncClient with automatic 402 payment handling.

    Creates a new client with payment transport configured.

    Note: Unlike the old API, this creates a new client rather than
    wrapping an existing one, because httpx doesn't allow replacing
    the transport of an existing client.

    Args:
        x402_client: x402Client or x402HTTPClient for payments.
        **httpx_kwargs: Additional arguments for httpx.AsyncClient.

    Returns:
        New AsyncClient with payment handling configured.

    Example:
        ```python
        import httpx
        from x402 import x402Client
        from x402.http.clients import wrapHttpxWithPayment

        x402 = x402Client()
        # ... register schemes ...

        async with wrapHttpxWithPayment(x402) as client:
            response = await client.get("https://api.example.com/paid")
        ```
    """
    transport = _payment_transport(x402_client, httpx_kwargs)
    return httpx.AsyncClient(transport=transport, **httpx_kwargs)


def wrapHttpxWithPaymentFromConfig(
    config: x402ClientConfig,
    **httpx_kwargs: Any,
) -> httpx.AsyncClient:
    """Create httpx client with payment handling using configuration.

    Creates a new x402Client from the configuration and wraps it
    in an httpx AsyncClient with automatic 402 payment handling.

    Args:
        config: x402ClientConfig with schemes, policies, and selector.
        **httpx_kwargs: Additional arguments for httpx.AsyncClient.

    Returns:
        New AsyncClient with payment handling configured.

    Example:
        ```python
        import httpx
        from x402 import x402ClientConfig, SchemeRegistration
        from x402.http.clients import wrapHttpxWithPaymentFromConfig
        from x402.mechanisms.evm.exact import ExactEvmScheme

        config = x402ClientConfig(
            schemes=[
                SchemeRegistration(
                    network="eip155:8453",
                    client=ExactEvmScheme(signer=my_signer),
                ),
            ],
        )

        async with wrapHttpxWithPaymentFromConfig(config) as client:
            response = await client.get("https://api.example.com/paid")
        ```
    """
    from ...client import x402Client as Client

    client = Client.from_config(config)
    return wrapHttpxWithPayment(client, **httpx_kwargs)


# ============================================================================
# Convenience Class (like legacy Python)
# ============================================================================


class x402HttpxClient(httpx.AsyncClient):
    """AsyncClient with built-in x402 payment handling.

    Convenience class that wraps httpx.AsyncClient with automatic
    402 payment handling using a custom transport.

    Example:
        ```python
        from x402 import x402Client
        from x402.http.clients import x402HttpxClient

        x402 = x402Client()
        # ... register schemes ...

        async with x402HttpxClient(x402) as client:
            response = await client.get("https://api.example.com/paid")
        ```
    """

    def __init__(
        self,
        x402_client: x402Client | x402HTTPClient,
        **kwargs: Any,
    ) -> None:
        """Initialize payment-enabled httpx client.

        Args:
            x402_client: x402Client or x402HTTPClient for payments.
            **kwargs: Additional arguments for httpx.AsyncClient.
        """
        transport = _payment_transport(x402_client, kwargs)
        super().__init__(transport=transport, **kwargs)
