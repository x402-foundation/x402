"""Tests for the exact EVM facilitator's simulation-based verification flow."""

from __future__ import annotations

import time
from json import JSONDecodeError
from unittest.mock import patch

import pytest
import requests
from eth_account import Account
from eth_keys.constants import SECPK1_N
from web3.exceptions import (
    ContractCustomError,
    ContractLogicError,
    ContractPanicError,
    Web3RPCError,
)

try:
    from eth_abi import encode as abi_encode
except ImportError:
    pytest.skip("eth-abi not available", allow_module_level=True)

from x402.mechanisms.evm import ERC6492_MAGIC_VALUE, get_default_asset
from x402.mechanisms.evm.asset_cache import reset_asset_contract_cache
from x402.mechanisms.evm.constants import (
    ERR_ASSET_NOT_DEPLOYED_CONTRACT,
    ERR_AUTHORIZATION_VALUE_MISMATCH,
    ERR_FACTORY_NOT_ALLOWED,
    ERR_FAILED_TO_VERIFY_SIGNATURE,
    ERR_INSUFFICIENT_BALANCE,
    ERR_INVALID_PAYLOAD,
    ERR_INVALID_SIGNATURE,
    ERR_NONCE_ALREADY_USED,
    ERR_SETTLEMENT_PENDING,
    ERR_TOKEN_NAME_MISMATCH,
    ERR_TOKEN_VERSION_MISMATCH,
    ERR_TRANSACTION_SIMULATION_FAILED,
    ERR_UNDEPLOYED_SMART_WALLET,
)
from x402.mechanisms.evm.exact import (
    ExactEvmClientScheme,
    ExactEvmFacilitatorScheme,
    ExactEvmSchemeConfig,
)
from x402.mechanisms.evm.exact.v1.client import ExactEvmSchemeV1 as ExactEvmClientSchemeV1
from x402.mechanisms.evm.exact.v1.facilitator import ExactEvmSchemeV1
from x402.mechanisms.evm.types import TransactionReceipt
from x402.schemas import PaymentPayload, PaymentRequirements, ResourceInfo
from x402.schemas.v1 import PaymentPayloadV1, PaymentRequirementsV1

NETWORK = "eip155:8453"
TOKEN_ADDRESS = get_default_asset(NETWORK)["asset"]
PAYER = "0x1234567890123456789012345678901234567890"
RECIPIENT = "0x0987654321098765432109876543210987654321"
FACILITATOR = "0x1111111111111111111111111111111111111111"
FACTORY = "0x2222222222222222222222222222222222222222"
NONCE = "0x" + "11" * 32


def make_payment_payload(
    *,
    signature: str = "0x" + "00" * 65,
    accepted_scheme: str = "exact",
    accepted_network: str = NETWORK,
    pay_to: str = RECIPIENT,
    amount: str = "100000",
    extra: dict | None = None,
    authorization_overrides: dict | None = None,
) -> PaymentPayload:
    now = int(time.time())
    authorization = {
        "from": PAYER,
        "to": RECIPIENT,
        "value": amount,
        "validAfter": str(now - 60),
        "validBefore": str(now + 600),
        "nonce": NONCE,
    }
    if authorization_overrides:
        authorization.update(authorization_overrides)

    return PaymentPayload(
        x402_version=2,
        resource=ResourceInfo(
            url="http://example.com/protected",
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
            extra=extra if extra is not None else {"name": "USD Coin", "version": "2"},
        ),
        payload={"authorization": authorization, "signature": signature},
    )


def make_requirements(
    *,
    scheme: str = "exact",
    network: str = NETWORK,
    amount: str = "100000",
    pay_to: str = RECIPIENT,
    extra: dict | None = None,
) -> PaymentRequirements:
    return PaymentRequirements(
        scheme=scheme,
        network=network,
        asset=TOKEN_ADDRESS,
        amount=amount,
        pay_to=pay_to,
        max_timeout_seconds=3600,
        extra=extra if extra is not None else {"name": "USD Coin", "version": "2"},
    )


_MISSING = object()

# (parent, key, value): set payload[parent][key] (or payload[key] when parent is None);
# _MISSING deletes the key.
MALFORMED_EIP3009_PAYLOADS = [
    pytest.param(None, "authorization", _MISSING, id="authorization_missing"),
    pytest.param(None, "authorization", "oops", id="authorization_not_object"),
    pytest.param(None, "signature", 123, id="signature_not_string"),
    pytest.param("authorization", "from", _MISSING, id="from_missing"),
    pytest.param("authorization", "value", _MISSING, id="value_missing"),
    pytest.param("authorization", "value", "abc", id="value_not_numeric"),
    pytest.param("authorization", "value", None, id="value_null"),
    pytest.param("authorization", "value", 100000, id="value_json_number"),
    pytest.param("authorization", "value", "-1", id="value_negative"),
    pytest.param("authorization", "value", "1" * 5000, id="value_over_int_digit_limit"),
    pytest.param("authorization", "value", str(2**256), id="value_above_uint256"),
    pytest.param("authorization", "validBefore", _MISSING, id="valid_before_missing"),
    pytest.param("authorization", "validBefore", "9" * 79, id="valid_before_too_long"),
    pytest.param("authorization", "validAfter", [], id="valid_after_not_string"),
    pytest.param("authorization", "to", 123, id="to_not_string"),
    pytest.param("authorization", "nonce", 123, id="nonce_not_string"),
    pytest.param("authorization", "nonce", "zz", id="nonce_not_hex"),
    pytest.param("authorization", "nonce", "0x0001", id="nonce_not_32_bytes"),
]


def malformed_field(parent: str | None, key: str) -> str:
    return key if parent is None else f"{parent}.{key}"


def make_malformed_payload(parent: str | None, key: str, value, make=None):
    payload = (make or make_payment_payload)()
    target = payload.payload if parent is None else payload.payload[parent]
    if value is _MISSING:
        del target[key]
    else:
        target[key] = value
    return payload


def make_payment_payload_v1(
    *,
    signature: str = "0x" + "00" * 65,
    scheme: str = "exact",
    network: str = "base",
    pay_to: str = RECIPIENT,
    amount: str = "100000",
    extra: dict | None = None,
    authorization_overrides: dict | None = None,
) -> PaymentPayloadV1:
    now = int(time.time())
    authorization = {
        "from": PAYER,
        "to": RECIPIENT,
        "value": amount,
        "validAfter": str(now - 60),
        "validBefore": str(now + 600),
        "nonce": NONCE,
    }
    if authorization_overrides:
        authorization.update(authorization_overrides)

    return PaymentPayloadV1(
        x402_version=1,
        scheme=scheme,
        network=network,
        payload={"authorization": authorization, "signature": signature},
    )


def make_requirements_v1(
    *,
    scheme: str = "exact",
    network: str = "base",
    amount: str = "100000",
    pay_to: str = RECIPIENT,
    extra: dict | None = None,
) -> PaymentRequirementsV1:
    return PaymentRequirementsV1(
        scheme=scheme,
        network=network,
        asset=TOKEN_ADDRESS,
        max_amount_required=amount,
        pay_to=pay_to,
        max_timeout_seconds=3600,
        resource="http://example.com/protected",
        extra=extra if extra is not None else {"name": "USD Coin", "version": "2"},
    )


def encode_result(abi_type: str, value):
    return abi_encode([abi_type], [value])


def make_diagnostic_results(
    *,
    balance: int = 100000,
    name: str = "USD Coin",
    version: str = "2",
    nonce_used: bool = False,
    authorization_state_supported: bool = True,
) -> list[tuple[bool, bytes]]:
    return [
        (True, encode_result("uint256", balance)),
        (True, encode_result("string", name)),
        (True, encode_result("string", version)),
        (
            authorization_state_supported,
            encode_result("bool", nonce_used) if authorization_state_supported else b"",
        ),
    ]


def make_erc6492_signature(inner_signature: bytes) -> str:
    payload = abi_encode(
        ["address", "bytes", "bytes"], [FACTORY, b"\xde\xad\xbe\xef", inner_signature]
    )
    return "0x" + (payload + ERC6492_MAGIC_VALUE).hex()


def make_high_s_signature(signature_hex: str) -> str:
    signature = bytes.fromhex(signature_hex.removeprefix("0x"))
    s = int.from_bytes(signature[32:64], "big")
    v = signature[64]
    flipped_v = ((v - 27) ^ 1) + 27 if v >= 27 else v ^ 1
    high_s = SECPK1_N - s
    return "0x" + (signature[:32] + high_s.to_bytes(32, "big") + bytes([flipped_v])).hex()


class MockFacilitatorSigner:
    """Mock signer that exposes just enough behavior for facilitator tests."""

    def __init__(
        self,
        *,
        addresses: list[str] | None = None,
        typed_data_valid: bool = True,
        code: bytes = b"",
        code_by_address: dict[str, bytes] | None = None,
        transfer_simulation_should_revert: bool = False,
        is_valid_signature_error: Exception | None = None,
        is_valid_signature_result: bytes | None = None,
        write_should_revert: bool = False,
        multicall_results: list[tuple[bool, bytes]] | None = None,
        deploy_tx_hash: str = "0x" + "12" * 32,
    ):
        self._addresses = addresses or [FACILITATOR]
        self.typed_data_valid = typed_data_valid
        self.code = code
        # Default: token contract is always a deployed contract so the asset check passes.
        self._code_by_address: dict[str, bytes] = {
            TOKEN_ADDRESS.lower(): b"\x60",
        }
        if code_by_address:
            self._code_by_address.update({k.lower(): v for k, v in code_by_address.items()})
        self.transfer_simulation_should_revert = transfer_simulation_should_revert
        self.is_valid_signature_error = is_valid_signature_error
        self.is_valid_signature_result = is_valid_signature_result
        self.write_should_revert = write_should_revert
        self.multicall_results = multicall_results or []
        self.deploy_tx_hash = deploy_tx_hash
        self.transfer_simulation_calls = 0
        self.write_calls = 0
        self.send_calls = 0
        self.get_code_calls: dict[str, int] = {}

    def get_addresses(self) -> list[str]:
        return self._addresses

    def read_contract(self, address: str, abi: list[dict], function_name: str, *args):
        if function_name == "tryAggregate":
            return self.multicall_results

        if function_name == "transferWithAuthorization":
            self.transfer_simulation_calls += 1
            if self.transfer_simulation_should_revert:
                raise RuntimeError("simulation reverted")
            return None

        if function_name == "isValidSignature":
            if self.is_valid_signature_error is not None:
                raise self.is_valid_signature_error
            if self.is_valid_signature_result is not None:
                return self.is_valid_signature_result
            # EIP-1271 support: honour typed_data_valid for contract-path verification.
            return bytes.fromhex("1626ba7e") if self.typed_data_valid else b"\x00\x00\x00\x00"

        raise AssertionError(f"unexpected read_contract call: {function_name}")

    def verify_typed_data(
        self,
        address: str,
        domain,
        types,
        primary_type: str,
        message: dict,
        signature: bytes,
    ) -> bool:
        return self.typed_data_valid

    def write_contract(
        self,
        address: str,
        abi: list[dict],
        function_name: str,
        *args,
        data_suffix: str | None = None,
    ) -> str:
        self.write_calls += 1
        if self.write_should_revert:
            raise RuntimeError("execution reverted: invalid signature")
        return "0x" + "34" * 32

    def send_transaction(self, to: str, data: bytes) -> str:
        self.send_calls += 1
        return self.deploy_tx_hash

    def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
        return TransactionReceipt(status=1, block_number=1, tx_hash=tx_hash)

    def get_balance(self, address: str, token_address: str) -> int:
        return 1_000_000_000

    def get_chain_id(self) -> int:
        return 8453

    def get_code(self, address: str) -> bytes:
        key = address.lower()
        self.get_code_calls[key] = self.get_code_calls.get(key, 0) + 1
        explicit = self._code_by_address.get(key)
        if explicit is not None:
            return explicit
        # After a factory deployment (send_transaction called), simulate that the
        # deployed wallet's bytecode is now visible on the node.
        if self.send_calls > 0 and self.code == b"":
            return b"\x60"
        return self.code


class _ReceiptTimeoutSigner(MockFacilitatorSigner):
    """Signer whose broadcast never confirms in time (settlement_pending)."""

    def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
        raise TimeoutError("rpc: timeout waiting for receipt")


class TestExactEvmSchemeConstructor:
    def test_creates_instance_with_config(self):
        signer = MockFacilitatorSigner()
        config = ExactEvmSchemeConfig(
            eip6492_allowed_factories=["0x1111111111111111111111111111111111111111"],
            simulate_in_settle=True,
        )

        facilitator = ExactEvmFacilitatorScheme(signer, config)

        assert facilitator.scheme == "exact"
        assert facilitator._config.eip6492_allowed_factories == [
            "0x1111111111111111111111111111111111111111"
        ]
        assert facilitator._config.simulate_in_settle is True

    def test_uses_provided_pending_store_instead_of_a_fresh_default(self):
        """A caller-supplied PendingSettlementStore must be the instance actually used,
        not merely accepted and ignored in favor of the default. This is what lets a
        multi-instance facilitator inject a shared, network-backed store."""
        from x402.pending_settlement_store import InMemoryPendingSettlementStore

        signer = MockFacilitatorSigner()
        custom_store = InMemoryPendingSettlementStore()

        facilitator = ExactEvmFacilitatorScheme(signer, pending_store=custom_store)

        assert facilitator._pending_store is custom_store


class TestVerify:
    def test_rejects_high_s_eoa_signature(self):
        account = Account.from_key("0x" + "a" * 64)
        requirements = make_requirements()
        inner_payload = ExactEvmClientScheme(account).create_payment_payload(requirements)
        inner_payload["signature"] = make_high_s_signature(inner_payload["signature"])
        payload = PaymentPayload(
            x402_version=2,
            resource=ResourceInfo(
                url="http://example.com/protected",
                description="Test resource",
                mime_type="application/json",
            ),
            accepted=requirements,
            payload=inner_payload,
        )

        signer = MockFacilitatorSigner()
        result = ExactEvmFacilitatorScheme(signer).verify(payload, requirements)

        assert result.is_valid is False
        assert result.invalid_reason == "invalid_exact_evm_non_canonical_signature"
        assert signer.get_code_calls.get(account.address.lower(), 0) == 1

    def test_allows_high_s_deployed_wallet_signature(self):
        account = Account.from_key("0x" + "a" * 64)
        requirements = make_requirements()
        inner_payload = ExactEvmClientScheme(account).create_payment_payload(requirements)
        inner_payload["signature"] = make_high_s_signature(inner_payload["signature"])
        payload = PaymentPayload(
            x402_version=2,
            resource=ResourceInfo(
                url="http://example.com/protected",
                description="Test resource",
                mime_type="application/json",
            ),
            accepted=requirements,
            payload=inner_payload,
        )

        signer = MockFacilitatorSigner(code=b"\x60")
        result = ExactEvmFacilitatorScheme(signer).verify(payload, requirements)

        assert result.is_valid is True
        assert signer.get_code_calls.get(account.address.lower(), 0) == 1

    def test_rejects_wrong_scheme(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(accepted_scheme="wrong"),
            make_requirements(),
        )

        assert result.is_valid is False
        assert "unsupported_scheme" in result.invalid_reason

    def test_rejects_wrong_network(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(accepted_network="eip155:1"),
            make_requirements(),
        )

        assert result.is_valid is False
        assert "network_mismatch" in result.invalid_reason

    def test_rejects_missing_eip712_domain(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(extra={}),
            make_requirements(extra={}),
        )

        assert result.is_valid is False
        assert "missing_eip712_domain" in result.invalid_reason

    def test_rejects_recipient_mismatch(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(
                authorization_overrides={"to": FACILITATOR},
                pay_to=RECIPIENT,
            ),
            make_requirements(),
        )

        assert result.is_valid is False
        assert "recipient_mismatch" in result.invalid_reason

    def test_rejects_amount_mismatch(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(amount="50000"),
            make_requirements(amount="100000"),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_AUTHORIZATION_VALUE_MISMATCH

    def test_rejects_overpayment_amount_mismatch(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(amount="150000"),
            make_requirements(amount="100000"),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_AUTHORIZATION_VALUE_MISMATCH

    @pytest.mark.parametrize(
        "amount",
        ["1e4", "10000.0", "0x2710", "0.01", "1_000", "+1000", " 1000 "],
    )
    def test_rejects_non_canonical_required_amount(self, amount: str):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())

        result = facilitator.verify(
            make_payment_payload(amount="1000"),
            make_requirements(amount=amount),
        )

        assert result.is_valid is False
        assert result.invalid_reason == "invalid_exact_evm_required_amount"

    def test_reports_name_mismatch_from_simulation_diagnostic(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            transfer_simulation_should_revert=True,
            multicall_results=make_diagnostic_results(name="Wrong Coin"),
        )
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_TOKEN_NAME_MISMATCH

    def test_reports_version_mismatch_from_simulation_diagnostic(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            transfer_simulation_should_revert=True,
            multicall_results=make_diagnostic_results(version="3"),
        )
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_TOKEN_VERSION_MISMATCH

    def test_deployed_erc1271_wrong_magic_is_invalid_signature(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_result=bytes.fromhex("ffffffff"),
        )
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    def test_deployed_erc1271_revert_is_invalid_signature(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_error=RuntimeError("execution reverted"),
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    @pytest.mark.parametrize(
        "error",
        [
            ContractCustomError("0xdeadbeef"),
            ContractPanicError("panic", 0x01),
            ContractLogicError("execution error", data=None),
            Web3RPCError(
                "execution error",
                rpc_response={"error": {"code": 3, "message": "execution error"}},
            ),
        ],
    )
    def test_deployed_erc1271_web3_revert_is_invalid_signature(self, error):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_error=error,
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    def test_deployed_erc1271_web3_rpc_non_revert_is_retryable(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            is_valid_signature_error=Web3RPCError(
                "header not found",
                rpc_response={"error": {"code": -32000, "message": "header not found"}},
            ),
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_FAILED_TO_VERIFY_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    def test_deployed_erc1271_empty_return_is_invalid_signature(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_result=b"",
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    def test_deployed_erc1271_abi_decode_error_is_invalid_signature(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_error=Exception(
                "Could not decode contract function call to isValidSignature(bytes32,bytes) "
                "with return data: b'', output_types: ['bytes4']"
            ),
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    def test_deployed_erc1271_timeout_is_retryable_and_skips_simulation(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            is_valid_signature_error=TimeoutError('Post "https://rpc.example/secret": timed out'),
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_FAILED_TO_VERIFY_SIGNATURE
        assert result.invalid_message is not None
        assert "https://" not in result.invalid_message
        assert signer.transfer_simulation_calls == 0

    def test_deployed_erc1271_json_decode_error_is_retryable_and_skips_simulation(self):
        decode_error = JSONDecodeError(
            "Could not decode 'not-json' because of Expecting value: line 1 column 1 (char 0).",
            "not-json",
            0,
        )
        assert str(decode_error).startswith("Could not decode")
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            is_valid_signature_error=decode_error,
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_FAILED_TO_VERIFY_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    @pytest.mark.parametrize(
        "error",
        [
            requests.exceptions.HTTPError("502 Server Error: upstream said execution reverted"),
            requests.exceptions.HTTPError("429 Client Error: Too Many Requests: no data"),
            requests.exceptions.HTTPError("503 Server Error: insufficient data"),
            ConnectionError("HTTP 502: no data from proxy"),
            OSError("tls: insufficient data"),
        ],
    )
    def test_deployed_erc1271_http_or_transport_text_is_retryable(self, error):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            is_valid_signature_error=error,
        )
        result = ExactEvmFacilitatorScheme(signer).verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )
        assert result.is_valid is False
        assert result.invalid_reason == ERR_FAILED_TO_VERIFY_SIGNATURE
        assert signer.transfer_simulation_calls == 0

    def test_undeployed_erc6492_passes_when_deploy_and_transfer_simulate(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"",
            multicall_results=[(True, b""), (True, b"")],
        )
        # Verify now mirrors settle's allowlist gate, so the factory must be allowlisted.
        facilitator = ExactEvmFacilitatorScheme(
            signer, ExactEvmSchemeConfig(eip6492_allowed_factories=[FACTORY])
        )

        result = facilitator.verify(
            make_payment_payload(signature=make_erc6492_signature(b"\x33" * 66)),
            make_requirements(),
        )

        assert result.is_valid is True
        assert result.payer == PAYER

    def test_undeployed_erc6492_rejects_when_simulation_fails(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"",
            multicall_results=[(True, b""), (False, b"")],
        )
        facilitator = ExactEvmFacilitatorScheme(
            signer, ExactEvmSchemeConfig(eip6492_allowed_factories=[FACTORY])
        )

        result = facilitator.verify(
            make_payment_payload(signature=make_erc6492_signature(b"\x33" * 66)),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_TRANSACTION_SIMULATION_FAILED

    def test_undeployed_erc6492_rejects_when_factory_not_allowlisted(self):
        # Verify must mirror settle: a counterfactual payment whose factory is not in the
        # allowlist is rejected before simulation, just as settle would refuse to deploy it.
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"",
            multicall_results=[(True, b""), (True, b"")],
        )
        facilitator = ExactEvmFacilitatorScheme(signer)  # empty allowlist

        result = facilitator.verify(
            make_payment_payload(signature=make_erc6492_signature(b"\x33" * 66)),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_FACTORY_NOT_ALLOWED
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 1

    def test_wrapped_high_s_signature_is_not_rejected_as_non_canonical(self):
        inner = bytes.fromhex(make_high_s_signature("0x" + "00" * 65).removeprefix("0x"))
        signer = MockFacilitatorSigner(code=b"")
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature=make_erc6492_signature(inner)),
            make_requirements(),
        )

        assert result.invalid_reason != "invalid_exact_evm_non_canonical_signature"
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 1

    def test_undeployed_smart_wallet_without_deployment_info_is_rejected(self):
        signer = MockFacilitatorSigner(typed_data_valid=False, code=b"")
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_UNDEPLOYED_SMART_WALLET

    def test_reports_nonce_used_from_simulation_diagnostic(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            transfer_simulation_should_revert=True,
            multicall_results=make_diagnostic_results(nonce_used=True),
        )
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_NONCE_ALREADY_USED

    def test_reports_insufficient_balance_from_simulation_diagnostic(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"\x01",
            transfer_simulation_should_revert=True,
            multicall_results=make_diagnostic_results(balance=1),
        )
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(amount="100000"),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_INSUFFICIENT_BALANCE

    def test_eoa_invalid_signature_is_rejected_immediately(self):
        signer = MockFacilitatorSigner(typed_data_valid=False, code=b"")
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(
            make_payment_payload(signature="0x" + "00" * 65),
            make_requirements(),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_SIGNATURE
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 1

    def test_rejects_eoa_asset(self):
        # When the asset address has no bytecode (EOA), verify must reject before signature checks.
        # Other tests share TOKEN_ADDRESS but model it as deployed, and positive asset checks are
        # cached process-wide, so drop those entries to force a real get_code here.
        reset_asset_contract_cache()
        signer = MockFacilitatorSigner(
            code_by_address={
                TOKEN_ADDRESS.lower(): b"",  # token = EOA
                PAYER.lower(): b"\x01",  # payer = contract so strict EIP-1271 path is taken
            },
        )
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(make_payment_payload(), make_requirements())

        assert result.is_valid is False
        assert result.invalid_reason == ERR_ASSET_NOT_DEPLOYED_CONTRACT

    def test_getcode_rpc_error_raises(self):
        # An RPC error on get_code must propagate as an exception (internal error), not a 400.
        # Payer returns code so verify_typed_data_strict can complete via EIP-1271;
        # the RPC error fires on the asset-contract check (outside the sig try/except).
        reset_asset_contract_cache()

        class _RPCErrorSigner(MockFacilitatorSigner):
            def get_code(self, address: str) -> bytes:
                if address.lower() == PAYER.lower():
                    return b"\x01"  # payer has code → EIP-1271 path inside verify_typed_data_strict
                raise RuntimeError("rpc: connection refused")

        facilitator = ExactEvmFacilitatorScheme(_RPCErrorSigner())

        with pytest.raises(RuntimeError, match="rpc: connection refused"):
            facilitator.verify(make_payment_payload(), make_requirements())

    def test_asset_contract_check_is_cached_but_payer_code_is_not(self):
        # The asset check is cached across payments; the payer's code is not, being mutable under
        # ERC-6492.
        reset_asset_contract_cache()

        signer = MockFacilitatorSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)

        for attempt in range(1, 4):
            result = facilitator.verify(make_payment_payload(), make_requirements())
            assert result.is_valid is True, f"verify {attempt} failed: {result.invalid_reason}"

        assert signer.get_code_calls.get(TOKEN_ADDRESS.lower(), 0) == 1, (
            "expected the asset eth_getCode to be cached after the first verify"
        )
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 3, (
            "expected one payer eth_getCode per verify (never cached)"
        )

    def test_asset_contract_cache_is_scoped_per_network(self):
        # The same address can hold bytecode on one chain and nothing on another, so a hit on one
        # network must not answer for another.
        reset_asset_contract_cache()

        signer = MockFacilitatorSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.verify(make_payment_payload(), make_requirements())
        assert result.is_valid is True, (
            f"verify on the first network failed: {result.invalid_reason}"
        )

        other_network = "eip155:84532"
        result = facilitator.verify(
            make_payment_payload(accepted_network=other_network),
            make_requirements(network=other_network),
        )
        assert result.is_valid is True, (
            f"verify on the second network failed: {result.invalid_reason}"
        )

        assert signer.get_code_calls.get(TOKEN_ADDRESS.lower(), 0) == 2, (
            "expected the asset to be re-checked on a different network"
        )

    @pytest.mark.parametrize(("parent", "key", "value"), MALFORMED_EIP3009_PAYLOADS)
    def test_rejects_malformed_eip3009_payload(self, parent, key, value):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())

        result = facilitator.verify(make_malformed_payload(parent, key, value), make_requirements())

        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_PAYLOAD
        assert result.invalid_message.startswith(f"{malformed_field(parent, key)} must be ")

    def test_malformed_payload_reports_payer(self):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())

        result = facilitator.verify(
            make_malformed_payload("authorization", "value", "abc"), make_requirements()
        )

        assert result.invalid_reason == ERR_INVALID_PAYLOAD
        assert result.payer == PAYER


class TestSettle:
    def test_deployed_erc1271_wrong_magic_does_not_broadcast(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_result=bytes.fromhex("ffffffff"),
        )
        result = ExactEvmFacilitatorScheme(signer).settle(
            make_payment_payload(signature="0x" + "22" * 66),
            make_requirements(),
        )

        assert result.success is False
        assert result.error_reason == ERR_INVALID_SIGNATURE
        assert signer.write_calls == 0
        assert signer.transfer_simulation_calls == 0

    def test_fails_settlement_if_verification_fails(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(
            make_payment_payload(accepted_scheme="wrong"),
            make_requirements(),
        )

        assert result.success is False
        assert "unsupported_scheme" in result.error_reason
        assert result.network == NETWORK

    @pytest.mark.parametrize(
        "amount",
        ["1e4", "10000.0", "0x2710", "0.01", "1_000", "+1000", " 1000 "],
    )
    def test_rejects_non_canonical_required_amount(self, amount: str):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())

        result = facilitator.settle(
            make_payment_payload(amount="1000"),
            make_requirements(amount=amount),
        )

        assert result.success is False
        assert result.error_reason == "invalid_exact_evm_required_amount"

    def test_can_rerun_simulation_during_settle(self):
        # Payer has code so verify_typed_data_strict takes the EIP-1271 path, which
        # honours typed_data_valid=True via the isValidSignature mock above.
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code_by_address={PAYER.lower(): b"\x01"},
        )
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(simulate_in_settle=True),
        )

        result = facilitator.settle(
            make_payment_payload(signature="0x" + "00" * 65),
            make_requirements(),
        )

        assert result.success is True
        assert signer.transfer_simulation_calls == 1
        assert signer.write_calls == 1

    def test_receipt_wait_failure_returns_settlement_pending(self):
        # Payer has code so verify_typed_data_strict takes the EIP-1271 path, which
        # honours typed_data_valid=True via the isValidSignature mock.
        signer = _ReceiptTimeoutSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == "0x" + "34" * 32  # broadcast tx hash from write_contract

    def test_receipt_wait_attribute_error_returns_settlement_pending(self):
        class _BrokenSigner(MockFacilitatorSigner):
            def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
                raise AttributeError("'NoneType' object has no attribute 'status'")

        signer = _BrokenSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == "0x" + "34" * 32

    def test_receipt_wait_value_error_returns_settlement_pending(self):
        class _BrokenSigner(MockFacilitatorSigner):
            def wait_for_transaction_receipt(self, tx_hash: str) -> TransactionReceipt:
                raise ValueError("invalid receipt")

        signer = _BrokenSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(make_payment_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        assert result.transaction == "0x" + "34" * 32

    @pytest.mark.parametrize(("parent", "key", "value"), MALFORMED_EIP3009_PAYLOADS)
    def test_rejects_malformed_eip3009_payload(self, parent, key, value):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(make_malformed_payload(parent, key, value), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_INVALID_PAYLOAD
        assert result.error_message.startswith(f"{malformed_field(parent, key)} must be ")
        assert result.network == NETWORK
        assert signer.write_calls == 0

    def test_malformed_payload_reports_payer(self):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())

        result = facilitator.settle(
            make_malformed_payload("authorization", "value", "abc"), make_requirements()
        )

        assert result.error_reason == ERR_INVALID_PAYLOAD
        assert result.payer == PAYER


class TestEip3009PendingSettlementStore:
    """Pending-settlement store integration for the EIP-3009 settle path."""

    def test_cache_miss_broadcast_success_leaves_store_empty(self):
        signer = MockFacilitatorSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        result = facilitator.settle(payload, make_requirements())

        assert result.success is True
        assert facilitator._pending_store.entries == {}

    def test_cache_miss_wait_failure_populates_store_with_broadcast_hash(self):
        signer = _ReceiptTimeoutSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        result = facilitator.settle(payload, make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_SETTLEMENT_PENDING
        signature = payload.payload["signature"]
        assert facilitator._pending_store.get(signature) == result.transaction

    def test_cache_hit_skips_verify_and_broadcast_then_reconciles_success(self):
        signer = _ReceiptTimeoutSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        first = facilitator.settle(payload, make_requirements())
        assert first.success is False
        write_calls_after_first = signer.write_calls

        # The transaction actually confirms now.
        def _confirmed_receipt(tx_hash: str) -> TransactionReceipt:
            return TransactionReceipt(status=1, block_number=1, tx_hash=tx_hash)

        signer.wait_for_transaction_receipt = _confirmed_receipt

        with patch.object(
            facilitator, "_verify", side_effect=AssertionError("verify must be skipped")
        ):
            second = facilitator.settle(payload, make_requirements())

        assert second.success is True
        assert second.transaction == first.transaction
        assert signer.write_calls == write_calls_after_first  # no second broadcast
        assert facilitator._pending_store.entries == {}

    def test_cache_hit_still_unconfirmed_returns_settlement_pending_again(self):
        signer = _ReceiptTimeoutSigner(code_by_address={PAYER.lower(): b"\x01"})
        facilitator = ExactEvmFacilitatorScheme(signer)
        payload = make_payment_payload()

        first = facilitator.settle(payload, make_requirements())
        second = facilitator.settle(payload, make_requirements())

        assert second.success is False
        assert second.error_reason == ERR_SETTLEMENT_PENDING
        assert second.transaction == first.transaction
        assert signer.write_calls == 1  # never re-broadcast

    def test_verify_only_failure_is_terminal_and_never_touches_store(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmFacilitatorScheme(signer)

        result = facilitator.settle(
            make_payment_payload(amount="50000"),
            make_requirements(amount="100000"),
        )

        assert result.success is False
        assert result.error_reason == ERR_AUTHORIZATION_VALUE_MISMATCH
        assert facilitator._pending_store.entries == {}
        assert signer.write_calls == 0


class TestSettleFactoryAllowlist:
    """ERC-6492 factory allowlist enforcement during settle."""

    def _erc6492_payload(self):
        return make_payment_payload(signature=make_erc6492_signature(b"\x33" * 66))

    def test_empty_allowlist_blocks_factory_deployment(self):
        signer = MockFacilitatorSigner(typed_data_valid=True, code=b"")
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=[],
            ),
        )

        result = facilitator.settle(self._erc6492_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_FACTORY_NOT_ALLOWED
        assert signer.send_calls == 0

    def test_matching_factory_in_allowlist_deploys_and_settles(self):
        signer = MockFacilitatorSigner(typed_data_valid=True, code=b"")
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=[FACTORY],
            ),
        )

        result = facilitator.settle(self._erc6492_payload(), make_requirements())

        assert result.success is True
        assert signer.send_calls == 1  # factory deployment
        assert signer.write_calls == 1  # transferWithAuthorization

    def test_deployed_wallet_rejecting_inner_sig_classifies_transfer_revert(self):
        # After deploying the wallet via the allowlisted factory, settle submits the
        # on-chain transferWithAuthorization (the authoritative signature check) — there
        # is no separate pre-transfer gate. A deployed wallet that rejects the inner
        # signature surfaces as a reverted transfer, classified via
        # parse_eip3009_transfer_error.
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"",
            write_should_revert=True,
            # A simulation of the same transfer against the deployed wallet rejects it too.
            transfer_simulation_should_revert=True,
        )
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=[FACTORY],
            ),
        )

        result = facilitator.settle(self._erc6492_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_INVALID_SIGNATURE
        assert signer.send_calls == 1  # wallet was deployed
        assert signer.write_calls == 1  # transfer was submitted (and reverted)

    def test_case_insensitive_factory_match(self):
        signer = MockFacilitatorSigner(typed_data_valid=True, code=b"")
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=[FACTORY.upper()],
            ),
        )

        result = facilitator.settle(self._erc6492_payload(), make_requirements())

        assert result.success is True
        assert signer.send_calls == 1

    def test_non_matching_factory_is_blocked(self):
        signer = MockFacilitatorSigner(typed_data_valid=True, code=b"")
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=["0x3333333333333333333333333333333333333333"],
            ),
        )

        result = facilitator.settle(self._erc6492_payload(), make_requirements())

        assert result.success is False
        assert result.error_reason == ERR_FACTORY_NOT_ALLOWED
        assert signer.send_calls == 0

    def test_already_deployed_wallet_skips_allowlist_check(self):
        # Wallet already has code: deployment path is skipped entirely.
        signer = MockFacilitatorSigner(typed_data_valid=True, code=b"\x60\x80")
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=[],  # empty — would block if deployment were attempted
            ),
        )

        result = facilitator.settle(self._erc6492_payload(), make_requirements())

        assert result.success is True
        assert signer.send_calls == 0  # no deployment needed
        assert signer.write_calls == 1

    def test_eoa_payer_unaffected_by_allowlist(self):
        # EOA-style signature (no ERC-6492 wrapper) — allowlist is irrelevant.
        # Payer has code so verify_typed_data_strict uses the EIP-1271 path and
        # typed_data_valid=True makes isValidSignature return the magic value.
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code_by_address={PAYER.lower(): b"\x01"},
        )
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(
                eip6492_allowed_factories=[],
            ),
        )

        result = facilitator.settle(
            make_payment_payload(signature="0x" + "00" * 65),
            make_requirements(),
        )

        assert result.success is True
        assert signer.send_calls == 0


class TestSettleReusesVerifyPayerCode:
    """Settle's ERC-6492 branch must decide whether to deploy from the code lookup
    verify already performed, not a second eth_getCode for the same payer.
    """

    def test_settle_eip3009_reuses_verify_payer_code_on_erc6492_path(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=True,
            code=b"",
            code_by_address={
                TOKEN_ADDRESS.lower(): b"\x60\x60",
                PAYER.lower(): b"",
            },
        )
        facilitator = ExactEvmFacilitatorScheme(
            signer,
            ExactEvmSchemeConfig(eip6492_allowed_factories=[FACTORY]),
        )

        result = facilitator.settle(
            make_payment_payload(signature=make_erc6492_signature(b"\x33" * 66)),
            make_requirements(),
        )

        assert result.success is True
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 1


class TestVerifyV1:
    def test_rejects_high_s_eoa_signature(self):
        account = Account.from_key("0x" + "a" * 64)
        requirements = make_requirements_v1()
        inner_payload = ExactEvmClientSchemeV1(account).create_payment_payload(requirements)
        inner_payload["signature"] = make_high_s_signature(inner_payload["signature"])
        payload = PaymentPayloadV1(
            x402_version=1,
            scheme="exact",
            network="base",
            payload=inner_payload,
        )

        signer = MockFacilitatorSigner()
        result = ExactEvmSchemeV1(signer).verify(payload, requirements)

        assert result.is_valid is False
        assert result.invalid_reason == "invalid_exact_evm_non_canonical_signature"
        assert signer.get_code_calls.get(account.address.lower(), 0) == 1

    def test_allows_high_s_deployed_wallet_signature(self):
        account = Account.from_key("0x" + "b" * 64)
        requirements = make_requirements_v1()
        inner_payload = ExactEvmClientSchemeV1(account).create_payment_payload(requirements)
        inner_payload["signature"] = make_high_s_signature(inner_payload["signature"])
        payload = PaymentPayloadV1(
            x402_version=1,
            scheme="exact",
            network="base",
            payload=inner_payload,
        )

        signer = MockFacilitatorSigner(code=b"\x60")
        result = ExactEvmSchemeV1(signer).verify(payload, requirements)

        assert result.is_valid is True
        assert signer.get_code_calls.get(account.address.lower(), 0) == 1

    def test_low_s_eoa_signature_is_not_a_non_canonical_rejection(self):
        signer = MockFacilitatorSigner()
        result = ExactEvmSchemeV1(signer).verify(
            make_payment_payload_v1(),
            make_requirements_v1(),
        )

        assert result.invalid_reason != "invalid_exact_evm_non_canonical_signature"
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 1

    def test_wrapped_high_s_signature_is_not_rejected_as_non_canonical(self):
        inner = bytes.fromhex(make_high_s_signature("0x" + "00" * 65).removeprefix("0x"))
        signer = MockFacilitatorSigner(code=b"")
        result = ExactEvmSchemeV1(signer).verify(
            make_payment_payload_v1(signature=make_erc6492_signature(inner)),
            make_requirements_v1(),
        )

        assert result.invalid_reason != "invalid_exact_evm_non_canonical_signature"
        assert signer.get_code_calls.get(PAYER.lower(), 0) == 1

    def test_rejects_overpayment_amount_mismatch(self):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmSchemeV1(signer)

        result = facilitator.verify(
            make_payment_payload_v1(amount="150000"),
            make_requirements_v1(amount="100000"),
        )

        assert result.is_valid is False
        assert result.invalid_reason == ERR_AUTHORIZATION_VALUE_MISMATCH

    @pytest.mark.parametrize(("parent", "key", "value"), MALFORMED_EIP3009_PAYLOADS)
    def test_verify_rejects_malformed_payload(self, parent, key, value):
        facilitator = ExactEvmSchemeV1(MockFacilitatorSigner())
        payload = make_malformed_payload(parent, key, value, make=make_payment_payload_v1)

        result = facilitator.verify(payload, make_requirements_v1())

        assert result.is_valid is False
        assert result.invalid_reason == ERR_INVALID_PAYLOAD
        assert result.invalid_message.startswith(f"{malformed_field(parent, key)} must be ")

    @pytest.mark.parametrize(("parent", "key", "value"), MALFORMED_EIP3009_PAYLOADS)
    def test_settle_rejects_malformed_payload(self, parent, key, value):
        signer = MockFacilitatorSigner()
        facilitator = ExactEvmSchemeV1(signer)
        payload = make_malformed_payload(parent, key, value, make=make_payment_payload_v1)

        result = facilitator.settle(payload, make_requirements_v1())

        assert result.success is False
        assert result.error_reason == ERR_INVALID_PAYLOAD
        assert result.error_message.startswith(f"{malformed_field(parent, key)} must be ")
        assert signer.write_calls == 0

    def test_settle_rejects_deployed_wrong_magic_without_broadcast(self):
        signer = MockFacilitatorSigner(
            typed_data_valid=False,
            code=b"\x01",
            is_valid_signature_result=bytes.fromhex("ffffffff"),
        )
        result = ExactEvmSchemeV1(signer).settle(
            make_payment_payload_v1(signature="0x" + "22" * 66),
            make_requirements_v1(),
        )
        assert result.success is False
        assert result.error_reason == ERR_INVALID_SIGNATURE
        assert signer.write_calls == 0


class TestFacilitatorSchemeAttributes:
    def test_scheme_attribute_is_exact(self):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())
        assert facilitator.scheme == "exact"

    def test_caip_family_attribute(self):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())
        assert facilitator.caip_family == "eip155:*"

    def test_get_extra_returns_none(self):
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner())
        assert facilitator.get_extra(NETWORK) is None

    def test_get_signers_returns_signer_addresses(self):
        addresses = [
            "0x1111111111111111111111111111111111111111",
            "0x2222222222222222222222222222222222222222",
        ]
        facilitator = ExactEvmFacilitatorScheme(MockFacilitatorSigner(addresses=addresses))
        assert facilitator.get_signers(NETWORK) == addresses
