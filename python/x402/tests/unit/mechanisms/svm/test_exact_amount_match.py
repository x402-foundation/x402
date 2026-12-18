"""Path 1 (static transfer) requires the transfer amount to equal the price exactly.

scheme_exact_svm.md: "exact amount match [is] enforced on both layouts". TypeScript and Go
reject a TransferChecked above the price with invalid_exact_svm_payload_amount_mismatch.
"""

from x402.mechanisms.svm import ERR_AMOUNT_MISMATCH
from x402.mechanisms.svm.exact import ExactSvmFacilitatorScheme

from .test_facilitator import MockFacilitatorSigner, _build_exact_fixture


def test_static_path_rejects_transfer_above_price():
    payload, requirements, facilitator_address = _build_exact_fixture()
    requirements = requirements.model_copy(update={"amount": "999"})  # the tx transfers 1000
    payload = payload.model_copy(update={"accepted": requirements})
    scheme = ExactSvmFacilitatorScheme(MockFacilitatorSigner([facilitator_address]))

    result = scheme.verify(payload, requirements)

    assert result.is_valid is False
    assert result.invalid_reason == ERR_AMOUNT_MISMATCH
