"""Path 1 (static transfer) requires the transfer amount to equal the price exactly.

scheme_exact_svm.md: "exact amount match [is] enforced on both layouts". TypeScript rejects
a TransferChecked whose amount differs from the price with
invalid_exact_svm_payload_amount_mismatch, Go with
invalid_exact_solana_payload_amount_mismatch.
"""

import pytest

from x402.mechanisms.svm import ERR_AMOUNT_MISMATCH
from x402.mechanisms.svm.exact import ExactSvmFacilitatorScheme

from .test_facilitator import MockFacilitatorSigner, _build_exact_fixture

# The fixture transaction transfers 1000.
PRICES = [
    pytest.param("999", ERR_AMOUNT_MISMATCH, id="transfer-above-price"),
    pytest.param("1000", None, id="exact-price"),
    pytest.param("1001", ERR_AMOUNT_MISMATCH, id="transfer-below-price"),
]


@pytest.mark.parametrize(("price", "invalid_reason"), PRICES)
def test_v2_static_path_requires_exact_amount(price, invalid_reason):
    payload, requirements, facilitator_address = _build_exact_fixture()
    requirements = requirements.model_copy(update={"amount": price})
    payload = payload.model_copy(update={"accepted": requirements})
    scheme = ExactSvmFacilitatorScheme(MockFacilitatorSigner([facilitator_address]))

    result = scheme.verify(payload, requirements)

    assert result.is_valid is (invalid_reason is None)
    assert result.invalid_reason == invalid_reason


@pytest.mark.parametrize(("price", "invalid_reason"), PRICES)
def test_v1_static_path_requires_exact_amount(price, invalid_reason):
    from x402.mechanisms.svm.exact.v1.facilitator import ExactSvmSchemeV1
    from x402.schemas.v1 import PaymentPayloadV1, PaymentRequirementsV1

    payload, requirements, facilitator_address = _build_exact_fixture()
    v1_payload = PaymentPayloadV1(scheme="exact", network="solana-devnet", payload=payload.payload)
    v1_requirements = PaymentRequirementsV1(
        scheme="exact",
        network="solana-devnet",
        asset=requirements.asset,
        max_amount_required=price,
        pay_to=requirements.pay_to,
        max_timeout_seconds=3600,
        resource="https://example.com",
        extra={"feePayer": facilitator_address},
    )
    scheme = ExactSvmSchemeV1(MockFacilitatorSigner([facilitator_address]))

    result = scheme.verify(v1_payload, v1_requirements)

    assert result.is_valid is (invalid_reason is None)
    assert result.invalid_reason == invalid_reason
