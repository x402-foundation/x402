"""Transfer factories from Scan and token registries."""

import json
from types import SimpleNamespace

import httpx
import pytest

from x402.mechanisms.canton import scan as module
from x402.mechanisms.canton.errors import LedgerError
from x402.mechanisms.canton.scan import ScanClient, TransferFactory

from .helpers import CANTON_COIN, REGISTRY_TOKEN

PATH = "/registry/transfer-instruction/v1/transfer-factory"
ANSWER = {
    "factoryId": "00aa",
    "transferKind": "direct",
    "choiceContext": {
        "choiceContextData": {"values": {"key": "value"}},
        "disclosedContracts": [{"contractId": "00aa"}],
    },
}


@pytest.fixture
def pauses(monkeypatch):
    """The pauses between attempts, which take no time."""
    taken = []
    monkeypatch.setattr(module, "time", SimpleNamespace(sleep=taken.append))
    monkeypatch.setattr(module, "random", SimpleNamespace(uniform=lambda low, high: 0))
    return taken


def client(answers, **options):
    """A Scan client whose requests get the next answer: a status, JSON or an exception."""
    requests = []

    def handle(request):
        requests.append(request)
        answer = answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, int):
            return httpx.Response(answer)
        return httpx.Response(200, json=answer)

    http = httpx.Client(transport=httpx.MockTransport(handle))
    return ScanClient("https://scan.test/", client=http, **options), requests


def transfer(payment):
    return {"sender": payment.payer, "instrumentId": payment.instrument.to_dict()}


def test_resolves_canton_coin_on_scan():
    scan, requests = client([ANSWER], token="secret")
    factory = scan.resolve_transfer_factory(transfer(CANTON_COIN))
    assert factory == TransferFactory(
        contract_id="00aa",
        choice_context={"values": {"key": "value"}},
        disclosed_contracts=[{"contractId": "00aa"}],
    )
    [request] = requests
    assert request.url == f"https://scan.test{PATH}"
    assert request.headers["Authorization"] == "Bearer secret"
    assert json.loads(request.content) == {
        "choiceArguments": {
            "expectedAdmin": CANTON_COIN.instrument.admin,
            "transfer": transfer(CANTON_COIN),
            "extraArgs": {"context": {"values": {}}, "meta": {"values": {}}},
        },
        "excludeDebugFields": True,
    }


def test_resolves_a_registry_token_on_its_registry():
    admin = REGISTRY_TOKEN.instrument.admin
    registries = {admin: "https://registry.test/"}
    scan, requests = client([ANSWER], token="secret", token_registries=registries)
    scan.resolve_transfer_factory(transfer(REGISTRY_TOKEN))
    [request] = requests
    registrar = admin.replace(":", "%3A")
    assert request.url.raw_path.decode() == (f"/api/token-standard/v0/registrars/{registrar}{PATH}")
    assert request.url.host == "registry.test"
    assert "Authorization" not in request.headers


def test_retries_transient_failures_then_falls_back(pauses):
    failures = [503, 429, httpx.ConnectError("refused"), 500]
    scan, requests = client([*failures, ANSWER], fallback_urls=["https://other.test"])
    scan.resolve_transfer_factory(transfer(CANTON_COIN))
    assert [request.url.host for request in requests] == ["scan.test"] * 4 + ["other.test"]
    assert pauses == [0.4, 0.8, 1.6]


def test_gives_up_after_every_scan_failed(pauses):
    scan, requests = client([503] * 4)
    with pytest.raises(LedgerError) as error:
        scan.resolve_transfer_factory(transfer(CANTON_COIN))
    assert error.value.status == 503
    assert len(requests) == 4


@pytest.mark.parametrize("status", [400, 401, 404])
def test_a_refusal_is_final(pauses, status):
    scan, requests = client([status], fallback_urls=["https://other.test"])
    with pytest.raises(LedgerError) as error:
        scan.resolve_transfer_factory(transfer(CANTON_COIN))
    assert error.value.status == status
    assert not pauses


@pytest.mark.parametrize("answer", [{}, [], {"factoryId": "00aa"}, {**ANSWER, "choiceContext": []}])
def test_refuses_an_incomplete_factory(answer):
    scan, _ = client([answer])
    with pytest.raises(LedgerError, match="no transfer factory"):
        scan.resolve_transfer_factory(transfer(CANTON_COIN))


def test_closes_only_its_own_http_client():
    with httpx.Client() as shared:
        ScanClient("https://scan.test", client=shared).close()
        assert not shared.is_closed
    own = ScanClient("https://scan.test")
    own.close()
    assert own._client.is_closed
