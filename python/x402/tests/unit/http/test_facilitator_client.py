"""Unit tests for x402.http.facilitator_client."""

from __future__ import annotations

import base64
import json
from types import MappingProxyType
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from x402.http.extension_responses import EXTENSION_RESPONSES_HEADER
from x402.http.facilitator_client import (
    HTTPFacilitatorClient,
    HTTPFacilitatorClientSync,
)
from x402.http.facilitator_client_base import (
    CreateHeadersAuthProvider,
    FacilitatorConfig,
    FacilitatorResponseError,
)
from x402.http.utils import MAX_CONTROL_PLANE_RESPONSE_BYTES, ResponseBodyTooLargeError
from x402.schemas import PaymentPayload, PaymentRequirements, SettleError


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


def _encode_extension_responses(payload: dict) -> str:
    return base64.b64encode(json.dumps(payload).encode("utf-8")).decode("utf-8")


def _make_http_response(
    status_code: int,
    json_data: dict | None = None,
    text: str | None = None,
    headers: dict[str, str] | None = None,
    content: bytes | None = None,
) -> httpx.Response:
    if content is None:
        if json_data is not None:
            content = json.dumps(json_data).encode("utf-8")
        elif text is not None:
            content = text.encode("utf-8")
        else:
            content = b""
    return httpx.Response(status_code, content=content, headers=headers or {})


def _async_http_client(response: httpx.Response) -> MagicMock:
    http_client = MagicMock()
    http_client.send = AsyncMock(return_value=response)
    return http_client


def _sync_http_client(response: httpx.Response) -> MagicMock:
    http_client = MagicMock()
    http_client.send.return_value = response
    return http_client


def _make_settle_response() -> dict:
    return {
        "success": True,
        "transaction": "0xabc",
        "network": "eip155:8453",
        "payer": "0x1234567890123456789012345678901234567890",
    }


@pytest.mark.asyncio
async def test_async_verify_sets_extension_responses_from_header():
    """Verify should populate extension_responses without touching extensions."""
    header_payload = {"bazaar": {"status": "processing"}}
    response = _make_http_response(
        200,
        {"isValid": True, "payer": "0xpayer"},
        headers={EXTENSION_RESPONSES_HEADER: _encode_extension_responses(header_payload)},
    )

    client = HTTPFacilitatorClient(
        FacilitatorConfig(url="https://facilitator.test", http_client=_async_http_client(response))
    )

    result = await client.verify(make_v2_payload(), make_payment_requirements())

    assert result.extension_responses == header_payload
    assert result.extensions is None


@pytest.mark.asyncio
async def test_async_settle_keeps_body_extensions_independent_from_sidechannel():
    """Body extensions and header extension_responses must remain separate."""
    body_extensions = {"terms": {"info": {"format": "uri"}}}
    header_payload = {"bazaar": {"status": "success"}}
    response = _make_http_response(
        200,
        {
            **_make_settle_response(),
            "extensions": body_extensions,
        },
        headers={EXTENSION_RESPONSES_HEADER: _encode_extension_responses(header_payload)},
    )

    client = HTTPFacilitatorClient(
        FacilitatorConfig(url="https://facilitator.test", http_client=_async_http_client(response))
    )

    result = await client.settle(make_v2_payload(), make_payment_requirements())

    assert result.extensions == body_extensions
    assert result.extension_responses == header_payload


@pytest.mark.asyncio
async def test_async_verify_ignores_malformed_extension_responses_header():
    response = _make_http_response(
        200,
        {"isValid": True, "payer": "0xpayer"},
        headers={EXTENSION_RESPONSES_HEADER: "not-valid"},
    )

    client = HTTPFacilitatorClient(
        FacilitatorConfig(url="https://facilitator.test", http_client=_async_http_client(response))
    )

    result = await client.verify(make_v2_payload(), make_payment_requirements())

    assert result.extension_responses is None


def test_sync_settle_sets_extension_responses_from_header():
    header_payload = {
        "bazaar": {"status": "processing"},
        "builder_code": {"status": "accepted"},
    }
    response = _make_http_response(
        200,
        _make_settle_response(),
        headers={EXTENSION_RESPONSES_HEADER: _encode_extension_responses(header_payload)},
    )

    client = HTTPFacilitatorClientSync(
        FacilitatorConfig(url="https://facilitator.test", http_client=_sync_http_client(response))
    )

    result = client.settle(make_v2_payload(), make_payment_requirements())

    assert result.extension_responses == header_payload
    assert result.extensions is None


@pytest.mark.asyncio
async def test_async_verify_raises_facilitator_response_error_for_invalid_json():
    """Async verify should surface invalid JSON as facilitator boundary error."""
    response = _make_http_response(200, text="not-json")

    client = HTTPFacilitatorClient(
        FacilitatorConfig(url="https://facilitator.test", http_client=_async_http_client(response))
    )

    with pytest.raises(
        FacilitatorResponseError,
        match="Facilitator verify returned invalid JSON",
    ):
        await client.verify(make_v2_payload(), make_payment_requirements())


@pytest.mark.asyncio
async def test_async_settle_raises_facilitator_response_error_for_invalid_schema():
    """Async settle should surface schema drift as facilitator boundary error."""
    response = _make_http_response(200, {"success": True})

    client = HTTPFacilitatorClient(
        FacilitatorConfig(url="https://facilitator.test", http_client=_async_http_client(response))
    )

    with pytest.raises(
        FacilitatorResponseError,
        match="Facilitator settle returned invalid data",
    ):
        await client.settle(make_v2_payload(), make_payment_requirements())


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["verify_from_bytes", "settle_from_bytes"])
@pytest.mark.parametrize("requirements_bytes", [b"[]", b'"s"', b"1", b"null", b"true"])
async def test_async_from_bytes_rejects_non_object_requirements(method, requirements_bytes):
    """Async bytes methods should reject non-object requirements before sending."""
    http_client = _async_http_client(_make_http_response(200, {"isValid": True}))
    client = HTTPFacilitatorClient(
        FacilitatorConfig(url="https://facilitator.test", http_client=http_client)
    )
    payload_bytes = make_v2_payload().model_dump_json(by_alias=True).encode()

    with pytest.raises(ValueError, match="Payment requirements must be a JSON object"):
        await getattr(client, method)(payload_bytes, requirements_bytes)

    http_client.send.assert_not_called()


@pytest.mark.parametrize("method", ["verify_from_bytes", "settle_from_bytes"])
@pytest.mark.parametrize("requirements_bytes", [b"[]", b'"s"', b"1", b"null", b"true"])
def test_sync_from_bytes_rejects_non_object_requirements(method, requirements_bytes):
    """Sync bytes methods should reject non-object requirements before sending."""
    http_client = _sync_http_client(_make_http_response(200, {"isValid": True}))
    client = HTTPFacilitatorClientSync(
        FacilitatorConfig(url="https://facilitator.test", http_client=http_client)
    )
    payload_bytes = make_v2_payload().model_dump_json(by_alias=True).encode()

    with pytest.raises(ValueError, match="Payment requirements must be a JSON object"):
        getattr(client, method)(payload_bytes, requirements_bytes)

    http_client.send.assert_not_called()


def test_sync_verify_raises_facilitator_response_error_for_invalid_json():
    """Sync verify should surface invalid JSON as facilitator boundary error."""
    response = _make_http_response(200, text="not-json")

    client = HTTPFacilitatorClientSync(
        FacilitatorConfig(url="https://facilitator.test", http_client=_sync_http_client(response))
    )

    with pytest.raises(
        FacilitatorResponseError,
        match="Facilitator verify returned invalid JSON",
    ):
        client.verify(make_v2_payload(), make_payment_requirements())


def test_sync_settle_raises_facilitator_response_error_for_invalid_schema():
    """Sync settle should surface schema drift as facilitator boundary error."""
    response = _make_http_response(200, {"success": True})

    client = HTTPFacilitatorClientSync(
        FacilitatorConfig(url="https://facilitator.test", http_client=_sync_http_client(response))
    )

    with pytest.raises(
        FacilitatorResponseError,
        match="Facilitator settle returned invalid data",
    ):
        client.settle(make_v2_payload(), make_payment_requirements())


def test_defaults_timeout_to_90_seconds():
    assert HTTPFacilitatorClient()._timeout == 90.0
    assert HTTPFacilitatorClient(FacilitatorConfig(timeout=5.0))._timeout == 5.0
    assert HTTPFacilitatorClient({})._timeout == 90.0


def test_create_headers_allows_omitted_paths():
    provider = CreateHeadersAuthProvider(lambda: {"verify": {"Authorization": "Bearer verify"}})

    headers = provider.get_auth_headers()

    assert headers.verify == {"Authorization": "Bearer verify"}
    assert headers.settle == {}


def test_create_headers_accepts_mapping_path_values():
    client = HTTPFacilitatorClientSync(
        {
            "url": "https://facilitator.test",
            "create_headers": lambda: {
                "verify": MappingProxyType({"Authorization": "Bearer verify"}),
            },
        }
    )

    assert client._get_verify_headers()["Authorization"] == "Bearer verify"


def test_create_headers_rejects_flat_headers_dict():
    client = HTTPFacilitatorClientSync(
        {
            "url": "https://facilitator.test",
            "create_headers": lambda: {"Authorization": "Bearer token"},
        }
    )

    with pytest.raises(ValueError, match="keyed by facilitator path"):
        client._get_verify_headers()


class _TrackingSyncStream(httpx.SyncByteStream):
    def __init__(self, nbytes: int) -> None:
        self.closed = False
        self._nbytes = nbytes

    def __iter__(self):
        remaining = self._nbytes
        while remaining > 0:
            n = min(65536, remaining)
            remaining -= n
            yield b"\x00" * n

    def close(self) -> None:
        self.closed = True


def test_http_facilitator_client_rejects_oversized_responses() -> None:
    requirements = make_payment_requirements()
    payload = make_v2_payload()

    tests = [
        ("supported 429", 429, lambda client: client.get_supported()),
        (
            "verify success",
            200,
            lambda client: client.verify(payload, requirements),
        ),
        (
            "settle error",
            500,
            lambda client: client.settle(payload, requirements),
        ),
    ]

    for name, status_code, call in tests:
        attempts = 0
        stream = _TrackingSyncStream(MAX_CONTROL_PLANE_RESPONSE_BYTES + 1)

        def send(_request, stream=True, _status=status_code, _body=stream):
            nonlocal attempts
            attempts += 1
            return httpx.Response(_status, stream=_body)

        http_client = MagicMock()
        http_client.send.side_effect = send
        client = HTTPFacilitatorClientSync(
            FacilitatorConfig(url="https://facilitator.example.com", http_client=http_client)
        )

        with pytest.raises(ResponseBodyTooLargeError):
            call(client)
        assert stream.closed, name
        assert attempts == 1, name


@pytest.mark.asyncio
async def test_async_settle_http_400_structured_raises_settle_error_with_extra() -> None:
    channel_state = {"balance": "110000", "totalClaimed": "110000"}
    response = _make_http_response(
        400,
        json_data={
            "success": False,
            "errorReason": "invalid_batch_settlement_evm_claim_simulation_failed",
            "errorMessage": "ClaimExceedsBalance()",
            "transaction": "",
            "network": "eip155:8453",
            "extra": {"channelState": channel_state},
        },
    )
    client = HTTPFacilitatorClient(
        FacilitatorConfig(
            url="https://facilitator.example.com",
            http_client=_async_http_client(response),
        )
    )

    with pytest.raises(SettleError) as exc:
        await client.settle(make_v2_payload(), make_payment_requirements())

    assert exc.value.error_reason == "invalid_batch_settlement_evm_claim_simulation_failed"
    assert exc.value.error_message == "ClaimExceedsBalance()"
    assert exc.value.network == "eip155:8453"
    assert exc.value.extra == {"channelState": channel_state}


def test_sync_settle_http_400_structured_raises_settle_error_with_extra() -> None:
    channel_state = {"balance": "110000", "totalClaimed": "110000"}
    response = _make_http_response(
        400,
        json_data={
            "success": False,
            "errorReason": "invalid_batch_settlement_evm_claim_simulation_failed",
            "errorMessage": "ClaimExceedsBalance()",
            "transaction": "",
            "network": "eip155:8453",
            "extra": {"channelState": channel_state},
        },
    )
    client = HTTPFacilitatorClientSync(
        FacilitatorConfig(
            url="https://facilitator.example.com",
            http_client=_sync_http_client(response),
        )
    )

    with pytest.raises(SettleError) as exc:
        client.settle(make_v2_payload(), make_payment_requirements())

    assert exc.value.error_reason == "invalid_batch_settlement_evm_claim_simulation_failed"
    assert exc.value.error_message == "ClaimExceedsBalance()"
    assert exc.value.network == "eip155:8453"
    assert exc.value.extra == {"channelState": channel_state}


@pytest.mark.parametrize("use_async", [False, True])
@pytest.mark.asyncio
async def test_pending_http_error_reconciles_same_request(use_async):
    from x402.server_base import settle_with_pending_retry, settle_with_pending_retry_async

    requests = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request.content)
        body = _make_settle_response()
        if len(requests) == 1:
            body.update(success=False, errorReason="settlement_pending")
            return httpx.Response(500, json=body)
        return httpx.Response(200, json=body)

    transport = httpx.MockTransport(respond)
    payload, requirements = make_v2_payload(), make_payment_requirements()
    if use_async:
        async with httpx.AsyncClient(transport=transport) as http:
            client = HTTPFacilitatorClient(FacilitatorConfig(http_client=http))
            result = await settle_with_pending_retry_async(client, payload, requirements)
    else:
        with httpx.Client(transport=transport) as http:
            client = HTTPFacilitatorClientSync(FacilitatorConfig(http_client=http))
            result = settle_with_pending_retry(client, payload, requirements)

    assert result.success and result.transaction == "0xabc"
    assert len(requests) == 2
    assert requests[0] == requests[1]
