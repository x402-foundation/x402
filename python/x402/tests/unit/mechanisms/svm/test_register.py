"""Tests for SVM exact registration helpers."""

import base64
from unittest.mock import MagicMock, patch

import pytest
from solders.hash import Hash
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.transaction import VersionedTransaction

from x402 import NoMatchingRequirementsError, x402ClientSync
from x402.mechanisms.svm import (
    COMPUTE_BUDGET_PROGRAM_ADDRESS,
    ERR_UNSUPPORTED_TRANSACTION_VERSION,
    SOLANA_DEVNET_CAIP2,
    TOKEN_PROGRAM_ADDRESS,
    USDC_DEVNET_ADDRESS,
)
from x402.mechanisms.svm.exact import ExactSvmClientScheme, register_exact_svm_client
from x402.mechanisms.svm.exact.v1.client import ExactSvmSchemeV1
from x402.mechanisms.svm.signers import KeypairSigner
from x402.schemas import PaymentRequired, PaymentRequirements, ResourceInfo
from x402.schemas.v1 import PaymentRequiredV1, PaymentRequirementsV1

FIXED_BLOCKHASH = "5Tx8F3jgSHx21CbtjwmdaKPLM5tWmreWAnPrbqHomSJF"


def _payment_required_v1(network: str) -> PaymentRequiredV1:
    return PaymentRequiredV1(
        x402_version=1,
        accepts=[
            PaymentRequirementsV1(
                scheme="exact",
                network=network,
                max_amount_required="1000",
                resource="https://example.com/paid",
                pay_to="PayToAddress11111111111111111111111111",
                max_timeout_seconds=300,
                asset="11111111111111111111111111111111",
            )
        ],
    )


class TestRegisterExactSvmClientV1Networks:
    """V1 registration should respect the networks filter."""

    @pytest.fixture
    def client(self) -> x402ClientSync:
        client = x402ClientSync().set_spend_controls(False)
        register_exact_svm_client(client, KeypairSigner(Keypair()), networks=SOLANA_DEVNET_CAIP2)
        return client

    def test_should_refuse_v1_network_outside_networks_filter(self, client: x402ClientSync):
        with pytest.raises(NoMatchingRequirementsError):
            client.create_payment_payload(_payment_required_v1("solana"))

    def test_should_accept_v1_network_matching_networks_filter(self, client: x402ClientSync):
        with patch.object(ExactSvmSchemeV1, "create_payment_payload", return_value={"ok": True}):
            payload = client.create_payment_payload(_payment_required_v1("solana-devnet"))

        assert payload.network == "solana-devnet"

    def test_should_register_all_v1_networks_without_networks_filter(self):
        client = x402ClientSync().set_spend_controls(False)
        register_exact_svm_client(client, KeypairSigner(Keypair()))

        with patch.object(ExactSvmSchemeV1, "create_payment_payload", return_value={"ok": True}):
            payload = client.create_payment_payload(_payment_required_v1("solana"))

        assert payload.network == "solana"


def _mock_rpc_client() -> MagicMock:
    mock_client = MagicMock()
    mock_blockhash = MagicMock()
    mock_blockhash.value.blockhash = Hash.from_string(FIXED_BLOCKHASH)
    mock_client.get_latest_blockhash.return_value = mock_blockhash
    account_info = MagicMock()
    account_info.value = MagicMock()
    account_info.value.owner = Pubkey.from_string(TOKEN_PROGRAM_ADDRESS)
    account_info.value.data = bytes(44) + bytes([6]) + bytes(37)
    mock_client.get_account_info.return_value = account_info
    return mock_client


def _set_compute_unit_price(transaction: str) -> int | None:
    tx = VersionedTransaction.from_bytes(base64.b64decode(transaction))
    compute_budget = Pubkey.from_string(COMPUTE_BUDGET_PROGRAM_ADDRESS)
    found: int | None = None
    for instruction in tx.message.instructions:
        data = bytes(instruction.data)
        program = tx.message.account_keys[instruction.program_id_index]
        if program == compute_budget and len(data) == 9 and data[0] == 3:
            found = int.from_bytes(data[1:9], "little")
    return found


def _register(price: int, versions: list[int] | None = None) -> x402ClientSync:
    client = x402ClientSync().set_spend_controls(False)
    register_exact_svm_client(
        client,
        KeypairSigner(Keypair.from_seed(bytes([1] * 32))),
        networks=SOLANA_DEVNET_CAIP2,
        transaction_versions=versions,
        compute_unit_price_micro_lamports=price,
    )
    return client


class TestRegisterExactSvmClientForwardsBuildOptions:
    def test_v2_payment_carries_the_configured_compute_unit_price(self):
        client = _register(10_000)
        fee_payer = str(Keypair.from_seed(bytes([2] * 32)).pubkey())
        pay_to = str(Keypair.from_seed(bytes([3] * 32)).pubkey())
        requirements = PaymentRequirements(
            scheme="exact",
            network=SOLANA_DEVNET_CAIP2,
            asset=USDC_DEVNET_ADDRESS,
            amount="100000",
            pay_to=pay_to,
            max_timeout_seconds=3600,
            extra={"feePayer": fee_payer},
        )
        payment_required = PaymentRequired(
            x402_version=2,
            resource=ResourceInfo(url="https://example.com/paid"),
            accepts=[requirements],
        )
        with patch.object(ExactSvmClientScheme, "_get_client", return_value=_mock_rpc_client()):
            payload = client.create_payment_payload(payment_required)
        assert _set_compute_unit_price(payload.payload["transaction"]) == 10_000

    def test_v1_payment_carries_the_configured_compute_unit_price(self):
        client = _register(10_000)
        fee_payer = str(Keypair.from_seed(bytes([2] * 32)).pubkey())
        pay_to = str(Keypair.from_seed(bytes([3] * 32)).pubkey())
        payment_required = PaymentRequiredV1(
            x402_version=1,
            accepts=[
                PaymentRequirementsV1(
                    scheme="exact",
                    network="solana-devnet",
                    resource="https://example.com/paid",
                    asset=USDC_DEVNET_ADDRESS,
                    max_amount_required="100000",
                    pay_to=pay_to,
                    max_timeout_seconds=3600,
                    extra={"feePayer": fee_payer},
                )
            ],
        )
        with patch.object(ExactSvmSchemeV1, "_get_client", return_value=_mock_rpc_client()):
            payload = client.create_payment_payload(payment_required)
        assert _set_compute_unit_price(payload.payload["transaction"]) == 10_000

    def test_transaction_versions_limit_the_built_payment(self):
        client = _register(1, versions=[0])
        requirements = PaymentRequirements(
            scheme="exact",
            network=SOLANA_DEVNET_CAIP2,
            asset=USDC_DEVNET_ADDRESS,
            amount="100000",
            pay_to=str(Keypair.from_seed(bytes([3] * 32)).pubkey()),
            max_timeout_seconds=3600,
            extra={
                "feePayer": str(Keypair.from_seed(bytes([2] * 32)).pubkey()),
                "transactionVersions": [1],
            },
        )
        payment_required = PaymentRequired(
            x402_version=2,
            resource=ResourceInfo(url="https://example.com/paid"),
            accepts=[requirements],
        )
        with pytest.raises(ValueError, match=f"^{ERR_UNSUPPORTED_TRANSACTION_VERSION}"):
            client.create_payment_payload(payment_required)
