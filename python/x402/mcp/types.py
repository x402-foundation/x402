"""Type definitions for MCP transport integration."""

from collections.abc import Awaitable, Callable
from typing import Any, Optional

from ..schemas import PaymentPayload, PaymentRequirements, SettleResponse
from ..schemas.base import Price

# Protocol constants for MCP x402 payment integration.
MCP_PAYMENT_REQUIRED_CODE = 402
MCP_PAYMENT_META_KEY = "x402/payment"
MCP_PAYMENT_RESPONSE_META_KEY = "x402/payment-response"


class ResourceInfo:
    """Resource metadata for payment required responses."""

    def __init__(
        self,
        url: str,
        description: str | None = None,
        mime_type: str | None = None,
        service_name: str | None = None,
        tags: list[str] | None = None,
        icon_url: str | None = None,
    ):
        """Initialize resource info.

        Args:
            url: Resource URL
            description: Optional description
            mime_type: Optional MIME type
            service_name: Optional human-readable service name for bazaar discovery
            tags: Optional topical tags for bazaar discovery search
            icon_url: Optional absolute http(s) URL to a service icon
        """
        self.url = url
        self.description = description
        self.mime_type = mime_type
        self.service_name = service_name
        self.tags = tags
        self.icon_url = icon_url


class PaymentRequiredContext:
    """Context provided to payment required hooks."""

    def __init__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        payment_required: Any,  # PaymentRequired
    ):
        """Initialize payment required context.

        Args:
            tool_name: Name of the tool
            arguments: Tool arguments
            payment_required: Payment required response
        """
        self.tool_name = tool_name
        self.arguments = arguments
        self.payment_required = payment_required


class PaymentRequiredHookResult:
    """Result from payment required hook."""

    def __init__(
        self,
        payment: PaymentPayload | None = None,
        abort: bool = False,
    ):
        """Initialize hook result.

        Args:
            payment: Optional payment payload to use
            abort: Whether to abort the payment flow
        """
        self.payment = payment
        self.abort = abort


# Sync hook type aliases
SyncPaymentRequiredHook = Callable[[PaymentRequiredContext], PaymentRequiredHookResult]
SyncBeforePaymentHook = Callable[[PaymentRequiredContext], None]
SyncAfterPaymentHook = Callable[["AfterPaymentContext"], None]  # type: ignore


class AfterPaymentContext:
    """Context provided to after payment hooks."""

    def __init__(
        self,
        tool_name: str,
        payment_payload: PaymentPayload,
        result: "MCPToolResult",  # type: ignore
        settle_response: SettleResponse | None = None,
    ):
        """Initialize after payment context.

        Args:
            tool_name: Name of the tool
            payment_payload: Payment payload that was used
            result: Tool result
            settle_response: Successful receipt after core response processing, if available
        """
        self.tool_name = tool_name
        self.payment_payload = payment_payload
        self.result = result
        self.settle_response = settle_response


class MCPToolContext:
    """Context provided to tool handlers."""

    def __init__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        meta: dict[str, Any] | None = None,
        payer: str | None = None,
    ):
        """Initialize tool context.

        Args:
            tool_name: Name of the tool
            arguments: Tool arguments
            meta: Optional metadata
            payer: Payer reported by the facilitator: from the verify response, or from the
                before-handler settlement for flows that settle before the handler.
                None if not reported.
        """
        self.tool_name = tool_name
        self.arguments = arguments
        self.meta = meta or {}
        self.payer = payer


class MCPToolResult:
    """Result from an MCP tool call."""

    def __init__(
        self,
        content: list[dict[str, Any]],
        is_error: bool = False,
        meta: dict[str, Any] | None = None,
        structured_content: dict[str, Any] | None = None,
    ):
        """Initialize tool result.

        Args:
            content: Content items
            is_error: Whether this is an error result
            meta: Optional metadata
            structured_content: Optional structured content
        """
        self.content = content
        self.is_error = is_error
        self.meta = meta or {}
        self.structured_content = structured_content


class MCPToolCallResult:
    """Result from a tool call with payment metadata."""

    def __init__(
        self,
        content: list[dict[str, Any]],
        is_error: bool = False,
        payment_response: SettleResponse | None = None,
        payment_made: bool = False,
        raw_result: MCPToolResult | None = None,
        structured_content: dict[str, Any] | None = None,
    ):
        """Initialize tool call result.

        Args:
            content: Content items
            is_error: Whether this is an error result
            payment_response: Successful settlement response, if available
            payment_made: Whether a payment payload was submitted, including failed
                or pending settlement; this alone does not confirm settlement
            raw_result: Original tool result, including failed settlement details
            structured_content: Structured tool output, when the MCP result has it
        """
        self.content = content
        self.is_error = is_error
        self.payment_response = payment_response
        self.payment_made = payment_made
        self.raw_result = raw_result
        self.structured_content = structured_content


class PaymentResponseError(Exception):
    """Receipt validation failed after a tool returned.

    ``result`` keeps the tool output. Retrying is unsafe because payment may already have settled.
    """

    def __init__(self, message: str, result: Any):
        super().__init__(message)
        self.result = result


class SyncPaymentWrapperConfig:
    """Configuration for payment wrapper."""

    def __init__(
        self,
        accepts: list[PaymentRequirements],
        resource: ResourceInfo | None = None,
        hooks: Optional["SyncPaymentWrapperHooks"] = None,  # type: ignore
        extensions: dict[str, Any] | None = None,
    ):
        """Initialize payment wrapper config.

        Args:
            accepts: List of payment requirements
            resource: Optional resource info
            hooks: Optional server-side hooks
            extensions: Optional x402 extensions to include in PaymentRequired responses.
                Use this to attach Bazaar discovery metadata so facilitators can index
                the tool. Example: ``declare_mcp_discovery_extension(config)``
        """
        if not accepts:
            raise ValueError("accepts must have at least one payment requirement")
        self.accepts = accepts
        self.resource = resource
        self.hooks = hooks
        self.extensions = extensions


class ServerHookContext:
    """Context provided to server-side hooks."""

    def __init__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        payment_requirements: PaymentRequirements,
        payment_payload: PaymentPayload,
        payer: str | None = None,
    ):
        """Initialize server hook context.

        Args:
            tool_name: Name of the tool
            arguments: Tool arguments
            payment_requirements: Payment requirements
            payment_payload: Payment payload
            payer: Payer reported by the facilitator: from the verify response, or from the
                before-handler settlement for flows that settle before the handler.
                None if not reported.
        """
        self.tool_name = tool_name
        self.arguments = arguments
        self.payment_requirements = payment_requirements
        self.payment_payload = payment_payload
        self.payer = payer


class AfterExecutionContext(ServerHookContext):
    """Context provided to after execution hooks."""

    def __init__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        payment_requirements: PaymentRequirements,
        payment_payload: PaymentPayload,
        result: MCPToolResult,
        payer: str | None = None,
    ):
        """Initialize after execution context.

        Args:
            tool_name: Name of the tool
            arguments: Tool arguments
            payment_requirements: Payment requirements
            payment_payload: Payment payload
            result: Tool result
            payer: Payer reported by the facilitator, or None if not reported
        """
        super().__init__(tool_name, arguments, payment_requirements, payment_payload, payer)
        self.result = result


class SettlementContext(ServerHookContext):
    """Context provided to after settlement hooks."""

    def __init__(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        payment_requirements: PaymentRequirements,
        payment_payload: PaymentPayload,
        settlement: SettleResponse,
        payer: str | None = None,
    ):
        """Initialize settlement context.

        Args:
            tool_name: Name of the tool
            arguments: Tool arguments
            payment_requirements: Payment requirements
            payment_payload: Payment payload
            settlement: Settlement response
            payer: Payer reported by the facilitator, or None if not reported
        """
        super().__init__(tool_name, arguments, payment_requirements, payment_payload, payer)
        self.settlement = settlement


class SyncPaymentWrapperHooks:
    """Server-side hooks for payment wrapper."""

    def __init__(
        self,
        on_before_execution: Callable[[ServerHookContext], bool] | None = None,
        on_after_execution: Callable[[AfterExecutionContext], None] | None = None,
        on_after_settlement: Callable[[SettlementContext], None] | None = None,
    ):
        """Initialize payment wrapper hooks.

        Args:
            on_before_execution: Hook called before execution (can abort)
            on_after_execution: Hook called after execution
            on_after_settlement: Hook called after settlement
        """
        self.on_before_execution = on_before_execution
        self.on_after_execution = on_after_execution
        self.on_after_settlement = on_after_settlement


# Sync server hook type aliases
SyncBeforeExecutionHook = Callable[[ServerHookContext], bool]
SyncAfterExecutionHook = Callable[[AfterExecutionContext], None]
SyncAfterSettlementHook = Callable[[SettlementContext], None]

# Async-capable server hooks (for use in async wrappers; callables may return awaitables)
AsyncBeforeExecutionHook = Callable[[ServerHookContext], bool | Awaitable[bool]]
AsyncAfterExecutionHook = Callable[[AfterExecutionContext], None | Awaitable[None]]
AsyncAfterSettlementHook = Callable[[SettlementContext], None | Awaitable[None]]


class PaymentWrapperHooks:
    """Server-side hooks for payment wrapper (supports sync or async hooks)."""

    def __init__(
        self,
        on_before_execution: AsyncBeforeExecutionHook | None = None,
        on_after_execution: AsyncAfterExecutionHook | None = None,
        on_after_settlement: AsyncAfterSettlementHook | None = None,
    ):
        """Initialize payment wrapper hooks.

        Args:
            on_before_execution: Hook called before execution (can abort). May be sync or async.
            on_after_execution: Hook called after execution. May be sync or async.
            on_after_settlement: Hook called after settlement. May be sync or async.
        """
        self.on_before_execution = on_before_execution
        self.on_after_execution = on_after_execution
        self.on_after_settlement = on_after_settlement


# ============================================================================
# Dynamic Pricing Types
# ============================================================================

DynamicPayTo = Callable[[MCPToolContext], str]
"""Function type that resolves a payTo address dynamically based on tool call context."""

DynamicPrice = Callable[[MCPToolContext], Price]
"""Function type that resolves a price dynamically based on tool call context."""


class PaymentRequiredError(Exception):
    """Error indicating payment is required.

    ``result`` carries the paid tool result when a submitted retry is refused.
    """

    def __init__(
        self,
        message: str,
        payment_required: Any | None = None,  # PaymentRequired
        result: Any | None = None,  # MCPToolCallResult
    ):
        """Initialize payment required error.

        Args:
            message: Error message
            payment_required: Optional payment required response
            result: Tool result of an already submitted payment, if any
        """
        super().__init__(message)
        self.code = MCP_PAYMENT_REQUIRED_CODE
        self.payment_required = payment_required
        self.result = result
