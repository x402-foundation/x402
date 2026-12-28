"""Unit tests for the exact EIP-3009 broadcast failure reason in settle."""

from __future__ import annotations

from dataclasses import dataclass

from x402.mechanisms.evm.constants import (
    ERR_INVALID_SIGNATURE,
    ERR_NONCE_ALREADY_USED,
    ERR_TRANSACTION_FAILED,
)
from x402.mechanisms.evm.exact import ExactEvmFacilitatorScheme

from .test_facilitator import MockFacilitatorSigner, make_payment_payload, make_requirements

INVALID_SIGNATURE_REVERT = RuntimeError(
    'The contract function "transferWithAuthorization" reverted with the following reason:\n'
    "FiatTokenV2: invalid signature"
)


class _BroadcastFailureSigner(MockFacilitatorSigner):
    def __init__(self, broadcast_error: Exception, simulation_error: Exception | None):
        super().__init__(typed_data_valid=True, code=b"\x60\x80")
        self._broadcast_error = broadcast_error
        self._simulation_error = simulation_error

    def read_contract(self, address: str, abi: list[dict], function_name: str, *args):
        if function_name == "transferWithAuthorization" and self._simulation_error is not None:
            self.transfer_simulation_calls += 1
            raise self._simulation_error
        return super().read_contract(address, abi, function_name, *args)

    def write_contract(self, *args, **kwargs) -> str:
        raise self._broadcast_error


@dataclass
class _Context:
    extension: object

    def get_extension(self, key: str) -> object:
        return self.extension


class _ThrowingBuilderCode:
    def build_data_suffix(self, *_args) -> str:
        raise INVALID_SIGNATURE_REVERT


def _settle(
    broadcast_error: Exception,
    simulation_error: Exception | None = None,
    context: _Context | None = None,
):
    """Settle for a deployed ERC-1271 payer whose signature check passes, so settle broadcasts."""
    signer = _BroadcastFailureSigner(broadcast_error, simulation_error)
    facilitator = ExactEvmFacilitatorScheme(signer)

    result = facilitator.settle(make_payment_payload(), make_requirements(), context)

    assert result.success is False
    return result, signer.transfer_simulation_calls


class TestSettleBroadcastFailureReason:
    # A smart-wallet check that runs out of gas during the broadcast's gas estimate surfaces as
    # the token's invalid-signature revert. The payer's signature is not at fault when the same
    # transfer still simulates, so settle must not tell the client to re-sign.
    def test_reports_transaction_failure_when_transfer_still_simulates(self):
        result, simulations = _settle(INVALID_SIGNATURE_REVERT)

        assert simulations == 1
        assert result.error_reason == ERR_TRANSACTION_FAILED
        assert result.error_message == str(INVALID_SIGNATURE_REVERT)

    def test_keeps_invalid_signature_when_simulation_also_rejects_it(self):
        result, simulations = _settle(INVALID_SIGNATURE_REVERT, INVALID_SIGNATURE_REVERT)

        assert simulations == 1
        assert result.error_reason == ERR_INVALID_SIGNATURE

    # A transport failure during the check says nothing about the signature either.
    def test_keeps_invalid_signature_when_simulation_cannot_reach_node(self):
        result, _ = _settle(
            INVALID_SIGNATURE_REVERT,
            ConnectionError("dial tcp 10.0.0.1:8545: connect: connection refused"),
        )

        assert result.error_reason == ERR_INVALID_SIGNATURE

    def test_does_not_simulate_after_failure_that_is_not_about_signature(self):
        result, simulations = _settle(
            RuntimeError("execution reverted: FiatTokenV2: authorization is used or canceled")
        )

        assert simulations == 0
        assert result.error_reason == ERR_NONCE_ALREADY_USED

    def test_does_not_simulate_after_failure_before_transfer_is_sent(self):
        result, simulations = _settle(
            RuntimeError("write_contract should not run"),
            context=_Context(_ThrowingBuilderCode()),
        )

        assert simulations == 0
        assert result.error_reason == ERR_INVALID_SIGNATURE
        assert result.error_message == str(INVALID_SIGNATURE_REVERT)
