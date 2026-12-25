"""Real Canton payments through the Python client, server and facilitator.

Required: CANTON_PARTICIPANT_URL, CANTON_TOKEN, CANTON_USER_ID,
CANTON_SYNCHRONIZER_ID, CANTON_SCAN_URL, CANTON_CLIENT_PARTY,
CANTON_CLIENT_PRIVATE_KEY, CANTON_FACILITATOR_PARTY,
CANTON_RESOURCE_SERVER_ADDRESS and CANTON_INSTRUMENT_ADMIN. CANTON_NETWORK
defaults to canton:mainnet, CANTON_SCAN_TOKEN is optional. Every case settles
one transfer of 0.01 CC onchain.
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import pytest

pytest.importorskip("nacl")

from x402 import x402ClientSync, x402FacilitatorSync, x402ResourceServerSync
from x402.mechanisms.canton import (
    CANTON_MAINNET_CAIP2,
    ExternalPartySigner,
    FacilitatorLedgerSigner,
    LedgerClient,
    ScanClient,
)
from x402.mechanisms.canton.exact import (
    ExactCantonClientScheme,
    ExactCantonFacilitatorScheme,
    ExactCantonServerScheme,
)
from x402.schemas import PaymentRequirements, ResourceInfo

REQUIRED = (
    "CANTON_PARTICIPANT_URL",
    "CANTON_TOKEN",
    "CANTON_USER_ID",
    "CANTON_SYNCHRONIZER_ID",
    "CANTON_SCAN_URL",
    "CANTON_CLIENT_PARTY",
    "CANTON_CLIENT_PRIVATE_KEY",
    "CANTON_FACILITATOR_PARTY",
    "CANTON_RESOURCE_SERVER_ADDRESS",
    "CANTON_INSTRUMENT_ADMIN",
)
NETWORK = os.getenv("CANTON_NETWORK") or CANTON_MAINNET_CAIP2

pytestmark = pytest.mark.skipif(
    not all(os.getenv(name) for name in REQUIRED),
    reason=f"{', '.join(REQUIRED)} are required",
)


@pytest.fixture
def participants() -> Iterator[tuple[x402ClientSync, x402ResourceServerSync]]:
    ledger = LedgerClient(
        os.environ["CANTON_PARTICIPANT_URL"],
        user_id=os.environ["CANTON_USER_ID"],
        synchronizer_id=os.environ["CANTON_SYNCHRONIZER_ID"],
        token=os.environ["CANTON_TOKEN"],
    )
    scan = ScanClient(os.environ["CANTON_SCAN_URL"], token=os.getenv("CANTON_SCAN_TOKEN"))
    payer = ExternalPartySigner(
        os.environ["CANTON_CLIENT_PARTY"],
        os.environ["CANTON_CLIENT_PRIVATE_KEY"],
        ledger=ledger,
        scan=scan,
    )
    relay = FacilitatorLedgerSigner([os.environ["CANTON_FACILITATOR_PARTY"]], ledger)
    client = x402ClientSync().register("canton:*", ExactCantonClientScheme(payer))
    facilitator = x402FacilitatorSync().register(
        [NETWORK],
        ExactCantonFacilitatorScheme(
            relay, [NETWORK], synchronizer_id=os.environ["CANTON_SYNCHRONIZER_ID"]
        ),
    )
    server = x402ResourceServerSync(facilitator).register("canton:*", ExactCantonServerScheme())
    server.initialize()
    yield client, server
    scan.close()
    ledger.close()


@pytest.mark.parametrize("flow", ["authorization", "upfront"])
def test_canton_payment_flow(
    participants: tuple[x402ClientSync, x402ResourceServerSync], flow: str
) -> None:
    client, server = participants
    payer = os.environ["CANTON_CLIENT_PARTY"]
    requirements = PaymentRequirements(
        scheme="exact",
        network=NETWORK,
        asset="CC",
        amount="100000000",
        pay_to=os.environ["CANTON_RESOURCE_SERVER_ADDRESS"],
        max_timeout_seconds=60,
        extra={
            "assetTransferMethod": "transfer-factory",
            "feePayer": os.environ["CANTON_FACILITATOR_PARTY"],
            "synchronizerId": os.environ["CANTON_SYNCHRONIZER_ID"],
            "instrumentId": {"admin": os.environ["CANTON_INSTRUMENT_ADMIN"], "id": "Amulet"},
            "executeBeforeSeconds": 120,
            "paymentFlow": flow,
        },
    )
    required = server.create_payment_required_response(
        [requirements], ResourceInfo(url="https://example.test/canton")
    )
    requirements = required.accepts[0]
    payload = client.create_payment_payload(required)
    assert server.find_matching_requirements(required.accepts, payload) == requirements

    verified = server.verify_payment(payload, requirements)
    assert verified.is_valid, verified.model_dump(exclude_none=True)

    settled = server.settle_payment(payload, requirements)
    assert settled.success, settled.model_dump(exclude_none=True)
    assert settled.payer == payer
    assert settled.network == NETWORK
    assert settled.transaction
