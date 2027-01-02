"""Tests for the Permit2 payment flow in the exact EVM scheme."""

from __future__ import annotations

import time
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
import requests
from web3.exceptions import (
    BadFunctionCallOutput,
    ContractCustomError,
    ContractLogicError,
    ContractPanicError,
    Web3RPCError,
)

from x402.extensions.eip2612_gas_sponsoring import EIP2612_GAS_SPONSORING_KEY
from x402.mechanisms.evm.asset_cache import reset_asset_contract_cache
from x402.mechanisms.evm.constants import (
    ERR_ASSET_NOT_DEPLOYED_CONTRACT,
    ERR_ERC20_APPROVAL_BROADCAST_FAILED,
    ERR_INSUFFICIENT_BALANCE,
    ERR_INVALID_PAYLOAD,
    ERR_NETWORK_MISMATCH,
    ERR_PERMIT2_ALLOWANCE_REQUIRED,
    ERR_PERMIT2_AMOUNT_MISMATCH,
    ERR_PERMIT2_DEADLINE_EXPIRED,
    ERR_PERMIT2_FAILED_TO_VERIFY_SIGNATURE,
    ERR_PERMIT2_INVALID_SIGNATURE,
    ERR_PERMIT2_INVALID_SPENDER,
    ERR_PERMIT2_NOT_YET_VALID,
    ERR_PERMIT2_RECIPIENT_MISMATCH,
    ERR_PERMIT2_TOKEN_MISMATCH,
    ERR_SETTLEMENT_PENDING,
    ERR_TRANSACTION_FAILED,
    ERR_UNSUPPORTED_SCHEME,
    PERMIT2_ADDRESS,
    X402_EXACT_PERMIT2_PROXY_ADDRESS,
)
from x402.mechanisms.evm.exact import ExactEvmClientScheme, ExactEvmFacilitatorScheme
from x402.mechanisms.evm.types import (
    ExactPermit2Authorization,
    ExactPermit2Payload,
    ExactPermit2TokenPermissions,
    ExactPermit2Witness,
    TransactionReceipt,
    is_permit2_payload,
)
from x402.schemas import PaymentPayload, PaymentRequirements, ResourceInfo

NETWORK = "eip155:84532"  # Base Sepolia
TOKEN_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
PAYER = "0x1234567890123456789012345678901234567890"
RECIPIENT = "0x0987654321098765432109876543210987654321"
FACILITATOR = "0x1111111111111111111111111111111111111111"
AMOUNT = "1000"


def make_permit2_authorization(
    *,
    from_address: str = PAYER,
    token: str = TOKEN_ADDRESS,
    amount: str = AMOUNT,
    spender: str = X402_EXACT_PERMIT2_PROXY_ADDRESS,
    nonce: str = "12345678901234567890",
    deadline_offset: int = 3600,
    valid_after_offset: int = -600,
    witness_to: str = RECIPIENT,
) -> ExactPermit2Authorization:
    now = int(time.time())
    return ExactPermit2Authorization(
        from_address=from_address,
        permitted=ExactPermit2TokenPermissions(token=token, amount=amount),
        spender=spender,
        nonce=nonce,
        deadline=str(now + deadline_offset),
        witness=ExactPermit2Witness(
            to=witness_to,
            valid_after=str(now + valid_after_offset),
        ),
    )


def make_permit2_payload_dict(
    auth: ExactPermit2Authorization | None = None,
    signature: str = "0x" + "aa" * 65,
) -> dict[str, Any]:
    if auth is None:
        auth = make_permit2_authorization()
    payload = ExactPermit2Payload(permit2_authorization=auth, signature=signature)
    return payload.to_dict()


def make_payment_payload(
    *,
    payload_dict: dict[str, Any] | None = None,
    accepted_scheme: str = "exact",
    accepted_network: str = NETWORK,
    pay_to: str = RECIPIENT,
    amount: str = AMOUNT,
) -> PaymentPayload:
    if payload_dict is None:
        payload_dict = make_permit2_payload_dict()
    return PaymentPayload(
        x402_version=2,
        resource=ResourceInfo(
            url="http://example.com/protected-permit2",
            description="Test resource",
            mime_type="application/json",
        ),
        accepted=PaymentRequirements(
            scheme=accepted_scheme,
            network=accepted_network,
            asset=TOKEN_ADDRESS,
            amount=amount,
            pay_to=pay_to,
            max_timeout_seconds=3600,
            extra={"assetTransferMethod": "permit2"},
        ),
        payload=payload_dict,
    )


def make_requirements(
    *,
    scheme: str = "exact",
    network: str = NETWORK,
    amount: str = AMOUNT,
    pay_to: str = RECIPIENT,
) -> PaymentRequirements:
    return PaymentRequirements(
        scheme=scheme,
        network=network,
        asset=TOKEN_ADDRESS,
        amount=amount,
        pay_to=pay_to,
        max_timeout_seconds=3600,
        extra={"assetTransferMethod": "permit2"},
    )


_MISSING = object()

# (path, value): set the field at `path` in the payload dict; _MISSING deletes it.
MALFORMED_PERMIT2_PAYLOADS = [
    pytest.param(("permit2Authorization",), "oops", id="authorization_not_object"),
    pytest.param(("permit2Authorization", "permitted"), None, id="permitted_not_object"),
    pytest.param(("permit2Authorization", "witness"), [], id="witness_not_object"),
    pytest.param(("permit2Authorization", "from"), 123, id="from_not_string"),
    pytest.param(("permit2Authorization", "spender"), _MISSING, id="spender_missing"),
    pytest.param(("permit2Authorization", "permitted", "token"), None, id="token_not_string"),
    pytest.param(("permit2Authorization", "witness", "to"), 123, id="witness_to_not_string"),
    pytest.param(("permit2Authorization", "nonce"), "abc", id="nonce_not_numeric"),
    pytest.param(("permit2Authorization", "nonce"), str(2**256), id="nonce_above_uint256"),
    pytest.param(("permit2Authorization", "deadline"), _MISSING, id="deadline_missing"),
    pytest.param(("permit2Authorization", "deadline"), "1" * 5000, id="deadline_over_digit_limit"),
    pytest.param(("permit2Authorization", "permitted", "amount"), "-1", id="amount_negative"),
    pytest.param(("permit2Authorization", "permitted", "amount"), 1000, id="amount_json_number"),
    pytest.param(("permit2Authorization", "witness", "validAfter"), [], id="valid_after_list"),
    pytest.param(("signature",), 123, id="signature_not_string"),
]


def make_malformed_payload(path: tuple[str, ...], value: Any) -> PaymentPayload:
    payload_dict = make_permit2_payload_dict()
    target = payload_dict
    for key in path[:-1]:
        target = target[key]
    if value is _MISSING:
        del target[path[-1]]
    else:
        target[path[-1]] = value
    return make_payment_payload(payload_dict=payload_dict)


class MockFacilitatorSigner:
    """Mock signer for permit2 facilitator tests."""

    def __init__(
        self,
        *,
        sig_valid: bool = True,
        allowance: int = int(AMOUNT) * 2,
        balance: int = int(AMOUNT) * 10,
        tx_success: bool = True,
    ):
        self._sig_valid = sig_valid
        self._allowance = allowance
        self._balance = balance
        self._tx_success = tx_success
        self.write_calls: list[tuple] = []

    def get_addresses(self) -> list[str]:
        return [FACILITATOR]

    def read_contract(self, address: str, abi: list[dict], function_name: str, *args) -> Any:
        if function_name == "allowance":
            return self._allowance
        if function_name == "balanceOf":
            return self._balance
        raise AssertionError(f"unexpected read_contract: {function_name}")

    def verify_typed_data(self, *args: Any, **kwargs: Any) -> bool:
        return self._sig_valid

    def write_contract(
        self,
        address: str,
        abi: list[dict],
        function_name: str,
        *args,
        data_suffix: str | None = None,
    ) -> str:
        self.write_calls.append((address, function_name, args))
        return "0x" + "ab" * 32

    def send_transaction(self, to: str, data: bytes) -> str:
        return "0x" + "cd" * 32

    def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
        status = 1 if self._tx_success else 0
        return TransactionReceipt(status=status, block_number=1, tx_hash=tx_hash)

    def get_balance(self, address: str, token_address: str) -> int:
        return self._balance

    def get_chain_id(self) -> int:
        return 84532

    def get_code(self, address: str) -> bytes:
        # Token contract is always deployed; other addresses (payer) default to EOA.
        if address.lower() == TOKEN_ADDRESS.lower():
            return b"\x60"
        return b""


class _CountingAssetCodeSigner(MockFacilitatorSigner):
    """Counts get_code calls for the payment token."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.asset_get_code_calls = 0

    def get_code(self, address: str) -> bytes:
        if address.lower() == TOKEN_ADDRESS.lower():
            self.asset_get_code_calls += 1
        return super().get_code(address)


class _PayerCodeFailingSigner(MockFacilitatorSigner):
    """Fails get_code for the payer, the way an overloaded RPC node fails a single call."""

    def get_code(self, address: str) -> bytes:
        if address.lower() == PAYER.lower():
            raise ConnectionError("HTTP request failed. Status: 503")
        return super().get_code(address)


class _ContractPayerSigner(MockFacilitatorSigner):
    """Payer is a deployed contract whose isValidSignature call raises ``is_valid_signature_error``.

    Also counts get_code calls for the payer.
    """

    def __init__(self, *args, is_valid_signature_error: Exception | None = None, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._is_valid_signature_error = is_valid_signature_error
        self.payer_get_code_calls = 0

    def read_contract(self, address: str, abi: list[dict], function_name: str, *args) -> Any:
        if function_name == "isValidSignature" and self._is_valid_signature_error:
            raise self._is_valid_signature_error
        return super().read_contract(address, abi, function_name, *args)

    def get_code(self, address: str) -> bytes:
        if address.lower() == PAYER.lower():
            self.payer_get_code_calls += 1
            return b"\x60"
        return super().get_code(address)


class _ReceiptTimeoutSigner(MockFacilitatorSigner):
    """Signer whose broadcast never confirms in time (settlement_pending)."""

    def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
        raise TimeoutError("rpc: timeout waiting for receipt")


# ============================================================================
# Type detection tests
# ============================================================================


class TestIsPermit2Payload:
    def test_detects_permit2_payload(self):
        payload = make_permit2_payload_dict()
        assert is_permit2_payload(payload) is True

    def test_rejects_eip3009_payload(self):
        payload = {"authorization": {"from": PAYER}, "signature": "0x"}
        assert is_permit2_payload(payload) is False

    def test_rejects_empty_dict(self):
        assert is_permit2_payload({}) is False


# ============================================================================
# ExactPermit2Payload serialization
# ============================================================================


class TestExactPermit2PayloadSerialization:
    def test_to_dict_and_from_dict_roundtrip(self):
        auth = make_permit2_authorization()
        original = ExactPermit2Payload(permit2_authorization=auth, signature="0x" + "ff" * 65)

        d = original.to_dict()
        restored = ExactPermit2Payload.from_dict(d)

        assert restored.permit2_authorization.from_address == auth.from_address
        assert restored.permit2_authorization.spender == auth.spender
        assert restored.permit2_authorization.nonce == auth.nonce
        assert restored.permit2_authorization.deadline == auth.deadline
        assert restored.permit2_authorization.permitted.token == auth.permitted.token
        assert restored.permit2_authorization.permitted.amount == auth.permitted.amount
        assert restored.permit2_authorization.witness.to == auth.witness.to
        assert restored.permit2_authorization.witness.valid_after == auth.witness.valid_after
        assert restored.signature == original.signature

    def test_to_dict_keys_are_camel_case(self):
        auth = make_permit2_authorization()
        payload = ExactPermit2Payload(permit2_authorization=auth, signature="0xsig")
        d = payload.to_dict()

        assert "permit2Authorization" in d
        p2 = d["permit2Authorization"]
        assert "from" in p2
        assert "permitted" in p2
        assert "spender" in p2
        assert "nonce" in p2
        assert "deadline" in p2
        assert "witness" in p2
        assert "to" in p2["witness"]
        assert "validAfter" in p2["witness"]


# ============================================================================
# Facilitator verify_permit2 tests
# ============================================================================


class TestVerifyPermit2:
    def _make_facilitator(self, **kwargs) -> ExactEvmFacilitatorScheme:
        signer = MockFacilitatorSigner(**kwargs)
        return ExactEvmFacilitatorScheme(signer)

    def _verify(self, facilitator: ExactEvmFacilitatorScheme, **payload_kwargs):
        payload = make_payment_payload(**payload_kwargs)
        requirements = make_requirements()
        return facilitator.verify(payload, requirements)

    def test_verify_accepts_valid_payment(self):
        facilitator = self._make_facilitator(sig_valid=True)
        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = self._verify(facilitator)
        assert result.is_valid is True
        assert result.payer == PAYER

    def test_verify_rejects_wrong_scheme(self):
        facilitator = self._make_facilitator()
        payload = make_payment_payload(accepted_scheme="upto")
        requirements = make_requirements()
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_UNSUPPORTED_SCHEME

    def test_verify_rejects_network_mismatch(self):
        facilitator = self._make_facilitator()
        payload = make_payment_payload(accepted_network="eip155:8453")
        requirements = make_requirements(network="eip155:84532")
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_NETWORK_MISMATCH

    def test_verify_rejects_invalid_spender(self):
        facilitator = self._make_facilitator()
        auth = make_permit2_authorization(spender="0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        requirements = make_requirements()
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_INVALID_SPENDER

    def test_verify_invalid_spender_does_not_check_asset_contract(self):
        reset_asset_contract_cache()
        signer = _CountingAssetCodeSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        auth = make_permit2_authorization(spender="0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        result = facilitator.verify(payload, make_requirements())
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_INVALID_SPENDER
        assert signer.asset_get_code_calls == 0

    def test_verify_rejects_recipient_mismatch(self):
        facilitator = self._make_facilitator()
        wrong_recipient = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
        auth = make_permit2_authorization(witness_to=wrong_recipient)
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        requirements = make_requirements(pay_to=RECIPIENT)
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_RECIPIENT_MISMATCH

    def test_verify_rejects_expired_deadline(self):
        facilitator = self._make_facilitator()
        auth = make_permit2_authorization(deadline_offset=-100)  # expired
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        requirements = make_requirements()
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_DEADLINE_EXPIRED

    def test_verify_rejects_valid_after_in_future(self):
        facilitator = self._make_facilitator()
        auth = make_permit2_authorization(valid_after_offset=3600)  # 1 hour from now
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        requirements = make_requirements()
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_NOT_YET_VALID

    @pytest.mark.parametrize(
        "amount",
        ["1e4", "10000.0", "0x2710", "0.01", "1_000", "+1000", " 1000 "],
    )
    def test_rejects_non_canonical_required_amount(self, amount: str):
        facilitator = self._make_facilitator()

        result = facilitator.verify(make_payment_payload(), make_requirements(amount=amount))

        assert result.is_valid is False
        assert result.invalid_reason == "invalid_exact_evm_required_amount"

    def test_verify_rejects_amount_mismatch(self):
        facilitator = self._make_facilitator()
        auth = make_permit2_authorization(amount="999")  # wrong amount
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        requirements = make_requirements(amount=AMOUNT)
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_AMOUNT_MISMATCH

    def test_verify_rejects_token_mismatch(self):
        facilitator = self._make_facilitator()
        wrong_token = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef"
        auth = make_permit2_authorization(token=wrong_token)
        payload = make_payment_payload(payload_dict=make_permit2_payload_dict(auth))
        requirements = make_requirements()
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_TOKEN_MISMATCH

    def test_verify_rejects_invalid_signature(self):
        facilitator = self._make_facilitator()
        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=False,
        ):
            result = self._verify(facilitator)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_INVALID_SIGNATURE

    def test_verify_rejects_missing_signature(self):
        facilitator = self._make_facilitator()
        auth = make_permit2_authorization()
        payload_dict = ExactPermit2Payload(permit2_authorization=auth, signature=None).to_dict()
        payload = make_payment_payload(payload_dict=payload_dict)
        requirements = make_requirements()
        result = facilitator.verify(payload, requirements)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_INVALID_SIGNATURE

    def test_verify_rejects_insufficient_allowance(self):
        facilitator = self._make_facilitator(allowance=0)
        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = self._verify(facilitator)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_ALLOWANCE_REQUIRED

    def test_verify_rejects_insufficient_balance(self):
        facilitator = self._make_facilitator(allowance=int(AMOUNT) * 10, balance=0)
        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = self._verify(facilitator)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_INSUFFICIENT_BALANCE

    def test_verify_reports_failed_payer_code_lookup(self):
        # A failed payer code lookup decided nothing about the signature
        facilitator = ExactEvmFacilitatorScheme(_PayerCodeFailingSigner())
        result = self._verify(facilitator)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_FAILED_TO_VERIFY_SIGNATURE
        assert result.invalid_message == "payer signature lookup failed"

    @pytest.mark.parametrize(
        "error",
        [
            ConnectionError("HTTP request failed. Status: 503"),
            requests.exceptions.HTTPError("429 Client Error: Too Many Requests"),
            requests.exceptions.HTTPError("502 Server Error: upstream said execution reverted"),
            requests.exceptions.HTTPError("429 Client Error: Too Many Requests: no data"),
            requests.exceptions.HTTPError("503 Server Error: insufficient data"),
            ConnectionError("HTTP 502: no data from proxy"),
            Web3RPCError("{'code': -32005, 'message': 'rate limit exceeded'}"),
        ],
    )
    def test_verify_reports_unavailable_is_valid_signature_call(self, error):
        # An isValidSignature call that gets no contract answer is an RPC failure, whatever its text
        signer = _ContractPayerSigner(is_valid_signature_error=error)
        result = self._verify(ExactEvmFacilitatorScheme(signer))
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_FAILED_TO_VERIFY_SIGNATURE
        assert result.invalid_message == "payer signature lookup failed"
        assert signer.payer_get_code_calls == 1

    @pytest.mark.parametrize(
        "error",
        [
            Exception("execution reverted"),
            # The exceptions web3 raises when the wallet answers; only the first mentions a revert
            ContractLogicError("execution reverted: bad signature", data="0x08c379a0"),
            ContractCustomError("0x8baa579f", data="0x8baa579f"),
            ContractPanicError(
                "Panic error 0x01: Assert evaluates to false.",
                data="0x4e487b71" + "00" * 31 + "01",
            ),
            BadFunctionCallOutput(
                "Could not transact with/call contract function, is contract deployed "
                "correctly and chain synced?"
            ),
        ],
    )
    def test_verify_rejects_contract_answer_from_is_valid_signature(self, error):
        signer = _ContractPayerSigner(is_valid_signature_error=error)
        result = self._verify(ExactEvmFacilitatorScheme(signer))
        assert result.is_valid is False
        assert result.invalid_reason == ERR_PERMIT2_INVALID_SIGNATURE

    def test_verify_rejects_eoa_asset(self):
        # Asset address with no bytecode must be rejected after signature work.
        # The mock returns non-empty code for TOKEN_ADDRESS by default; override to EOA.
        # Other tests share TOKEN_ADDRESS but model it as deployed, and positive asset checks are
        # cached process-wide, so drop those entries to force a real get_code here.
        reset_asset_contract_cache()

        class _EOAAssetSigner(MockFacilitatorSigner):
            def get_code(self, address: str) -> bytes:
                return b""  # all addresses, including token, are EOAs

        facilitator = ExactEvmFacilitatorScheme(_EOAAssetSigner())
        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = self._verify(facilitator)
        assert result.is_valid is False
        assert result.invalid_reason == ERR_ASSET_NOT_DEPLOYED_CONTRACT

    @pytest.mark.parametrize(("path", "value"), MALFORMED_PERMIT2_PAYLOADS)
    def test_verify_rejects_malformed_payload(self, path, value):
        facilitator = self._make_facilitator()

        result = facilitator.verify(make_malformed_payload(path, value), make_requirements())

        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_PAYLOAD
        assert result.invalid_message.startswith(f"{'.'.join(path)} must be ")

    def test_verify_malformed_payload_reports_payer(self):
        facilitator = self._make_facilitator()
        payload = make_malformed_payload(("permit2Authorization", "deadline"), "abc")

        result = facilitator.verify(payload, make_requirements())

        assert result.invalid_reason == ERR_INVALID_PAYLOAD
        assert result.payer == PAYER


# ============================================================================
# Facilitator settle_permit2 tests
# ============================================================================


class TestSettlePermit2:
    def _make_facilitator(self, **kwargs) -> ExactEvmFacilitatorScheme:
        signer = MockFacilitatorSigner(**kwargs)
        return ExactEvmFacilitatorScheme(signer)

    def test_settle_calls_proxy_contract(self):
        signer = MockFacilitatorSigner(sig_valid=True)
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()
        requirements = make_requirements()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, requirements)

        assert result.success is True
        assert len(signer.write_calls) == 1
        address, function_name, _ = signer.write_calls[0]
        assert address == X402_EXACT_PERMIT2_PROXY_ADDRESS
        assert function_name == "settle"

    def test_settle_returns_transaction_hash(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()
        requirements = make_requirements()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, requirements)

        assert result.success is True
        assert result.transaction is not None
        assert len(result.transaction) > 0

    @pytest.mark.parametrize(
        "amount",
        ["1e4", "10000.0", "0x2710", "0.01", "1_000", "+1000", " 1000 "],
    )
    def test_settle_rejects_non_canonical_required_amount(self, amount: str):
        facilitator = self._make_facilitator()

        result = facilitator.settle(make_payment_payload(), make_requirements(amount=amount))

        assert result.success is False
        assert result.error_reason == "invalid_exact_evm_required_amount"

    def test_settle_fails_if_verify_fails(self):
        facilitator = self._make_facilitator(allowance=0)
        payload = make_payment_payload()
        requirements = make_requirements()
        result = facilitator.settle(payload, requirements)
        assert result.success is False

    def test_settle_fails_on_transaction_failure(self):
        signer = MockFacilitatorSigner(tx_success=False)
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()
        requirements = make_requirements()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, requirements)

        assert result.success is False

    def test_settle_receipt_wait_failure_returns_settlement_pending(self):
        signer = _ReceiptTimeoutSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()
        requirements = make_requirements()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, requirements)

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == "0x" + "ab" * 32  # broadcast tx hash from write_contract

    def test_settle_receipt_wait_type_error_returns_settlement_pending(self):
        class _BrokenSigner(MockFacilitatorSigner):
            def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
                raise TypeError("wait_for_transaction_receipt() missing 1 required argument")

        signer = _BrokenSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == "0x" + "ab" * 32

    def test_cache_miss_broadcast_success_leaves_store_empty(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is True
        assert facilitator._pending_store.entries == {}

    def test_cache_miss_wait_failure_populates_store_with_broadcast_hash(self):
        signer = _ReceiptTimeoutSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        signature = payload.payload["signature"]
        assert facilitator._pending_store.get(signature) == result.transaction

    def test_cache_hit_skips_verify_and_broadcast_then_reconciles_success(self):
        signer = _ReceiptTimeoutSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            first = facilitator.settle(payload, make_requirements())
        assert first.success is False
        write_calls_after_first = len(signer.write_calls)

        signer.wait_for_transaction_receipt = lambda tx_hash: TransactionReceipt(
            status=1, block_number=1, tx_hash=tx_hash
        )

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils.verify_permit2",
            side_effect=AssertionError("verify must be skipped on a pending-store hit"),
        ):
            second = facilitator.settle(payload, make_requirements())

        assert second.success is True
        assert second.transaction == first.transaction
        assert len(signer.write_calls) == write_calls_after_first  # no second broadcast
        assert facilitator._pending_store.entries == {}

    def test_cache_hit_still_unconfirmed_returns_settlement_pending_again(self):
        signer = _ReceiptTimeoutSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            first = facilitator.settle(payload, make_requirements())
            second = facilitator.settle(payload, make_requirements())

        assert second.success is False
        assert second.error_reason == ERR_SETTLEMENT_PENDING
        assert second.transaction == first.transaction
        assert len(signer.write_calls) == 1  # never re-broadcast

    def test_verify_only_failure_is_terminal_and_never_touches_store(self):
        facilitator = self._make_facilitator(allowance=0)

        result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is False
        assert facilitator._pending_store.entries == {}

    def test_settle_invalid_broadcast_hash_is_terminal(self):
        # settlement_pending needs the broadcast hash to be actionable, so a signer that
        # reports success without a usable hash must fail terminally.
        class _InvalidHashSigner(MockFacilitatorSigner):
            def write_contract(self, *args: Any, **kwargs: Any) -> str:
                return "0xnothash"

            def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
                raise AssertionError("must not wait on an invalid transaction hash")

        facilitator = ExactEvmFacilitatorScheme(_InvalidHashSigner())

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_TRANSACTION_FAILED
        assert result.transaction == ""

    def test_settle_erc20_approval_invalid_settlement_hash_returned_without_error(self):
        # Malformed final hash without error must not proceed to receipt wait.
        from x402.extensions.erc20_approval_gas_sponsoring import (
            Erc20ApprovalGasSponsoringInfo,
        )
        from x402.mechanisms.evm.exact.permit2_utils import (
            _settle_permit2_with_erc20_approval,
        )

        class _InvalidHashExtensionSigner:
            def send_transactions(self, transactions: list[Any]) -> list[str]:
                return ["0xapproval"]

        permit2_payload = ExactPermit2Payload(
            permit2_authorization=make_permit2_authorization(),
            signature="0x" + "aa" * 65,
        )
        erc20_info = Erc20ApprovalGasSponsoringInfo(
            from_address=PAYER,
            asset=TOKEN_ADDRESS,
            spender=X402_EXACT_PERMIT2_PROXY_ADDRESS,
            amount=str(2**256 - 1),
            signed_transaction="0x" + "ff" * 100,
            version="1",
        )

        result = _settle_permit2_with_erc20_approval(
            _InvalidHashExtensionSigner(), make_payment_payload(), permit2_payload, erc20_info
        )

        assert result.success is False
        assert result.error_reason == ERR_ERC20_APPROVAL_BROADCAST_FAILED
        assert result.transaction == ""

    def test_settle_erc20_approval_atomic_bundle_single_hash_succeeds(self):
        from x402.extensions.erc20_approval_gas_sponsoring import (
            Erc20ApprovalGasSponsoringInfo,
        )
        from x402.mechanisms.evm.exact.permit2_utils import (
            _settle_permit2_with_erc20_approval,
        )

        bundle_hash = "0x" + "ef" * 32

        class _AtomicBundleExtensionSigner:
            def send_transactions(self, transactions: list[Any]) -> list[str]:
                return [bundle_hash]

            def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
                return TransactionReceipt(status=1, block_number=1, tx_hash=tx_hash)

        permit2_payload = ExactPermit2Payload(
            permit2_authorization=make_permit2_authorization(),
            signature="0x" + "aa" * 65,
        )
        erc20_info = Erc20ApprovalGasSponsoringInfo(
            from_address=PAYER,
            asset=TOKEN_ADDRESS,
            spender=X402_EXACT_PERMIT2_PROXY_ADDRESS,
            amount=str(2**256 - 1),
            signed_transaction="0x" + "ff" * 100,
            version="1",
        )

        result = _settle_permit2_with_erc20_approval(
            _AtomicBundleExtensionSigner(), make_payment_payload(), permit2_payload, erc20_info
        )

        assert result.success is True
        assert result.transaction == bundle_hash

    def test_settle_erc20_approval_extension_receipt_wait_failure_returns_settlement_pending(
        self,
    ):
        from x402.extensions.erc20_approval_gas_sponsoring import (
            Erc20ApprovalGasSponsoringInfo,
        )
        from x402.mechanisms.evm.exact.permit2_utils import (
            _settle_permit2_with_erc20_approval,
        )

        settle_hash = "0x" + "ef" * 32

        class _ReceiptTimeoutExtensionSigner:
            def send_transactions(self, transactions: list[Any]) -> list[str]:
                return ["0x" + "11" * 32, settle_hash]

            def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
                raise TimeoutError("rpc: timeout waiting for receipt")

        permit2_payload = ExactPermit2Payload(
            permit2_authorization=make_permit2_authorization(),
            signature="0x" + "aa" * 65,
        )
        erc20_info = Erc20ApprovalGasSponsoringInfo(
            from_address=PAYER,
            asset=TOKEN_ADDRESS,
            spender=X402_EXACT_PERMIT2_PROXY_ADDRESS,
            amount=str(2**256 - 1),
            signed_transaction="0x" + "ff" * 100,
            version="1",
        )

        result = _settle_permit2_with_erc20_approval(
            _ReceiptTimeoutExtensionSigner(),
            make_payment_payload(),
            permit2_payload,
            erc20_info,
        )

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == settle_hash

    @pytest.mark.parametrize(("path", "value"), MALFORMED_PERMIT2_PAYLOADS)
    def test_settle_rejects_malformed_payload(self, path, value):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(make_malformed_payload(path, value), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_INVALID_PAYLOAD
        assert result.error_message.startswith(f"{'.'.join(path)} must be ")
        assert result.network == NETWORK
        assert signer.write_calls == []


# ============================================================================
# Client routing tests
# ============================================================================


class TestClientPermit2Routing:
    def test_routes_to_permit2_when_asset_transfer_method_is_permit2(self):
        mock_signer = MagicMock()
        mock_signer.address = PAYER
        mock_signer.sign_typed_data.return_value = b"\x00" * 65

        client_scheme = ExactEvmClientScheme(mock_signer)
        requirements = make_requirements()

        result = client_scheme.create_payment_payload(requirements)

        assert "permit2Authorization" in result
        assert "authorization" not in result
        assert result["permit2Authorization"]["from"] == PAYER
        assert result["permit2Authorization"]["spender"] == X402_EXACT_PERMIT2_PROXY_ADDRESS

    def test_routes_to_eip3009_when_no_asset_transfer_method(self):
        mock_signer = MagicMock()
        mock_signer.address = PAYER
        mock_signer.sign_typed_data.return_value = b"\x00" * 65

        client_scheme = ExactEvmClientScheme(mock_signer)
        requirements = PaymentRequirements(
            scheme="exact",
            network=NETWORK,
            asset=TOKEN_ADDRESS,
            amount=AMOUNT,
            pay_to=RECIPIENT,
            max_timeout_seconds=3600,
            extra={"name": "USD Coin", "version": "2"},
        )

        result = client_scheme.create_payment_payload(requirements)

        assert "authorization" in result
        assert "permit2Authorization" not in result

    def test_permit2_payload_has_correct_structure(self):
        mock_signer = MagicMock()
        mock_signer.address = PAYER
        mock_signer.sign_typed_data.return_value = b"\xff" * 65

        client_scheme = ExactEvmClientScheme(mock_signer)
        requirements = make_requirements()

        result = client_scheme.create_payment_payload(requirements)

        p2 = result["permit2Authorization"]
        assert p2["from"] == PAYER
        assert p2["spender"] == X402_EXACT_PERMIT2_PROXY_ADDRESS
        assert p2["witness"]["to"] == RECIPIENT
        assert "nonce" in p2
        assert "deadline" in p2
        assert "permitted" in p2
        assert p2["permitted"]["token"] == TOKEN_ADDRESS
        assert p2["permitted"]["amount"] == AMOUNT


# ============================================================================
# Extension-aware verify tests
# ============================================================================


class TestVerifyPermit2WithExtensions:
    """Tests for verify_permit2 with gas sponsoring extension fallbacks."""

    def _make_facilitator(self, **kwargs) -> ExactEvmFacilitatorScheme:
        signer = MockFacilitatorSigner(**kwargs)
        return ExactEvmFacilitatorScheme(signer)

    def test_verify_accepts_with_eip2612_extension_when_allowance_insufficient(self):
        """When allowance is 0 but valid EIP-2612 extension is present, verify passes."""
        from x402.extensions.eip2612_gas_sponsoring import EIP2612_GAS_SPONSORING_KEY
        from x402.mechanisms.evm.constants import PERMIT2_ADDRESS

        facilitator = self._make_facilitator(allowance=0, sig_valid=True)

        now = int(time.time())
        eip2612_info = {
            "from": PAYER,
            "asset": TOKEN_ADDRESS,
            "spender": PERMIT2_ADDRESS,
            "amount": str(2**256 - 1),
            "nonce": "0",
            "deadline": str(now + 3600),
            "signature": "0x" + "aa" * 65,
            "version": "1",
        }

        payload_dict = make_permit2_payload_dict()
        payload = PaymentPayload(
            x402_version=2,
            resource=ResourceInfo(
                url="http://example.com/test",
                description="Test",
                mime_type="application/json",
            ),
            accepted=PaymentRequirements(
                scheme="exact",
                network=NETWORK,
                asset=TOKEN_ADDRESS,
                amount=AMOUNT,
                pay_to=RECIPIENT,
                max_timeout_seconds=3600,
                extra={"assetTransferMethod": "permit2"},
            ),
            payload=payload_dict,
            extensions={EIP2612_GAS_SPONSORING_KEY: {"info": eip2612_info}},
        )
        requirements = make_requirements()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.verify(payload, requirements)

        assert result.is_valid is True

    def test_verify_rejects_with_invalid_eip2612_extension(self):
        """When allowance is 0 and EIP-2612 extension has wrong spender, verify fails."""
        from x402.extensions.eip2612_gas_sponsoring import EIP2612_GAS_SPONSORING_KEY

        facilitator = self._make_facilitator(allowance=0, sig_valid=True)

        now = int(time.time())
        eip2612_info = {
            "from": PAYER,
            "asset": TOKEN_ADDRESS,
            "spender": "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
            "amount": str(2**256 - 1),
            "nonce": "0",
            "deadline": str(now + 3600),
            "signature": "0x" + "aa" * 65,
            "version": "1",
        }

        payload_dict = make_permit2_payload_dict()
        payload = PaymentPayload(
            x402_version=2,
            resource=ResourceInfo(
                url="http://example.com/test",
                description="Test",
                mime_type="application/json",
            ),
            accepted=PaymentRequirements(
                scheme="exact",
                network=NETWORK,
                asset=TOKEN_ADDRESS,
                amount=AMOUNT,
                pay_to=RECIPIENT,
                max_timeout_seconds=3600,
                extra={"assetTransferMethod": "permit2"},
            ),
            payload=payload_dict,
            extensions={EIP2612_GAS_SPONSORING_KEY: {"info": eip2612_info}},
        )
        requirements = make_requirements()

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.verify(payload, requirements)

        assert result.is_valid is False
        assert "spender_not_permit2" in result.invalid_reason


def _eip2612_extension(signature: str) -> dict[str, Any]:
    now = int(time.time())
    return {
        EIP2612_GAS_SPONSORING_KEY: {
            "info": {
                "from": PAYER,
                "asset": TOKEN_ADDRESS,
                "spender": PERMIT2_ADDRESS,
                "amount": str(2**256 - 1),
                "nonce": "0",
                "deadline": str(now + 3600),
                "signature": signature,
                "version": "1",
            }
        }
    }


def _permit2612_components(call_args: tuple[Any, ...]) -> tuple[bytes, bytes, int]:
    permit = call_args[0]
    return permit[2], permit[3], permit[4]


class TestEip2612RecoveryByte:
    @pytest.mark.parametrize(
        ("signature", "expected_v"),
        [
            pytest.param("aa" * 64 + "00", 27, id="raw-0"),
            pytest.param("aa" * 64 + "01", 28, id="raw-1"),
            pytest.param("0x" + "aa" * 64 + "00", 27, id="prefixed-raw-0"),
            pytest.param("aa" * 64 + "1b", 27, id="v-27"),
            pytest.param("aa" * 64 + "1c", 28, id="v-28"),
            pytest.param("0x" + "aa" * 64 + "1b", 27, id="prefixed-v-27"),
        ],
    )
    def test_exact_settle_normalizes_recovery_byte(self, signature: str, expected_v: int):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload().model_copy(
            update={"extensions": _eip2612_extension(signature)}
        )

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, make_requirements())

        assert result.success is True
        assert len(signer.write_calls) == 1
        _address, function_name, args = signer.write_calls[0]
        assert function_name == "settleWithPermit"
        r, s, v = _permit2612_components(args)
        assert r == bytes.fromhex("aa" * 32)
        assert s == bytes.fromhex("aa" * 32)
        assert v == expected_v

    def test_exact_settle_rejects_short_eip2612_signature(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload().model_copy(
            update={"extensions": _eip2612_extension("0xab")}
        )

        with patch(
            "x402.mechanisms.evm.exact.permit2_utils._verify_permit2_signature",
            return_value=True,
        ):
            result = facilitator.settle(payload, make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_TRANSACTION_FAILED
        assert result.error_message is not None
        assert "65 bytes" in result.error_message
        assert signer.write_calls == []
