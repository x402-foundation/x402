"""Exact EIP-3009 settle: relayer gas shortfall behind an ambiguous broadcast failure.

Mirrors go/mechanisms/evm/exact/facilitator/eip3009_settle_relayer_balance_test.go and the
TypeScript cases for `facilitatorCannotCoverTransferGas`.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from eth_account import Account
from web3 import Web3

from x402.mechanisms.evm import FacilitatorWeb3Signer
from x402.mechanisms.evm.constants import (
    ERR_FACILITATOR_INSUFFICIENT_BALANCE,
    ERR_INVALID_SIGNATURE,
    ERR_NONCE_ALREADY_USED,
    ERR_TRANSACTION_FAILED,
    FUNCTION_TRANSFER_WITH_AUTHORIZATION,
    TRANSFER_WITH_AUTHORIZATION_BYTES_ABI,
    TRANSFER_WITH_AUTHORIZATION_VRS_ABI,
)
from x402.mechanisms.evm.exact import ExactEvmFacilitatorScheme
from x402.mechanisms.evm.exact.eip3009_utils import (
    ParsedEIP3009Authorization,
    execute_transfer_with_authorization,
    facilitator_cannot_cover_transfer_gas,
)
from x402.mechanisms.evm.types import ERC6492SignatureData

from .test_facilitator import (
    FACILITATOR,
    PAYER,
    RECIPIENT,
    TOKEN_ADDRESS,
    make_payment_payload,
    make_requirements,
)
from .test_settle_signature_reason import (
    INVALID_SIGNATURE_REVERT,
    _BroadcastFailureSigner,
    _Context,
    _ThrowingBuilderCode,
)

TRANSFER_GAS = 135_325
MAX_FEE_PER_GAS = 6_000_000

# The message reported in #4589: the estimate ran out of gas at the node's cap.
GAS_ALLOWANCE = RuntimeError(
    "execution reverted with reason: gas required exceeds allowance (19039)"
)
BARE_REVERT = RuntimeError("execution reverted for an unknown reason")
TRANSPORT = ConnectionError("503 Server Error: Service Unavailable for url: https://rpc.example")
ESTIMATE_REVERTS = RuntimeError("execution reverted")


class _GasReadsSigner(_BroadcastFailureSigner):
    """Adds the optional gas reads. balance_gas is the relayer balance expressed as the gas it
    pays for at MAX_FEE_PER_GAS."""

    def __init__(
        self,
        broadcast_error: Exception,
        simulation_error: Exception | None = None,
        *,
        balance_gas: int = 0,
        estimate_error: Exception | None = None,
        fee_error: Exception | None = None,
        fees: tuple | None = (MAX_FEE_PER_GAS, 0),
        balance_error: Exception | None = None,
        addresses: list[str] | None = None,
    ):
        super().__init__(broadcast_error, simulation_error)
        if addresses is not None:
            self._addresses = addresses
        self._balance_gas = balance_gas
        self._estimate_error = estimate_error
        self._fee_error = fee_error
        self._fees = fees
        self._balance_error = balance_error
        self.estimates: list[tuple[str, str, bytes]] = []
        self.fee_reads = 0
        self.balance_reads: list[str] = []
        self.written: tuple | None = None

    def write_contract(self, address, abi, function_name, *args, data_suffix=None) -> str:
        self.written = (address, abi, function_name, args, data_suffix)
        raise self._broadcast_error

    def estimate_call_gas(self, from_address: str, to: str, data: bytes) -> int:
        self.estimates.append((from_address, to, data))
        if self._estimate_error is not None:
            raise self._estimate_error
        return TRANSFER_GAS

    def estimate_fees_per_gas(self):
        self.fee_reads += 1
        if self._fee_error is not None:
            raise self._fee_error
        return self._fees

    def get_native_balance(self, address: str) -> int:
        self.balance_reads.append(address)
        if self._balance_error is not None:
            raise self._balance_error
        return self._balance_gas * MAX_FEE_PER_GAS


def _settle(signer, context=None):
    result = ExactEvmFacilitatorScheme(signer).settle(
        make_payment_payload(), make_requirements(), context
    )
    assert result.success is False
    return result


class TestRelayerBalanceDecidesAmbiguousBroadcastFailures:
    """The balance decides, not the error text."""

    @pytest.mark.parametrize(
        "broadcast_error,balance_gas",
        [
            (GAS_ALLOWANCE, 19_039),
            # The balance covers intrinsic gas but not the whole transfer.
            (BARE_REVERT, 57_000),
            (TRANSPORT, 19_039),
            # The shortfall is reported before the signature is simulated again.
            (INVALID_SIGNATURE_REVERT, 84_700),
            (GAS_ALLOWANCE, TRANSFER_GAS - 1),
        ],
    )
    def test_short_balance_reports_facilitator_shortfall(self, broadcast_error, balance_gas):
        signer = _GasReadsSigner(broadcast_error, balance_gas=balance_gas)

        result = _settle(signer)

        assert result.error_reason == ERR_FACILITATOR_INSUFFICIENT_BALANCE
        assert result.error_message == str(broadcast_error), "the node's error is kept"
        assert len(signer.estimates) == 1
        estimate_from, estimate_to, _ = signer.estimates[0]
        assert estimate_from == FACILITATOR
        assert estimate_to.lower() == TOKEN_ADDRESS.lower()
        assert signer.balance_reads == [FACILITATOR]
        assert signer.transfer_simulation_calls == 0

    @pytest.mark.parametrize(
        "broadcast_error,expected_reason,simulations",
        [
            # The cap was the node's RPC gas cap, not the relayer balance.
            (GAS_ALLOWANCE, ERR_TRANSACTION_FAILED, 0),
            (TRANSPORT, ERR_TRANSACTION_FAILED, 0),
            # An invalid-signature revert with a funded relayer still simulates.
            (INVALID_SIGNATURE_REVERT, ERR_TRANSACTION_FAILED, 1),
        ],
    )
    def test_sufficient_balance_keeps_the_existing_reason(
        self, broadcast_error, expected_reason, simulations
    ):
        signer = _GasReadsSigner(broadcast_error, balance_gas=TRANSFER_GAS)

        result = _settle(signer)

        assert result.error_reason == expected_reason
        assert result.error_message == str(broadcast_error)
        assert signer.balance_reads == [FACILITATOR]
        assert signer.transfer_simulation_calls == simulations

    @pytest.mark.parametrize(
        "kwargs",
        [
            {"estimate_error": ESTIMATE_REVERTS},
            {"fee_error": ConnectionError("connection refused")},
            {"fees": None},
            {"fees": (None, None)},
            {"balance_error": ConnectionError("connection refused")},
        ],
        ids=["estimate-reverts", "fee-read-fails", "no-fees", "no-max-fee", "balance-read-fails"],
    )
    def test_failed_read_proves_no_shortfall(self, kwargs):
        signer = _GasReadsSigner(GAS_ALLOWANCE, **kwargs)

        result = _settle(signer)

        assert result.error_reason == ERR_TRANSACTION_FAILED
        assert result.error_message == str(GAS_ALLOWANCE)

    # FacilitatorWeb3Signer sends with a fixed gas limit of 500,000, and the node wants the
    # balance to cover that limit, not just the ~135k the transfer uses.
    def test_fixed_gas_limit_above_the_estimate_reports_shortfall(self):
        signer = _GasReadsSigner(BARE_REVERT, balance_gas=TRANSFER_GAS * 2)
        signer.gas_limit = 500_000

        result = _settle(signer)

        assert result.error_reason == ERR_FACILITATOR_INSUFFICIENT_BALANCE
        assert result.error_message == str(BARE_REVERT)

    def test_balance_covering_the_fixed_gas_limit_keeps_the_existing_reason(self):
        signer = _GasReadsSigner(BARE_REVERT, balance_gas=500_000)
        signer.gas_limit = 500_000

        result = _settle(signer)

        assert result.error_reason == ERR_TRANSACTION_FAILED

    # A limit below the estimate does not lower the bar.
    def test_fixed_gas_limit_below_the_estimate_keeps_the_estimate(self):
        signer = _GasReadsSigner(BARE_REVERT, balance_gas=TRANSFER_GAS - 1)
        signer.gas_limit = 21_000

        result = _settle(signer)

        assert result.error_reason == ERR_FACILITATOR_INSUFFICIENT_BALANCE

    def test_invalid_signature_stays_when_estimate_and_simulation_reject_it(self):
        signer = _GasReadsSigner(
            INVALID_SIGNATURE_REVERT,
            INVALID_SIGNATURE_REVERT,
            estimate_error=INVALID_SIGNATURE_REVERT,
        )

        result = _settle(signer)

        assert result.error_reason == ERR_INVALID_SIGNATURE
        assert signer.transfer_simulation_calls == 1
        assert signer.balance_reads == []


class TestRelayerBalanceIsNotRead:
    def _assert_no_gas_reads(self, signer):
        assert signer.estimates == []
        assert signer.fee_reads == 0
        assert signer.balance_reads == []

    def test_for_a_failure_with_a_specific_reason(self):
        signer = _GasReadsSigner(
            RuntimeError("execution reverted: FiatTokenV2: authorization is used or canceled")
        )

        result = _settle(signer)

        assert result.error_reason == ERR_NONCE_ALREADY_USED
        self._assert_no_gas_reads(signer)

    def test_for_the_node_message_that_already_names_the_shortfall(self):
        signer = _GasReadsSigner(RuntimeError("insufficient funds for gas * price + value"))

        result = _settle(signer)

        assert result.error_reason == ERR_FACILITATOR_INSUFFICIENT_BALANCE
        self._assert_no_gas_reads(signer)

    # With several addresses the sender of the failed broadcast is unknown.
    def test_for_a_signer_with_several_addresses(self):
        signer = _GasReadsSigner(BARE_REVERT, addresses=[FACILITATOR, RECIPIENT])

        result = _settle(signer)

        assert result.error_reason == ERR_TRANSACTION_FAILED
        self._assert_no_gas_reads(signer)

    def test_for_a_failure_before_the_transfer_is_sent(self):
        signer = _GasReadsSigner(RuntimeError("write_contract should not run"))

        result = _settle(signer, _Context(_ThrowingBuilderCode()))

        assert result.error_reason == ERR_INVALID_SIGNATURE
        assert signer.written is None
        self._assert_no_gas_reads(signer)

    def test_for_a_signer_without_the_gas_reads(self):
        signer = _BroadcastFailureSigner(BARE_REVERT, None)

        result = ExactEvmFacilitatorScheme(signer).settle(
            make_payment_payload(), make_requirements(), None
        )

        assert result.error_reason == ERR_TRANSACTION_FAILED

    @pytest.mark.parametrize(
        "missing", ["estimate_call_gas", "get_native_balance", "estimate_fees_per_gas"]
    )
    def test_for_a_signer_with_only_some_of_the_gas_reads(self, missing):
        signer = _GasReadsSigner(BARE_REVERT)
        setattr(signer, missing, None)

        result = _settle(signer)

        assert result.error_reason == ERR_TRANSACTION_FAILED
        assert signer.balance_reads == []


PARSED = ParsedEIP3009Authorization(
    from_address=PAYER,
    to=RECIPIENT,
    value=1_000_000,
    valid_after=0,
    valid_before=1_900_000_000,
    nonce=bytes.fromhex("22" * 32),
)


class TestEstimatedCalldataIsTheBroadcastCalldata:
    """A plain wallet (65-byte signature) and a contract wallet use different
    transferWithAuthorization overloads, and both carry the data suffix."""

    @pytest.mark.parametrize(
        "signature_length,expected_abi",
        [(65, TRANSFER_WITH_AUTHORIZATION_VRS_ABI), (96, TRANSFER_WITH_AUTHORIZATION_BYTES_ABI)],
    )
    @pytest.mark.parametrize("data_suffix", [None, "0xdeadbeef"])
    def test_estimate_uses_what_the_broadcast_was_given(
        self, signature_length, expected_abi, data_suffix
    ):
        signer = _GasReadsSigner(BARE_REVERT, balance_gas=TRANSFER_GAS - 1)
        sig_data = ERC6492SignatureData(
            factory=bytes(20),
            factory_calldata=b"",
            inner_signature=bytes([0x1B]) * signature_length,
        )

        with pytest.raises(RuntimeError):
            execute_transfer_with_authorization(
                signer, TOKEN_ADDRESS, PARSED, sig_data, data_suffix=data_suffix
            )
        assert facilitator_cannot_cover_transfer_gas(
            signer, TOKEN_ADDRESS, PARSED, sig_data, data_suffix=data_suffix
        )

        _address, abi, function_name, args, written_suffix = signer.written
        assert abi == expected_abi
        assert function_name == FUNCTION_TRANSFER_WITH_AUTHORIZATION
        assert written_suffix == data_suffix
        # Encode the broadcast's arguments the way FacilitatorWeb3Signer.write_contract does.
        contract = Web3().eth.contract(address=Web3.to_checksum_address(TOKEN_ADDRESS), abi=abi)
        expected = contract.encode_abi(abi_element_identifier=function_name, args=list(args))
        if data_suffix:
            expected += data_suffix[2:]
        assert "0x" + signer.estimates[0][2].hex() == expected


class TestFacilitatorWeb3SignerGasReads:
    @staticmethod
    def _signer(response):
        signer = FacilitatorWeb3Signer(
            private_key=Account.create().key.hex(),
            rpc_url="https://sepolia.base.org",
        )
        signer._w3 = Mock()
        signer._w3.provider.make_request.return_value = response
        signer._w3.eth.gas_price = 7
        signer._w3.eth.get_balance.return_value = 123
        return signer

    def test_reports_one_address_and_has_the_gas_reads(self):
        signer = self._signer({"result": "0x0"})

        assert len(signer.get_addresses()) == 1
        for name in ("estimate_call_gas", "get_native_balance", "estimate_fees_per_gas"):
            assert callable(getattr(signer, name))

    # A gas price or fee cap in the request makes the node limit the gas it tries to
    # balance / fee, which hides the shortfall.
    def test_estimate_request_carries_no_gas_price_and_no_fee_cap(self):
        signer = self._signer({"jsonrpc": "2.0", "id": 1, "result": hex(TRANSFER_GAS)})

        gas = signer.estimate_call_gas(FACILITATOR, TOKEN_ADDRESS, b"\x12\x34")

        assert gas == TRANSFER_GAS
        method, params = signer._w3.provider.make_request.call_args.args
        assert method == "eth_estimateGas"
        assert params == [
            {
                "from": Web3.to_checksum_address(FACILITATOR),
                "to": Web3.to_checksum_address(TOKEN_ADDRESS),
                "data": "0x1234",
            }
        ]
        # Nothing but the provider was used for the estimate.
        signer._w3.eth.estimate_gas.assert_not_called()

    def test_estimate_raises_the_node_error(self):
        signer = self._signer({"error": {"code": 3, "message": "execution reverted"}})

        with pytest.raises(ValueError, match="execution reverted"):
            signer.estimate_call_gas(FACILITATOR, TOKEN_ADDRESS, b"")

    def test_fees_are_the_gas_price_the_signer_sends_with(self):
        signer = self._signer({"result": "0x0"})

        assert signer.estimate_fees_per_gas() == (7, 7)

    def test_exposes_the_gas_limit_it_sends_with(self):
        signer = self._signer({"result": "0x0"})
        custom = FacilitatorWeb3Signer(
            private_key=Account.create().key.hex(),
            rpc_url="https://sepolia.base.org",
            gas_limit=750_000,
        )

        assert signer.gas_limit == 500_000
        assert custom.gas_limit == 750_000

    def test_native_balance(self):
        signer = self._signer({"result": "0x0"})

        assert signer.get_native_balance(FACILITATOR) == 123
        signer._w3.eth.get_balance.assert_called_once_with(Web3.to_checksum_address(FACILITATOR))


def test_mock_signer_without_reads_is_treated_as_not_opted_in():
    """A bare object with unrelated attributes must not be mistaken for a signer with reads."""
    signer = SimpleNamespace(get_addresses=lambda: [FACILITATOR])

    assert facilitator_cannot_cover_transfer_gas(signer, TOKEN_ADDRESS, PARSED, None) is False
