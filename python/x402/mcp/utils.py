"""Utility functions for MCP payment handling."""

import json
import re
from datetime import timedelta
from typing import Any

from ..schemas import (
    PaymentPayload,
    PaymentRequired,
    PaymentRequiredV1,
    PaymentRequirements,
    SettleResponse,
    parse_payment_required,
)
from .constants import (
    DEFAULT_ACCEPT_TIMEOUT_SECONDS,
    DEFAULT_MAX_REQUEST_TIMEOUT_SECONDS,
    DEFAULT_PROBE_TIMEOUT_SECONDS,
    MAX_READ_TIMEOUT_SECONDS,
)
from .types import (
    MCP_PAYMENT_META_KEY,
    MCP_PAYMENT_REQUIRED_CODE,
    MCP_PAYMENT_RESPONSE_META_KEY,
    MCPToolResult,
    PaymentRequiredError,
)


def resolve_max_request_timeout_seconds(value: int | None) -> int:
    if value is None:
        return DEFAULT_MAX_REQUEST_TIMEOUT_SECONDS
    if not isinstance(value, int) or value <= 0:
        raise ValueError(f"max_request_timeout_seconds must be a positive int, got {value!r}")
    return value


def effective_accept_timeout_seconds(max_timeout_seconds: int | None) -> int:
    if max_timeout_seconds is not None and max_timeout_seconds > 0:
        return max_timeout_seconds
    return DEFAULT_ACCEPT_TIMEOUT_SECONDS


def _clamp_read_timeout_seconds(seconds: int) -> int:
    return min(seconds, MAX_READ_TIMEOUT_SECONDS)


def probe_read_timeout_seconds(
    override: timedelta | None,
    max_request_timeout_seconds: int,
) -> timedelta:
    if override is not None:
        return override
    seconds = _clamp_read_timeout_seconds(
        min(DEFAULT_PROBE_TIMEOUT_SECONDS, max_request_timeout_seconds)
    )
    return timedelta(seconds=seconds)


def paid_read_timeout_seconds(
    override: timedelta | None,
    max_timeout_seconds: int | None,
    max_request_timeout_seconds: int,
) -> timedelta:
    if override is not None:
        return override
    accept_seconds = effective_accept_timeout_seconds(max_timeout_seconds)
    seconds = _clamp_read_timeout_seconds(min(accept_seconds, max_request_timeout_seconds))
    return timedelta(seconds=seconds)


def extract_payment_from_meta(params: dict[str, Any]) -> PaymentPayload | None:
    """Extract payment payload from MCP request _meta field.

    Args:
        params: Request parameters with _meta field

    Returns:
        Payment payload if found, None otherwise
    """
    meta = params.get("_meta")
    if not isinstance(meta, dict):
        return None

    payment_data = meta.get(MCP_PAYMENT_META_KEY)
    if payment_data is None:
        return None

    try:
        if isinstance(payment_data, PaymentPayload):
            return payment_data
        if isinstance(payment_data, dict):
            return PaymentPayload(**payment_data)
        if isinstance(payment_data, str):
            data = json.loads(payment_data)
            return PaymentPayload(**data)
        return None
    except (TypeError, ValueError, KeyError):
        return None


def post_enrichment_accepts(payment_required: Any, fallback: list) -> list:
    """Use enriched 402 accepts when they are a real list (not a Mock)."""
    enriched = getattr(payment_required, "accepts", None)
    return enriched if isinstance(enriched, list) else fallback


def validate_payment_wrapper_accepts(resource_server: Any, accepts: list) -> None:
    """Raise if a wrapper accept is unregistered or has an unsupported payment flow.

    Skips resolution when the registered scheme has no real ``payment_flows``
    table (test doubles / MagicMock).
    """
    from collections.abc import Mapping

    from ..payment_flow import resolve_payment_flow

    getter = getattr(resource_server, "get_registered_scheme", None)
    if not callable(getter):
        return
    for requirement in accepts:
        scheme_server = getter(requirement.network, requirement.scheme)
        if scheme_server is None:
            raise ValueError(
                f'[x402] No scheme implementation registered for "{requirement.scheme}" '
                f'on network "{requirement.network}"'
            )
        flows = getattr(scheme_server, "payment_flows", None)
        if not isinstance(flows, Mapping):
            continue
        resolve_payment_flow(scheme_server, requirement)


def attach_payment_to_meta(params: dict[str, Any], payload: PaymentPayload) -> dict[str, Any]:
    """Attach payment payload to request params.

    Args:
        params: Request parameters
        payload: Payment payload to attach

    Returns:
        New params dict with payment in _meta
    """
    result = params.copy()
    meta = result.get("_meta", {}).copy() if isinstance(result.get("_meta"), dict) else {}
    # exclude_none mirrors the HTTP encoder (encode_payment_signature_header uses
    # model_dump_json(by_alias=True, exclude_none=True)). Without it, optional fields
    # serialize as explicit nulls (for example resource.mimeType: null). Strict
    # facilitators and proxies that re-marshal this payload into a PAYMENT-SIGNATURE
    # header reject those payloads as 'paymentPayload is invalid'.
    meta[MCP_PAYMENT_META_KEY] = (
        payload.model_dump(by_alias=True, exclude_none=True)
        if hasattr(payload, "model_dump")
        else payload
    )
    result["_meta"] = meta
    return result


def extract_payment_response_from_meta(
    result: MCPToolResult,
) -> SettleResponse | None:
    """Extract settlement response from MCP result _meta.

    Args:
        result: Tool result with _meta field

    Returns:
        Settlement response if found, None otherwise
    """
    if not result.meta:
        return None

    response_data = result.meta.get(MCP_PAYMENT_RESPONSE_META_KEY)
    if response_data is None:
        return None

    try:
        if isinstance(response_data, SettleResponse):
            return response_data
        if isinstance(response_data, dict):
            return SettleResponse(**response_data)
        if isinstance(response_data, str):
            data = json.loads(response_data)
            return SettleResponse(**data)
        return None
    except (TypeError, ValueError, KeyError):
        return None


def metered_payment_requirements(
    requirements: PaymentRequirements, amount: str | int
) -> PaymentRequirements:
    """Normalize an atomic amount within the verified payment ceiling."""
    if type(amount) is int and amount >= 0:
        amount = str(amount)
    for value in (amount, requirements.amount):
        if not isinstance(value, str) or not value.isascii() or not value.isdigit():
            raise ValueError("Settlement amount must be an ASCII decimal string")
    if int(amount) > int(requirements.amount):
        raise ValueError("Settlement amount exceeds the verified ceiling")
    return requirements.model_copy(deep=True, update={"amount": amount})


def extract_payment_response_from_result(result: MCPToolResult) -> SettleResponse | None:
    """Read a success receipt from metadata, or a failed receipt from the error body.

    Hooks still receive the failure so an uncertain payment is not submitted again.
    """
    response = extract_payment_response_from_meta(result)
    if response is not None or not result.is_error:
        return response
    candidates = [result.structured_content]
    for item in result.content:
        text = item.get("text") if isinstance(item, dict) else getattr(item, "text", None)
        if not isinstance(text, str):
            continue
        try:
            candidates.append(json.loads(text))
        except ValueError:
            continue
    for data in candidates:
        if not isinstance(data, dict):
            continue
        response = extract_payment_response_from_meta(MCPToolResult(content=[], meta=data))
        # An error body is only a failure-recovery envelope, not a success receipt.
        if response is not None and not response.success:
            return response
    return None


def attach_payment_response_to_meta(
    result: MCPToolResult, response: SettleResponse
) -> MCPToolResult:
    """Attach settlement response to result.

    Args:
        result: Tool result
        response: Settlement response to attach

    Returns:
        New MCPToolResult with response in _meta (does not mutate the original)
    """
    new_meta = result.meta.copy() if result.meta else {}
    new_meta[MCP_PAYMENT_RESPONSE_META_KEY] = (
        response.model_dump(by_alias=True) if hasattr(response, "model_dump") else response
    )
    return MCPToolResult(
        content=result.content,
        is_error=result.is_error,
        meta=new_meta,
        structured_content=result.structured_content,
    )


def attach_failure_path_receipt(result: MCPToolResult, response: SettleResponse) -> MCPToolResult:
    """Preserve recovery receipts without advertising a failed cancel as paid."""
    if response.success:
        return attach_payment_response_to_meta(result, response)
    error_data = dict(result.structured_content or {})
    error_data[MCP_PAYMENT_RESPONSE_META_KEY] = response.model_dump(
        by_alias=True, exclude_none=True
    )
    return MCPToolResult(
        content=[*result.content, {"type": "text", "text": json.dumps(error_data)}],
        is_error=True,
        meta={
            key: value
            for key, value in (result.meta or {}).items()
            if key != MCP_PAYMENT_RESPONSE_META_KEY
        },
        structured_content=error_data,
    )


class PaymentRequiredMismatchError(ValueError):
    """structuredContent and content text both look like PaymentRequired but disagree.

    Auto-payment must not sign one representation while a hook, log, or UI reads the other.
    Callers fail closed before hooks or signing, including when auto-pay is off, so the
    tool error is not returned as a payable result. ``mcp_result`` keeps that probe or
    paid output when a caller attaches it.
    """

    def __init__(self, message: str, mcp_result: Any = None, observer_error: BaseException | None = None):
        super().__init__(message)
        self.mcp_result = mcp_result
        self.observer_error = observer_error


def extract_payment_required_from_result(
    result: MCPToolResult,
) -> PaymentRequired | PaymentRequiredV1 | None:
    """Extract PaymentRequired from tool result (dual format, x402 v1 and v2).

    Prefers structuredContent, then payment-required objects in content (including
    items after ``content[0]`` and FastMCP-wrapped error text). Every representation
    must encode the same terms. A disagreement raises PaymentRequiredMismatchError
    before hooks or signing, even when auto-pay is off, so callers do not treat
    ambiguous terms as a payable result.

    Comparison uses the parsed model dump, not raw JSON, so key order and
    ``x402Version`` / ``x402_version`` casing do not false-alarm. A reordered
    ``accepts`` list, or ``payTo`` that differs only by checksum vs lowercase,
    is a mismatch and fails closed.

    Raises:
        PaymentRequiredMismatchError: structuredContent and content text, or two
            content items, both parse as payment-required objects but do not encode
            the same terms.
    """
    if not result.is_error:
        return None

    candidates: list[Any] = []
    if isinstance(result.structured_content, dict):
        structured = _extract_payment_required_from_object(result.structured_content)
        if structured is not None:
            candidates.append(structured)

    candidates.extend(_payment_required_objects_from_content_items(result.content))
    for other in candidates[1:]:
        if not _payment_required_agree(candidates[0], other):
            raise PaymentRequiredMismatchError(
                "mcp payment required: payment objects disagree"
            )
    return candidates[0] if candidates else None


def _content_item_text(item: Any) -> str | None:
    """Text from an MCP content item (dict or SDK object)."""
    if isinstance(item, dict):
        if item.get("type") not in (None, "text"):
            return None
        text = item.get("text")
    else:
        if getattr(item, "type", None) not in (None, "text"):
            return None
        text = getattr(item, "text", None)
    return text if isinstance(text, str) and text else None


def _try_parse_payment_json(text: str) -> dict[str, Any] | None:
    """Parse payment-required JSON, including FastMCP-wrapped error text.

    FastMCP wraps tool errors as ``Error executing tool name: {json}``. A raw
    ``json.loads`` misses that form, so a later content item can disagree with
    structuredContent without the caller noticing.
    """
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict) and "accepts" in parsed:
            return parsed
    except (json.JSONDecodeError, TypeError):
        pass

    match = re.search(r'\{.*"accepts"\s*:\s*\[.*\].*\}', text, re.DOTALL)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(0))
    except (json.JSONDecodeError, TypeError):
        return None
    if isinstance(parsed, dict) and "accepts" in parsed:
        return parsed
    return None


def _payment_required_from_content_items(content: Any) -> Any:
    """First payment-required object found in any content item, not only [0]."""
    objects = _payment_required_objects_from_content_items(content)
    return objects[0] if objects else None


def _payment_required_objects_from_content_items(content: Any) -> list[Any]:
    """Every payment-required object in content, so disagreeing items fail closed."""
    if not content:
        return []
    found: list[Any] = []
    for item in content:
        text = _content_item_text(item)
        if not text:
            continue
        parsed = _try_parse_payment_json(text)
        if not parsed:
            continue
        extracted = _extract_payment_required_from_object(parsed)
        if extracted is not None:
            found.append(extracted)
    return found


def _payment_required_agree(left: Any, right: Any) -> bool:
    """True when both parsed objects dump to the same JSON terms."""
    try:
        left_dump = left.model_dump(by_alias=True, exclude_none=True)
        right_dump = right.model_dump(by_alias=True, exclude_none=True)
    except AttributeError:
        return left == right
    return json.dumps(left_dump, sort_keys=True, default=str) == json.dumps(
        right_dump, sort_keys=True, default=str
    )


def _extract_payment_required_from_object(
    obj: dict[str, Any],
) -> PaymentRequired | PaymentRequiredV1 | None:
    """Extract PaymentRequired from object (version-aware).

    Dispatches on the declared ``x402Version`` so a v1 server (x402Version=1,
    ``maxAmountRequired``, legacy network names) parses as ``PaymentRequiredV1`` and a
    v2 server as ``PaymentRequired``. Hardcoding v2 here previously caused v1
    payment-required responses to be silently dropped (payment never attempted).

    Args:
        obj: Object to extract from

    Returns:
        PaymentRequired / PaymentRequiredV1 if valid, None otherwise
    """
    if "x402Version" not in obj and "x402_version" not in obj:
        return None

    accepts = obj.get("accepts")
    if not isinstance(accepts, list) or len(accepts) == 0:
        return None

    # parse_payment_required reads the wire field name ("x402Version"); normalize a
    # snake_case key onto it, defaulting to v2 when the version is absent.
    version = obj.get("x402Version", obj.get("x402_version"))
    data = {k: v for k, v in obj.items() if k != "x402_version"}
    data["x402Version"] = version if version is not None else 2
    try:
        return parse_payment_required(data)
    except (TypeError, ValueError, KeyError):
        return None


def create_tool_resource_url(tool_name: str, custom_url: str | None = None) -> str:
    """Create a resource URL for an MCP tool.

    Args:
        tool_name: Name of the tool
        custom_url: Optional custom URL

    Returns:
        Resource URL
    """
    if custom_url:
        return custom_url
    return f"mcp://tool/{tool_name}"


def build_tool_resource_info(
    tool_name: str,
    config_resource: Any | None,
) -> Any:
    """Build ResourceInfo for an MCP tool from wrapper config.

    Args:
        tool_name: Name of the MCP tool
        config_resource: Optional MCP wrapper resource metadata

    Returns:
        Schema ResourceInfo for PaymentRequired / matching
    """
    from ..schemas import ResourceInfo as SchemaResourceInfo

    resource_info = SchemaResourceInfo(
        url=create_tool_resource_url(tool_name, config_resource.url if config_resource else None),
        description=(config_resource.description if config_resource else f"Tool: {tool_name}"),
        mime_type=(config_resource.mime_type if config_resource else "application/json"),
    )
    if config_resource is not None:
        if config_resource.service_name is not None:
            resource_info.service_name = config_resource.service_name
        if config_resource.tags is not None:
            resource_info.tags = config_resource.tags
        if config_resource.icon_url is not None:
            resource_info.icon_url = config_resource.icon_url
    return resource_info


def is_object(value: Any) -> bool:
    """Type guard to check if a value is a non-null object (dict).

    Args:
        value: The value to check

    Returns:
        True if value is a dict, False otherwise
    """
    return isinstance(value, dict)


def create_payment_required_error(
    payment_required: PaymentRequired,
    message: str | None = None,
) -> PaymentRequiredError:
    """Create a PaymentRequiredError with the given message and payment required data.

    Args:
        payment_required: The payment required response
        message: Optional custom error message (defaults to "Payment required")

    Returns:
        PaymentRequiredError instance

    Example:
        ```python
        from x402.mcp import create_payment_required_error

        error = create_payment_required_error(payment_required, "Payment required")
        raise error
        ```
    """
    from .types import PaymentRequiredError

    return PaymentRequiredError(
        message or "Payment required",
        payment_required=payment_required,
    )


def extract_payment_required_from_error(error: Any) -> PaymentRequired | PaymentRequiredV1 | None:
    """Extract PaymentRequired from an MCP JSON-RPC error.

    This function checks if the error is a 402 payment required error and extracts
    the PaymentRequired data from the error's data field.

    Args:
        error: The error object from a JSON-RPC response

    Returns:
        PaymentRequired if this is a 402 error, None otherwise

    Example:
        ```python
        from x402.mcp import extract_payment_required_from_error

        try:
            result = client.call_tool("tool", {})
        except Exception as err:
            pr = extract_payment_required_from_error(err)
            if pr:
                # Handle payment required
                pass
        ```
    """
    if not is_object(error):
        return None

    code = error.get("code")
    if code != MCP_PAYMENT_REQUIRED_CODE:
        return None

    data = error.get("data")
    if not is_object(data):
        return None

    # Normalize camelCase to snake_case for Pydantic
    normalized_data = {("x402_version" if k == "x402Version" else k): v for k, v in data.items()}
    return _extract_payment_required_from_object(normalized_data)


def convert_mcp_result(mcp_result: Any) -> "MCPToolResult":
    """Convert an MCP SDK result to our MCPToolResult format.

    This shared helper is used by both the sync and async clients to avoid
    duplicating the attribute-extraction logic.

    Args:
        mcp_result: Raw MCP SDK result object

    Returns:
        MCPToolResult
    """
    content = getattr(mcp_result, "content", [])
    if not isinstance(content, list):
        content = []

    # Extract is_error (handle both camelCase and snake_case)
    is_error = getattr(mcp_result, "isError", None)
    if is_error is None:
        is_error = getattr(mcp_result, "is_error", False)

    meta = getattr(mcp_result, "meta", None)
    if not isinstance(meta, dict):
        meta = getattr(mcp_result, "_meta", {})
    if not isinstance(meta, dict):
        meta = {}

    structured_content = getattr(mcp_result, "structuredContent", None)
    if structured_content is None:
        structured_content = getattr(mcp_result, "structured_content", None)

    return MCPToolResult(
        content=content,
        is_error=is_error,
        meta=meta,
        structured_content=structured_content,
    )


def build_x402_client_config(
    config_or_schemes: Any,
) -> Any:
    """Build ``x402ClientConfig`` from a config dict, scheme list, or existing config.

    Accepts:
    - ``x402ClientConfig`` (returned as-is)
    - ``dict`` with ``schemes`` plus optional ``policies``, ``spend_controls``,
      ``payment_requirements_selector``
    - ``list`` of scheme registration dicts (``network``, ``client``, optional ``x402_version``)
    """
    from ..client_base import SchemeRegistration, x402ClientConfig

    if isinstance(config_or_schemes, x402ClientConfig):
        return config_or_schemes

    if isinstance(config_or_schemes, list):
        schemes_raw = config_or_schemes
        policies = None
        spend_controls = None
        payment_requirements_selector = None
    elif isinstance(config_or_schemes, dict):
        schemes_raw = config_or_schemes.get("schemes", [])
        policies = config_or_schemes.get("policies")
        spend_controls = config_or_schemes.get("spend_controls")
        payment_requirements_selector = config_or_schemes.get("payment_requirements_selector")
    else:
        raise TypeError(
            "Expected x402ClientConfig, dict with 'schemes', or list of scheme registrations"
        )

    schemes = [
        SchemeRegistration(
            network=scheme["network"],
            client=scheme["client"],
            x402_version=scheme.get("x402_version", 2),
        )
        for scheme in schemes_raw
    ]

    return x402ClientConfig(
        schemes=schemes,
        policies=policies,
        spend_controls=spend_controls,
        payment_requirements_selector=payment_requirements_selector,
    )


def is_payment_required_error(error: Exception) -> bool:
    """Check if an error is a PaymentRequiredError.

    Args:
        error: The error to check

    Returns:
        True if the error is a PaymentRequiredError
    """
    from .types import PaymentRequiredError

    return isinstance(error, PaymentRequiredError)
