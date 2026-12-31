"""x402HTTPResourceServer base classes and internal types.

Contains shared logic for HTTP server implementations.
"""

from __future__ import annotations

import dataclasses
import html
import json
import logging
import re
from collections.abc import Generator, Mapping
from typing import TYPE_CHECKING, Any, Literal, Protocol

from ..payment_flow import (
    resolve_failure_path_settlement,
    resolve_payment_flow,
    resolve_payment_flow_phases,
)
from ..schemas import (
    PaymentPayload,
    PaymentRequired,
    PaymentRequirements,
    ResourceInfo,
    SettleResponse,
    SkipHandlerDirective,
    convert_to_token_amount,
)
from ..schemas.errors import SettleError
from ..schemas.helpers import resolve_percent_amount
from ..schemas.hooks import (
    AbortProtectedRequestResult,
    CompletedSettlement,
    GrantAccessResult,
    SettlePhase,
)
from ..schemas.v1 import PaymentPayloadV1
from .constants import (
    PAYMENT_REQUIRED_HEADER,
    PAYMENT_RESPONSE_HEADER,
    PAYMENT_SIGNATURE_HEADER,
    SETTLEMENT_OVERRIDES_HEADER,
)
from .types import (
    RESULT_NO_PAYMENT_REQUIRED,
    RESULT_PAYMENT_ERROR,
    RESULT_PAYMENT_VERIFIED,
    CompiledRoute,
    HTTPAdapter,
    HTTPProcessResult,
    HTTPRequestContext,
    HTTPResponseInstructions,
    HTTPTransportContext,
    PaymentOption,
    PaywallConfig,
    ProcessSettleResult,
    ProtectedRequestHook,
    RouteConfig,
    RouteConfigurationError,
    RoutesConfig,
    RouteValidationError,
)
from .utils import (
    decode_payment_signature_header,
    encode_payment_required_header,
    encode_payment_response_header,
    htmlsafe_json_dumps,
    safe_base64_encode,
)

if TYPE_CHECKING:
    from ..server import x402ResourceServer, x402ResourceServerSync

logger = logging.getLogger("x402")

PAYMENT_REQUIRED_CACHE_CONTROL = "no-store"

# Warning thresholds for the encoded PAYMENT-REQUIRED header. Python aiohttp rejects a
# single header value over 8,190 bytes. Node.js fetch (undici) fails once the names and
# values of all response headers together reach 16 KB. Only this one header is visible
# here, so the second threshold is a proxy: cookies, CORS and caching headers can push a
# response with a smaller PAYMENT-REQUIRED header over that limit too.
PAYMENT_REQUIRED_HEADER_WARN_BYTES = 8190
PAYMENT_REQUIRED_HEADER_MAX_BYTES = 16 * 1024


def with_private_cache_control(value: str | None) -> str:
    """Append the ``private`` directive to an existing Cache-Control header value."""
    if not value:
        return "private"

    directives = [directive.strip().lower() for directive in value.split(",")]
    if "private" in directives:
        return value

    return f"{value}, private"


def _path_unescape(segment: str) -> str | None:
    """Decode one path segment; return None if any escape is malformed."""
    out: list[str] = []
    i = 0
    while i < len(segment):
        if segment[i] != "%":
            out.append(segment[i])
            i += 1
            continue
        if i + 2 >= len(segment):
            return None
        hex_digits = segment[i + 1 : i + 3]
        if not re.fullmatch(r"[0-9A-Fa-f]{2}", hex_digits):
            return None
        out.append(chr(int(hex_digits, 16)))
        i += 3
    return "".join(out)


# ============================================================================
# Paywall Provider Protocol
# ============================================================================


class PaywallProvider(Protocol):
    """Protocol for custom paywall HTML generation."""

    def generate_html(
        self,
        payment_required: PaymentRequired,
        config: PaywallConfig | None = None,
    ) -> str:
        """Generate HTML for the paywall.

        Args:
            payment_required: Payment requirements.
            config: Optional paywall configuration.

        Returns:
            HTML string.
        """
        ...


# ============================================================================
# Generator Types
# ============================================================================

# Phase for generator yields
ProcessPhase = Literal[
    "protected_request",
    "resolve_options",
    "verify_payment",
    "skip_handler_settlement",
    "settle_before_handler",
]
ProcessCommand = tuple[ProcessPhase, Any, Any]  # (phase, target, context)


# ============================================================================
# Base HTTP Server Class (Shared Logic)
# ============================================================================


class x402HTTPServerBase:
    """Base class with shared logic for x402 HTTP servers.

    Contains route matching, payment extraction, paywall generation,
    and generator-based request processing logic.
    """

    def __init__(
        self,
        server: x402ResourceServer | x402ResourceServerSync,
        routes: RoutesConfig,
    ) -> None:
        """Create HTTP resource server.

        Args:
            server: Core x402ResourceServer instance.
            routes: Route configuration for payment-protected endpoints.
        """
        self._server = server
        self._routes_config = routes
        self._compiled_routes: list[CompiledRoute] = []
        self._paywall_provider: PaywallProvider | None = None
        self._protected_request_hooks: list[ProtectedRequestHook] = []
        self._warned_missing_before_handler_settlement = False
        self._payment_required_header_warnings: dict[str, int] = {}

        # Compile routes
        self._compile_routes(routes)

        payment_flow_errors = self._validate_route_configuration(
            include_missing_scheme=False,
            include_facilitator=False,
        )
        if payment_flow_errors:
            raise RouteConfigurationError(payment_flow_errors)

    def _compile_routes(self, routes: RoutesConfig) -> None:
        """Compile route patterns to regex for matching."""
        normalized: dict[str, RouteConfig] = {}

        if isinstance(routes, RouteConfig):
            # Single RouteConfig instance - apply to all paths
            normalized = {"*": routes}
        elif isinstance(routes, dict):
            # Check if it's a single route config dict (has "accepts" key)
            # or a dict of path -> config
            if "accepts" in routes:
                # Single route config dict - apply to all paths
                normalized = {"*": self._parse_route_config(routes)}  # type: ignore
            else:
                # Dict of path -> config
                for pattern, config in routes.items():
                    if isinstance(config, RouteConfig):
                        normalized[pattern] = config
                    elif isinstance(config, dict):
                        normalized[pattern] = self._parse_route_config(config)
                    else:
                        raise ValueError(f"Invalid route config for pattern {pattern}")

        for pattern, config in normalized.items():
            verb, path, regex = self._parse_route_pattern(pattern)
            self._compiled_routes.append(
                CompiledRoute(verb=verb, regex=regex, config=config, pattern=path)
            )

    def _parse_route_config(self, config: dict[str, Any]) -> RouteConfig:
        """Parse a raw dict into a RouteConfig."""
        accepts = config.get("accepts", [])

        # Handle single accepts dict vs list
        if isinstance(accepts, dict):
            accepts = [accepts]

        # Convert to PaymentOption objects
        payment_options = []
        for acc in accepts:
            if isinstance(acc, PaymentOption):
                payment_options.append(acc)
            else:
                payment_options.append(
                    PaymentOption(
                        scheme=acc.get("scheme", ""),
                        pay_to=acc.get("payTo", acc.get("pay_to", "")),
                        price=acc.get("price", ""),
                        network=acc.get("network", ""),
                        max_timeout_seconds=acc.get(
                            "maxTimeoutSeconds", acc.get("max_timeout_seconds")
                        ),
                        extra=acc.get("extra"),
                    )
                )

        return RouteConfig(
            accepts=payment_options,
            resource=config.get("resource"),
            description=config.get("description"),
            mime_type=config.get("mimeType", config.get("mime_type")),
            service_name=config.get("serviceName", config.get("service_name")),
            tags=config.get("tags"),
            icon_url=config.get("iconUrl", config.get("icon_url")),
            custom_paywall_html=config.get("customPaywallHtml", config.get("custom_paywall_html")),
            unpaid_response_body=config.get(
                "unpaidResponseBody", config.get("unpaid_response_body")
            ),
            settlement_failed_response_body=config.get(
                "settlementFailedResponseBody",
                config.get("settlement_failed_response_body"),
            ),
            extensions=config.get("extensions"),
            hook_timeout_seconds=config.get("hook_timeout_seconds"),
        )

    # =========================================================================
    # Initialization
    # =========================================================================

    def initialize(self) -> None:
        """Initialize the HTTP resource server.

        Initializes underlying resource server (fetches facilitator support)
        and validates route configuration.

        Raises:
            RouteConfigurationError: If any route's payment options don't have
                corresponding registered schemes or facilitator support.
        """
        # Initialize underlying server
        self._server.initialize()

        # Validate routes
        errors = self._validate_route_configuration()
        if errors:
            raise RouteConfigurationError(errors)

    def register_paywall_provider(self, provider: PaywallProvider) -> x402HTTPServerBase:
        """Register custom paywall provider for HTML generation.

        Args:
            provider: PaywallProvider instance.

        Returns:
            Self for chaining.
        """
        self._paywall_provider = provider
        return self

    def on_protected_request(self, hook: ProtectedRequestHook) -> x402HTTPServerBase:
        """Register hook before payment processing on protected routes."""
        self._protected_request_hooks.append(hook)
        return self

    def _collect_protected_request_hooks(
        self,
        route_config: RouteConfig,
    ) -> list[ProtectedRequestHook]:
        hooks = list(self._protected_request_hooks)
        declared = route_config.extensions
        if not declared:
            return hooks

        for extension in self._server.get_extensions():
            transport_hooks = getattr(extension, "transport_hooks", None)
            if transport_hooks is None:
                continue
            http_hooks = getattr(transport_hooks, "http", None)
            if http_hooks is None:
                continue
            ext_hook = getattr(http_hooks, "on_protected_request", None)
            if ext_hook is None or extension.key not in declared:
                continue
            declaration = declared[extension.key]

            def extension_hook(
                context: HTTPRequestContext,
                route_cfg: RouteConfig,
                *,
                _declaration: Any = declaration,
                _hook: Any = ext_hook,
            ) -> Any:
                return _hook(
                    _declaration,
                    HTTPTransportContext(request=context),
                    route_cfg,
                )

            hooks.append(extension_hook)
        return hooks

    # =========================================================================
    # Route Matching
    # =========================================================================

    def requires_payment(self, context: HTTPRequestContext) -> bool:
        """Check if a request requires payment.

        Args:
            context: HTTP request context.

        Returns:
            True if route requires payment.
        """
        method = context.method or context.adapter.get_method()
        # _get_route_config returns tuple[RouteConfig, str, str] | None; 'is not None' is the
        # correct check for a union-with-None return type and does not rely on tuple truthiness.
        return self._get_route_config(context.path, method, context.decoded_path) is not None

    def _get_route_config(
        self, path: str, method: str, decoded_path: str | None = None
    ) -> tuple[RouteConfig, str, str] | None:
        """Find matching route configuration, returning (config, pattern, verb) or None.

        Checks the escaped ``path`` first, then the framework's ``decoded_path``
        (if distinct), so a route can't be bypassed via either representation.
        """
        upper_method = method.upper()

        def verb_matches(verb: str) -> bool:
            # A method-less route must not gate the CORS preflight: the browser sends
            # OPTIONS without a payment and only sends the paid request if it succeeds.
            # An explicit "OPTIONS /path" route still matches.
            return verb == upper_method or (verb == "*" and upper_method != "OPTIONS")

        def find_match(candidate: str) -> tuple[RouteConfig, str, str] | None:
            for route in self._compiled_routes:
                if route.regex.match(candidate) and verb_matches(route.verb):
                    return route.config, route.pattern, route.verb
            if upper_method == "HEAD":
                for route in self._compiled_routes:
                    if route.regex.match(candidate) and route.verb == "GET":
                        return route.config, route.pattern, route.verb
            return None

        match = find_match(self._normalize_path(path))
        if match is not None:
            return match

        if decoded_path is not None and decoded_path != path:
            return find_match(self._normalize_decoded_path(decoded_path))

        return None

    # =========================================================================
    # Core Request Processing Generator
    # =========================================================================

    def _process_request_core(
        self,
        context: HTTPRequestContext,
        paywall_config: PaywallConfig | None,
    ) -> Generator[ProcessCommand, Any, HTTPProcessResult]:
        """Core request processing logic as generator.

        Yields commands for async/sync operations:
        - ("resolve_options", route_config, context): Resolve dynamic values
        - ("verify_payment", (payload, requirements), None): Verify payment

        Returns HTTPProcessResult.
        """
        if not context.method:
            context = dataclasses.replace(context, method=context.adapter.get_method())

        # Find matching route
        route_match = self._get_route_config(context.path, context.method, context.decoded_path)
        if route_match is None:
            return HTTPProcessResult(type=RESULT_NO_PAYMENT_REQUIRED)
        route_config, route_pattern, route_verb = route_match
        context = dataclasses.replace(context, route_pattern=route_pattern)
        route_key = route_pattern if route_verb == "*" else f"{route_verb} {route_pattern}"
        transport_context = HTTPTransportContext(request=context)

        for hook in self._collect_protected_request_hooks(route_config):
            hook_result = yield ("protected_request", hook, (context, route_config))
            if isinstance(hook_result, GrantAccessResult):
                return HTTPProcessResult(type=RESULT_NO_PAYMENT_REQUIRED)
            if isinstance(hook_result, AbortProtectedRequestResult):
                return HTTPProcessResult(
                    type=RESULT_PAYMENT_ERROR,
                    response=HTTPResponseInstructions(
                        status=403,
                        headers={"Content-Type": "application/json"},
                        body={"error": hook_result.reason},
                    ),
                )

        # Extract payment from headers
        payment_payload = self._extract_payment(context.adapter)

        # Build resource info (Static metadata as per maintainer feedback)
        resource_info = ResourceInfo(
            url=route_config.resource or context.adapter.get_url(),
            description=route_config.description or "",
            mime_type=route_config.mime_type or "",
            service_name=route_config.service_name,
            tags=route_config.tags,
            icon_url=route_config.icon_url,
        )

        # Yield for option resolution (handles async/sync dynamic values)
        try:
            requirements: list[PaymentRequirements] = yield (
                "resolve_options",
                route_config,
                context,
            )
        except TimeoutError:
            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=HTTPResponseInstructions(
                    status=500,
                    headers={},
                    body={"error": "Hook execution timed out"},
                ),
            )
        except Exception:
            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=HTTPResponseInstructions(
                    status=500,
                    headers={},
                    body={"error": "Failed to process request"},
                ),
            )

        # Enrich extensions if present
        extensions = route_config.extensions
        if extensions:
            extensions = self._server.enrich_extensions(extensions, context)

        # Create PaymentRequired response (async/sync via generator phase)
        payment_required = yield (
            "create_payment_required",
            (
                requirements,
                resource_info,
                None if payment_payload else "Payment required",
                extensions,
                transport_context,
            ),
            None,
        )

        # No payment provided
        if payment_payload is None:
            unpaid_body = None
            if route_config.unpaid_response_body:
                unpaid_body = route_config.unpaid_response_body(context)

            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=self._create_http_response(
                    payment_required,
                    route_key,
                    is_web_browser=self._is_web_browser(context.adapter),
                    paywall_config=paywall_config,
                    custom_html=route_config.custom_paywall_html,
                    unpaid_response=unpaid_body,
                ),
            )

        # Find matching requirements
        matching_reqs = self._server.find_matching_requirements(
            payment_required.accepts,
            payment_payload,
        )

        if matching_reqs is None:
            mismatch_required = yield (
                "create_payment_required",
                (
                    requirements,
                    resource_info,
                    "No matching payment requirements",
                    extensions,
                    transport_context,
                ),
                None,
            )
            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=self._create_http_response(
                    mismatch_required,
                    route_key,
                    is_web_browser=False,
                    paywall_config=paywall_config,
                ),
            )

        # Reject payments whose echoed extension info drops or changes a
        # server-advertised (non-dynamic) field before verification.
        extension_result = self._server.validate_extensions(payment_required, payment_payload)
        if not extension_result.valid:
            mismatch_required = yield (
                "create_payment_required",
                (
                    requirements,
                    resource_info,
                    extension_result.invalid_reason,
                    extensions,
                    transport_context,
                    payment_payload,
                ),
                None,
            )
            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=self._create_http_response(
                    mismatch_required,
                    route_key,
                    is_web_browser=False,
                    paywall_config=paywall_config,
                ),
            )

        # Verify payment (yield for async/sync handling)
        try:
            flow = self._server.get_payment_flow(payment_payload, matching_reqs)
            phases = resolve_payment_flow_phases(flow)

            verify_result = yield (
                "verify_payment",
                (payment_payload, matching_reqs, extensions, transport_context),
                None,
            )

            if not verify_result.is_valid:
                invalid_required = yield (
                    "create_payment_required",
                    (
                        requirements,
                        resource_info,
                        verify_result.invalid_reason,
                        extensions,
                        transport_context,
                        payment_payload,
                    ),
                    None,
                )
                return HTTPProcessResult(
                    type=RESULT_PAYMENT_ERROR,
                    response=self._create_http_response(
                        invalid_required,
                        route_key,
                        is_web_browser=False,
                        paywall_config=paywall_config,
                    ),
                )

            if verify_result.skip_handler is not None:
                skip_result = yield (
                    "skip_handler_settlement",
                    (
                        payment_payload,
                        matching_reqs,
                        extensions,
                        transport_context,
                        verify_result.skip_handler,
                    ),
                    None,
                )
                return skip_result

            before_handler_settlement: CompletedSettlement | None = None

            if phases.settle_before_handler:
                before_settle = yield (
                    "settle_before_handler",
                    (payment_payload, matching_reqs, extensions, transport_context),
                    None,
                )
                if not before_settle.success:
                    return HTTPProcessResult(
                        type=RESULT_PAYMENT_ERROR,
                        response=before_settle.response,
                    )
                if before_settle.settle_response is None:
                    return HTTPProcessResult(
                        type=RESULT_PAYMENT_ERROR,
                        response=before_settle.response,
                    )
                before_handler_settlement = CompletedSettlement(
                    phase="before-handler",
                    flow=flow,
                    result=before_settle.settle_response,
                    requirements=matching_reqs,
                )

            cancellation_dispatcher = self._server.create_payment_cancellation_dispatcher(
                payment_payload,
                matching_reqs,
                extensions,
                transport_context,
                ["before-handler"] if before_handler_settlement is not None else [],
            )

            return HTTPProcessResult(
                type=RESULT_PAYMENT_VERIFIED,
                payment_payload=payment_payload,
                payment_requirements=matching_reqs,
                declared_extensions=extensions,
                cancellation_dispatcher=cancellation_dispatcher,
                before_handler_settlement=before_handler_settlement,
            )

        except Exception as e:
            from ..schemas.errors import PaymentAbortedError

            error_msg = e.reason if isinstance(e, PaymentAbortedError) else str(e)
            error_required = yield (
                "create_payment_required",
                (
                    requirements,
                    resource_info,
                    error_msg,
                    extensions,
                    transport_context,
                    payment_payload,
                ),
                None,
            )
            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=self._create_http_response(
                    error_required,
                    route_key,
                    is_web_browser=False,
                    paywall_config=paywall_config,
                ),
            )

    # =========================================================================
    # Settlement
    # =========================================================================

    @staticmethod
    def _extract_settlement_overrides(
        response_headers: dict[str, str] | list[tuple[str, str]] | None,
    ) -> dict[str, Any] | None:
        """Extract settlement overrides from response headers.

        Looks for the ``Settlement-Overrides`` header (case-insensitive) and
        parses it as JSON.  Returns *None* when the header is absent or
        malformed so callers can fall through to the default behaviour.
        """
        if response_headers is None:
            return None

        key = SETTLEMENT_OVERRIDES_HEADER.lower()
        raw: str | None = None
        if isinstance(response_headers, dict):
            for k, v in response_headers.items():
                if k.lower() == key:
                    raw = v
                    break
        else:
            for k, v in response_headers:
                if k.lower() == key:
                    raw = v
                    break

        if raw is None:
            return None

        try:
            import json

            return json.loads(raw)
        except (json.JSONDecodeError, TypeError):
            return None

    @staticmethod
    def resolve_settlement_override_amount(
        raw_amount: str,
        requirements: PaymentRequirements,
        decimals: int | None = None,
    ) -> str:
        """Resolve a settlement override amount to atomic units."""
        percent_amount = resolve_percent_amount(raw_amount, int(requirements.amount))
        if percent_amount is not None:
            resolved = str(percent_amount)
        else:
            dollar_match = re.match(r"^\$(\d+(?:\.\d+)?)$", raw_amount)
            if dollar_match:
                if decimals is None:
                    raise ValueError(
                        f'Cannot convert dollar settlement override "{raw_amount}" to atomic units: '
                        "asset decimals are unknown. Pass an atomic amount or register the asset."
                    )
                resolved = convert_to_token_amount(dollar_match.group(1), decimals)
            else:
                resolved = raw_amount

        if int(resolved) > int(requirements.amount):
            raise ValueError(
                f'Settlement override amount "{raw_amount}" resolves to {resolved} atomic units, '
                f"which exceeds the authorized maximum of {requirements.amount} in PaymentRequirements."
            )

        return resolved

    def _apply_settlement_overrides(
        self,
        requirements: PaymentRequirements,
        overrides: dict[str, Any] | None,
    ) -> PaymentRequirements:
        """Return *requirements* with the amount replaced by the override, if any."""
        if overrides is None or "amount" not in overrides:
            return requirements

        raw_amount = str(overrides["amount"])
        # Only `$…` overrides need asset decimals. Atomic and percent formats must
        # not force a decimals lookup (unknown custom mints would otherwise fail).
        decimals = None
        if re.match(r"^\$(\d+(?:\.\d+)?)$", raw_amount):
            scheme = self._server.get_registered_scheme(requirements.network, requirements.scheme)
            if scheme is not None:
                get_decimals = getattr(scheme, "get_asset_decimals", None)
                if callable(get_decimals):
                    decimals = get_decimals(requirements.asset or "", requirements.network)

        resolved = self.resolve_settlement_override_amount(
            raw_amount,
            requirements,
            decimals,
        )
        return requirements.model_copy(update={"amount": resolved})

    def _process_skip_handler_settlement(
        self,
        settle_result: ProcessSettleResult,
        skip_handler: SkipHandlerDirective,
    ) -> HTTPProcessResult:
        """Return skip-handler response after settlement, without invoking the route handler."""
        if not settle_result.success:
            return HTTPProcessResult(
                type=RESULT_PAYMENT_ERROR,
                response=settle_result.response,
            )

        content_type = skip_handler.content_type or "application/json"
        body = skip_handler.body if skip_handler.body is not None else {}

        return HTTPProcessResult(
            type=RESULT_PAYMENT_ERROR,
            response=HTTPResponseInstructions(
                status=200,
                headers={
                    "Content-Type": content_type,
                    **settle_result.headers,
                    "Cache-Control": with_private_cache_control(None),
                },
                body=body,
                is_html="text/html" in content_type,
            ),
        )

    def process_settlement(
        self,
        payment_payload: PaymentPayload | PaymentPayloadV1,
        requirements: PaymentRequirements,
        context: HTTPRequestContext | None = None,
        settlement_overrides: dict[str, Any] | None = None,
        declared_extensions: dict[str, Any] | None = None,
        transport_context: HTTPTransportContext | None = None,
        *,
        before_handler_settlement: CompletedSettlement | None = None,
        phase: SettlePhase | None = None,
    ) -> ProcessSettleResult:
        """Process settlement after successful response.

        Call this after the protected resource has been served.

        Args:
            payment_payload: The verified payment payload.
            requirements: The matching payment requirements.
            context: Optional HTTP request context for route config lookup and hooks.
            settlement_overrides: Optional overrides (e.g. ``{"amount": "1000"}``
                for partial settlement with the *upto* scheme).
            transport_context: Explicit transport for hooks. Takes precedence over context.
            before_handler_settlement: Before-handler settle from process_http_request.
            phase: Explicit settle phase; omit to derive from the payment flow.

        Returns:
            ProcessSettleResult with headers if success, or response if failure.
        """
        echoed = self._echo_or_skip_after_handler_settlement(
            payment_payload,
            requirements,
            before_handler_settlement,
            phase,
        )
        if echoed is not None:
            return echoed

        effective_requirements = self._apply_settlement_overrides(
            requirements, settlement_overrides
        )
        if transport_context is None and context is not None:
            transport_context = HTTPTransportContext(request=context)
        resolved_phase: SettlePhase = phase or "after-handler"
        try:
            settle_response = self._server.settle_payment(
                payment_payload,
                effective_requirements,
                declared_extensions=declared_extensions,
                transport_context=transport_context,
                phase=resolved_phase,
            )

            if not settle_response.success:
                failure = ProcessSettleResult(
                    success=False,
                    error_reason=settle_response.error_reason or "Settlement failed",
                    headers=self._create_settlement_headers(settle_response, requirements),
                    transaction=settle_response.transaction,
                    network=settle_response.network,
                    payer=settle_response.payer,
                    settle_response=settle_response,
                )
                failure.response = self._build_settlement_failure_response(failure, context)
                return failure

            return ProcessSettleResult(
                success=True,
                headers=self._create_settlement_headers(settle_response, requirements),
                transaction=settle_response.transaction,
                network=settle_response.network,
                payer=settle_response.payer,
                settle_response=settle_response,
            )

        except SettleError as e:
            settle_response = SettleResponse(
                success=False,
                error_reason=e.error_reason,
                error_message=e.error_message or e.error_reason,
                transaction=e.transaction or "",
                network=requirements.network,
                payer=e.payer,
            )
            failure = ProcessSettleResult(
                success=False,
                error_reason=e.error_reason,
                headers=self._create_settlement_headers(settle_response, requirements),
                transaction=settle_response.transaction,
                network=settle_response.network,
                payer=settle_response.payer,
                settle_response=settle_response,
            )
            failure.response = self._build_settlement_failure_response(failure, context)
            return failure

        except Exception as e:
            settle_response = SettleResponse(
                success=False,
                error_reason=str(e),
                error_message=str(e),
                transaction="",
                network=requirements.network,
            )
            failure = ProcessSettleResult(
                success=False,
                error_reason=str(e),
                headers=self._create_settlement_headers(settle_response, requirements),
                transaction="",
                network=requirements.network,
                settle_response=settle_response,
            )
            failure.response = self._build_settlement_failure_response(failure, context)
            return failure

    # =========================================================================
    # Internal Methods
    # =========================================================================

    def _extract_payment(self, adapter: HTTPAdapter) -> PaymentPayload | None:
        """Extract payment from HTTP headers (V2 only)."""
        # Check V2 header (case-insensitive)
        header = adapter.get_header(PAYMENT_SIGNATURE_HEADER) or adapter.get_header(
            PAYMENT_SIGNATURE_HEADER.lower()
        )

        if header:
            try:
                payload = decode_payment_signature_header(header)
            except Exception:
                return None
            # V2 server only accepts V2 payments. A V1 payload has no `accepted`
            # field and would fail requirement matching.
            if isinstance(payload, PaymentPayloadV1):
                return None
            return payload

        return None

    def _is_web_browser(self, adapter: HTTPAdapter) -> bool:
        """Check if request is from a web browser."""
        accept = adapter.get_accept_header()
        user_agent = adapter.get_user_agent()
        return "text/html" in accept and "Mozilla" in user_agent

    def _create_http_response(
        self,
        payment_required: PaymentRequired,
        route_key: str,
        is_web_browser: bool,
        paywall_config: PaywallConfig | None = None,
        custom_html: str | None = None,
        unpaid_response: Any = None,
    ) -> HTTPResponseInstructions:
        """Create HTTP response instructions."""
        # 412 tells the client to approve Permit2 before retrying.
        status = 412 if payment_required.error == "permit2_allowance_required" else 402
        header = encode_payment_required_header(payment_required)
        self._warn_if_payment_required_header_too_large(route_key, header, payment_required)

        if is_web_browser:
            html_content = self._generate_paywall_html(
                payment_required,
                paywall_config,
                custom_html,
            )
            return HTTPResponseInstructions(
                status=status,
                headers={
                    "Content-Type": "text/html",
                    PAYMENT_REQUIRED_HEADER: header,
                    "Cache-Control": PAYMENT_REQUIRED_CACHE_CONTROL,
                },
                body=html_content,
                is_html=True,
            )

        # API response
        content_type = "application/json"
        body: Any = {}

        if unpaid_response:
            content_type = unpaid_response.content_type
            body = unpaid_response.body
        elif payment_required.error:
            body = {"error": payment_required.error}

        return HTTPResponseInstructions(
            status=status,
            headers={
                "Content-Type": content_type,
                PAYMENT_REQUIRED_HEADER: header,
                "Cache-Control": PAYMENT_REQUIRED_CACHE_CONTROL,
            },
            body=body,
        )

    def _warn_if_payment_required_header_too_large(
        self,
        route_key: str,
        header: str,
        payment_required: PaymentRequired,
    ) -> None:
        """Warn once per route and size threshold when PAYMENT-REQUIRED is too large."""
        if len(header) > PAYMENT_REQUIRED_HEADER_MAX_BYTES:
            threshold = PAYMENT_REQUIRED_HEADER_MAX_BYTES
        elif len(header) > PAYMENT_REQUIRED_HEADER_WARN_BYTES:
            threshold = PAYMENT_REQUIRED_HEADER_WARN_BYTES
        else:
            threshold = 0
        if threshold <= self._payment_required_header_warnings.get(route_key, 0):
            return

        # A guide to which field to shorten, not exact shares: each value is encoded on its
        # own here, while the header encodes the whole object once.
        dumped = payment_required.model_dump(mode="json", by_alias=True, exclude_none=True)
        extensions = dumped.pop("extensions", None) or {}
        sized_fields = [
            (name, len(safe_base64_encode(json.dumps(value))))
            for name, value in [
                *dumped.items(),
                *((f"extensions.{key}", value) for key, value in extensions.items()),
            ]
            if value is not None
        ]
        sized_fields.sort(key=lambda item: item[1], reverse=True)
        largest_fields = ", ".join(f"{name} ({size} bytes)" for name, size in sized_fields[:3])
        if threshold == PAYMENT_REQUIRED_HEADER_MAX_BYTES:
            impact = (
                "Node.js fetch (undici) fails with UND_ERR_HEADERS_OVERFLOW once all response "
                "headers together reach 16384 bytes, and never sees the 402"
            )
        else:
            impact = (
                "Python aiohttp clients reject a header value over 8190 bytes, and Node.js fetch "
                "fails once all response headers together reach 16384 bytes"
            )

        logger.warning(
            '[x402] Route "%s": PAYMENT-REQUIRED header is %s bytes encoded, over %s. %s. '
            "Largest fields: %s. Keep Bazaar examples to one representative item, not a full "
            "response.",
            route_key,
            len(header),
            threshold,
            impact,
            largest_fields,
        )
        self._payment_required_header_warnings[route_key] = threshold

    def _create_settlement_headers(
        self,
        settle_response: SettleResponse,
        requirements: PaymentRequirements,
    ) -> dict[str, str]:
        """Create settlement response headers."""
        return {
            PAYMENT_RESPONSE_HEADER: encode_payment_response_header(settle_response),
        }

    def create_completed_settlement_headers(
        self,
        settlement: CompletedSettlement,
        existing_cache_control: str | None = None,
    ) -> dict[str, str]:
        """Headers for echoing a completed before-handler settle onto a response."""
        return {
            **self._create_settlement_headers(settlement.result, settlement.requirements),
            "Cache-Control": with_private_cache_control(existing_cache_control),
        }

    def create_failure_path_settlement_headers(
        self,
        cancel_settlement: SettleResponse | None,
        before_handler_settlement: CompletedSettlement | None = None,
        payment_payload: PaymentPayload | None = None,
        existing_cache_control: str | None = None,
    ) -> dict[str, str] | None:
        """PAYMENT-RESPONSE headers when the resource handler fails after deposit."""
        receipt = resolve_failure_path_settlement(
            cancel_settlement,
            before_handler_settlement,
            payment_payload,
        )
        if receipt is None:
            return None
        return {
            PAYMENT_RESPONSE_HEADER: encode_payment_response_header(receipt),
            "Cache-Control": with_private_cache_control(existing_cache_control),
        }

    def _echo_or_skip_after_handler_settlement(
        self,
        payment_payload: PaymentPayload | PaymentPayloadV1,
        requirements: PaymentRequirements,
        before_handler_settlement: CompletedSettlement | None,
        phase: SettlePhase | None,
    ) -> ProcessSettleResult | None:
        """Echo before-handler settle, or skip, when the flow does not settle after the handler."""
        if before_handler_settlement is not None:
            flow = before_handler_settlement.flow
        else:
            get_flow = getattr(self._server, "get_payment_flow", None)
            if not callable(get_flow):
                flow = "authorization"
            else:
                try:
                    flow = get_flow(payment_payload, requirements)
                except (TypeError, ValueError, AttributeError):
                    flow = "authorization"
        phases = resolve_payment_flow_phases(flow)
        if phase == "before-handler" or phases.settle_after_handler:
            return None
        if before_handler_settlement is not None:
            echo = before_handler_settlement.result
            return ProcessSettleResult(
                success=True,
                headers=self._create_settlement_headers(
                    echo, before_handler_settlement.requirements
                ),
                transaction=echo.transaction,
                network=echo.network,
                payer=echo.payer,
                settle_response=echo,
            )
        if phases.settle_before_handler and before_handler_settlement is None:
            if not self._warned_missing_before_handler_settlement:
                self._warned_missing_before_handler_settlement = True
                logger.warning(
                    '[x402] Payment flow "%s" settles before the handler, but '
                    "processSettlement was called without beforeHandlerSettlement "
                    "from processHTTPRequest. Skipping after-handler settle. Pass "
                    "that settle result to echo the before-handler PAYMENT-RESPONSE.",
                    flow,
                )
        empty = SettleResponse(
            success=True,
            transaction="",
            network=requirements.network,
        )
        return ProcessSettleResult(
            success=True,
            headers={},
            transaction="",
            network=requirements.network,
            settle_response=empty,
        )

    def _build_settlement_failure_response(
        self,
        failure: ProcessSettleResult,
        context: HTTPRequestContext | None,
    ) -> HTTPResponseInstructions:
        """Build HTTPResponseInstructions for settlement failure.

        Uses settlement_failed_response_body hook if configured, otherwise defaults to empty body.
        Merges settlement headers (including PAYMENT-RESPONSE) into the response.
        """
        settlement_headers = failure.headers
        if context and not context.method:
            context = dataclasses.replace(context, method=context.adapter.get_method())
        route_match = (
            self._get_route_config(context.path, context.method, context.decoded_path)
            if context
            else None
        )
        route_config = route_match[0] if route_match else None

        custom_body = None
        if route_config and route_config.settlement_failed_response_body:
            custom_body = route_config.settlement_failed_response_body(context, failure)

        content_type = custom_body.content_type if custom_body else "application/json"
        body = custom_body.body if custom_body else {}

        return HTTPResponseInstructions(
            status=402,
            headers={
                "Content-Type": content_type,
                **settlement_headers,
                "Cache-Control": PAYMENT_REQUIRED_CACHE_CONTROL,
            },
            body=body,
            is_html=content_type.startswith("text/html"),
        )

    def _validate_route_configuration(
        self,
        *,
        include_missing_scheme: bool = True,
        include_facilitator: bool = True,
    ) -> list[RouteValidationError]:
        """Validate all payment options have registered schemes and supported flows."""
        errors: list[RouteValidationError] = []

        for route in self._compiled_routes:
            pattern = f"{route.verb} {route.regex.pattern}"

            # Warn if wildcard routes are used with discovery extensions
            if (
                "*" in route.pattern
                and route.config.extensions
                and "bazaar" in route.config.extensions
            ):
                logger.warning(
                    'Route "%s %s": Wildcard (*) patterns with bazaar discovery extensions '
                    "will auto-generate parameter names (var1, var2, ...). "
                    "Consider using named parameters instead (e.g. /weather/:city) "
                    "for better discovery metadata.",
                    route.verb,
                    route.pattern,
                )

            # Get options as list
            options = route.config.accepts
            if isinstance(options, PaymentOption):
                options = [options]

            for option in options:
                getter = getattr(self._server, "get_registered_scheme", None)
                if not callable(getter):
                    continue
                scheme_server = getter(option.network, option.scheme)
                if scheme_server is None:
                    if include_missing_scheme:
                        errors.append(
                            RouteValidationError(
                                route_pattern=pattern,
                                scheme=option.scheme,
                                network=option.network,
                                reason="missing_scheme",
                                message=(
                                    f'Route "{pattern}": No scheme implementation registered '
                                    f'for "{option.scheme}" on network "{option.network}"'
                                ),
                            )
                        )
                    continue

                payment_flows = getattr(scheme_server, "payment_flows", None)
                if isinstance(payment_flows, Mapping):
                    extra = option.extra or {}
                    extra_atm = extra.get("assetTransferMethod")
                    atm = (
                        extra_atm
                        if isinstance(extra_atm, str)
                        else getattr(scheme_server, "default_asset_transfer_method", None)
                    )
                    if atm is not None and atm not in payment_flows:
                        supported = ", ".join(payment_flows)
                        errors.append(
                            RouteValidationError(
                                route_pattern=pattern,
                                scheme=option.scheme,
                                network=option.network,
                                reason="unsupported_asset_transfer_method",
                                message=(
                                    f'Route "{pattern}": [x402] Scheme "{scheme_server.scheme}" '
                                    f'does not support assetTransferMethod "{atm}". '
                                    f"Supported: {supported}."
                                ),
                            )
                        )
                        continue
                    try:
                        resolve_payment_flow(
                            scheme_server,
                            PaymentRequirements(
                                scheme=option.scheme,
                                network=option.network,
                                asset="",
                                amount="0",
                                pay_to="",
                                max_timeout_seconds=0,
                                extra=extra,
                            ),
                        )
                    except (ValueError, TypeError) as error:
                        errors.append(
                            RouteValidationError(
                                route_pattern=pattern,
                                scheme=option.scheme,
                                network=option.network,
                                reason="unsupported_payment_flow",
                                message=f'Route "{pattern}": {error}',
                            )
                        )

                if not include_facilitator:
                    continue

                supported_kind = self._server.get_supported_kind(2, option.network, option.scheme)
                if not supported_kind:
                    errors.append(
                        RouteValidationError(
                            route_pattern=pattern,
                            scheme=option.scheme,
                            network=option.network,
                            reason="missing_facilitator",
                            message=(
                                f'Route "{pattern}": Facilitator does not support scheme '
                                f'"{option.scheme}" on network "{option.network}"'
                            ),
                        )
                    )

        return errors

    @staticmethod
    def _parse_route_pattern(pattern: str) -> tuple[str, str, re.Pattern[str]]:
        """Parse route pattern into verb, raw path, and regex."""
        parts = pattern.split(None, 1)  # Split on whitespace

        if len(parts) == 2:
            verb = parts[0].upper()
            path = parts[1]
        else:
            verb = "*"
            path = pattern

        # A trailing "/*" must also match the bare prefix. _normalize_path strips
        # the trailing slash, so a request for "/api/premium/" arrives as
        # "/api/premium", which a literal "/.*?" suffix would not match even
        # though routers dispatch it to the protected handler.
        trailing_wildcard = path.endswith("/*")
        path_for_regex = path[:-2] if trailing_wildcard else path

        # Convert to regex
        regex_pattern = "^" + re.escape(path_for_regex)
        regex_pattern = regex_pattern.replace(r"\*", ".*?")  # Wildcards
        regex_pattern = re.sub(r"\\\[([^\]]+)\\\]", r"[^/]+", regex_pattern)  # [param]
        regex_pattern = re.sub(r":([a-zA-Z_]\w*)", r"[^/]+", regex_pattern)  # :param
        if trailing_wildcard:
            regex_pattern += r"(?:/.*?)?"
        regex_pattern += "$"

        # re.DOTALL: without it, "." (from a "*" wildcard) does not match a line
        # feed, so a request path whose wildcard tail contains a decoded LF fails
        # to match its own route, skipping payment verification and settlement.
        return verb, path, re.compile(regex_pattern, re.IGNORECASE | re.DOTALL)

    @staticmethod
    def _normalize_path(path: str) -> str:
        """Normalize path for matching.

        The input is expected to be the *escaped* request path, which is the
        same view HTTP routers use to split a request into segments.
        Percent-escapes are decoded one segment at a time and any separator they
        yield is re-escaped, so a decoded byte can never create a segment
        boundary that the router did not see.
        """
        path = path.split("?")[0].split("#")[0]

        segments = path.split("/")
        normalized_segments: list[str] = []
        for segment in segments:
            decoded = _path_unescape(segment)
            if decoded is None:
                # Malformed escape sequence: match on the raw segment rather than
                # silently widening it.
                normalized_segments.append(segment)
                continue
            decoded = decoded.replace("/", "%2F").replace("\\", "%5C")
            normalized_segments.append(decoded)
        path = "/".join(normalized_segments)

        path = re.sub(r"/+", "/", path)
        path = path.rstrip("/")

        return path or "/"

    @staticmethod
    def _normalize_decoded_path(path: str) -> str:
        """Normalize an already framework-decoded path. Does not decode
        percent-escapes, unlike ``_normalize_path``, since this input was
        already decoded once by the router.
        """
        path = path.split("?")[0].split("#")[0]
        path = re.sub(r"/+", "/", path)
        path = path.rstrip("/")

        return path or "/"

    def _generate_paywall_html(
        self,
        payment_required: PaymentRequired,
        config: PaywallConfig | None,
        custom_html: str | None,
    ) -> str:
        """Generate HTML paywall for browser requests."""
        if custom_html:
            return custom_html

        if self._paywall_provider:
            return self._paywall_provider.generate_html(payment_required, config)

        # Auto-select template based on network
        template = self._select_paywall_template(payment_required)
        if template:
            return self._inject_paywall_config(template, payment_required, config)

        # Fallback: Basic HTML (only if templates not available)
        return self._generate_fallback_html(payment_required, config)

    def _select_paywall_template(self, payment_required: PaymentRequired) -> str | None:
        """Select appropriate paywall template based on network.

        Returns EVM template for eip155:* networks, SVM template for solana:* networks.
        """
        # Determine network from first requirement
        network = ""
        if payment_required.accepts:
            first = payment_required.accepts[0]
            network = getattr(first, "network", "")

        # Try to load appropriate template
        try:
            if network.startswith("solana:"):
                from .paywall.svm_paywall_template import SVM_PAYWALL_TEMPLATE

                return SVM_PAYWALL_TEMPLATE
            else:
                from .paywall.evm_paywall_template import EVM_PAYWALL_TEMPLATE

                return EVM_PAYWALL_TEMPLATE
        except ImportError:
            return None

    def _inject_paywall_config(
        self,
        template: str,
        payment_required: PaymentRequired,
        config: PaywallConfig | None,
    ) -> str:
        """Inject configuration into paywall template (like Go)."""
        display_amount = self._get_display_amount(payment_required)
        app_name = config.app_name if config and config.app_name else ""
        app_logo = config.app_logo if config and config.app_logo else ""
        testnet = config.testnet if config else True
        current_url = config.current_url if config and config.current_url else ""

        # Use resource URL as currentUrl if not explicitly configured
        if not current_url and payment_required.resource:
            current_url = payment_required.resource.url or ""

        payment_data = payment_required.model_dump(by_alias=True, exclude_none=True)

        x402_config = {
            "paymentRequired": payment_data,
            "appName": app_name,
            "appLogo": app_logo,
            "amount": display_amount,
            "testnet": testnet,
            "displayAmount": round(display_amount, 2),
            "currentUrl": current_url,
        }
        if config and config.faucet_urls:
            x402_config["faucetUrls"] = config.faucet_urls
        if config and config.rpc_urls:
            x402_config["rpcUrls"] = config.rpc_urls
        config_script = (
            f"<script>\n    window.x402 = {htmlsafe_json_dumps(x402_config)};\n</script>"
        )

        return template.replace("</head>", config_script + "\n</head>", 1)

    def _generate_fallback_html(
        self,
        payment_required: PaymentRequired,
        config: PaywallConfig | None,
    ) -> str:
        """Generate fallback HTML when templates not available."""
        display_amount = self._get_display_amount(payment_required)
        resource_desc = ""
        if payment_required.resource:
            resource_desc = payment_required.resource.description or payment_required.resource.url

        app_logo = ""
        app_name = ""
        if config:
            if config.app_logo:
                app_logo = f'<img src="{html.escape(config.app_logo)}" alt="{html.escape(config.app_name or "")}" style="max-width: 200px;">'
            app_name = config.app_name or ""

        payment_data = payment_required.model_dump_json(by_alias=True, exclude_none=True)

        title = f"{html.escape(app_name)} - Payment Required" if app_name else "Payment Required"

        return f"""<!DOCTYPE html>
<html>
<head>
    <title>{title}</title>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="max-width: 600px; margin: 50px auto; padding: 20px; font-family: system-ui;">
    {app_logo}
    <h1>{title}</h1>
    <p><strong>Resource:</strong> {html.escape(resource_desc)}</p>
    <p><strong>Amount:</strong> ${display_amount:.2f} USDC</p>
    <div id="payment-widget" data-requirements='{html.escape(payment_data)}'>
        <p style="padding: 1rem; background: #fef3c7;">
            Payment widget not available. Use an x402-compatible client.
        </p>
    </div>
</body>
</html>"""

    @staticmethod
    def _get_display_amount(payment_required: PaymentRequired) -> float:
        """Extract display amount from requirements."""
        if payment_required.accepts:
            first = payment_required.accepts[0]
            if hasattr(first, "amount") and first.amount:
                try:
                    return float(first.amount) / 1_000_000  # USDC 6 decimals
                except (ValueError, TypeError):
                    pass
        return 0.0
