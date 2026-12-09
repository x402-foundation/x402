"""Tests for ExactSvmScheme client."""

import base64
from unittest.mock import MagicMock, patch

import pytest
from solders.hash import Hash
from solders.keypair import Keypair
from solders.message import MessageV1
from solders.pubkey import Pubkey
from solders.transaction import VersionedTransaction

from x402.mechanisms.svm import (
    COMPUTE_BUDGET_PROGRAM_ADDRESS,
    MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS,
    SOLANA_DEVNET_CAIP2,
    TOKEN_PROGRAM_ADDRESS,
    USDC_DEVNET_ADDRESS,
)
from x402.mechanisms.svm.exact import ExactSvmClientScheme
from x402.mechanisms.svm.exact.v1 import ExactSvmSchemeV1
from x402.mechanisms.svm.signers import KeypairSigner
from x402.schemas import PaymentRequirements
from x402.schemas.v1 import PaymentRequirementsV1

FIXED_BLOCKHASH = "5Tx8F3jgSHx21CbtjwmdaKPLM5tWmreWAnPrbqHomSJF"
FIXED_BLOCKHASH_ALT = "7ZCxc2SDhzV2bYgEQqdxTpweYJkpwshVSDtXuY7uPtjf"


class TestExactSvmSchemeConstructor:
    """Test ExactSvmScheme constructor."""

    def test_should_create_instance_with_correct_scheme(self):
        """Should create instance with correct scheme."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer)

        assert client.scheme == "exact"

    def test_should_accept_optional_rpc_url_config(self):
        """Should accept optional RPC URL config."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer, rpc_url="https://custom-rpc.com")

        assert client.scheme == "exact"


class TestCreatePaymentPayload:
    """Test create_payment_payload method."""

    @staticmethod
    def _requirements(extra: dict[str, object]) -> PaymentRequirements:
        fee_payer = Keypair.from_seed(bytes([2] * 32))
        pay_to = Keypair.from_seed(bytes([3] * 32))
        return PaymentRequirements(
            scheme="exact",
            network=SOLANA_DEVNET_CAIP2,
            asset=USDC_DEVNET_ADDRESS,
            amount="100000",
            pay_to=str(pay_to.pubkey()),
            max_timeout_seconds=3600,
            extra={"feePayer": str(fee_payer.pubkey()), **extra},
        )

    @staticmethod
    def _mock_rpc_client() -> MagicMock:
        mock_client = MagicMock()
        mock_blockhash_response = MagicMock()
        mock_blockhash_response.value.blockhash = Hash.from_string(FIXED_BLOCKHASH_ALT)
        mock_client.get_latest_blockhash.return_value = mock_blockhash_response

        mock_account_info = MagicMock()
        mock_account_info.value = MagicMock()
        mock_account_info.value.owner = Pubkey.from_string(TOKEN_PROGRAM_ADDRESS)
        mock_account_info.value.data = bytes(44) + bytes([6]) + bytes(37)
        mock_client.get_account_info.return_value = mock_account_info
        return mock_client

    @staticmethod
    def _payload_blockhash(payload: dict[str, object]) -> str:
        transaction = payload["transaction"]
        assert isinstance(transaction, str)
        tx = VersionedTransaction.from_bytes(base64.b64decode(transaction))
        return str(tx.message.recent_blockhash)

    def test_should_have_create_payment_payload_method(self):
        """Should have create_payment_payload method."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer)

        assert hasattr(client, "create_payment_payload")
        assert callable(client.create_payment_payload)

    def test_should_accept_v2_requirements_with_amount_field(self):
        """Should accept V2 requirements with amount field."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer)

        # Verify the client accepts PaymentRequirements (v2) with amount field
        requirements = PaymentRequirements(
            scheme="exact",
            network=SOLANA_DEVNET_CAIP2,
            asset=USDC_DEVNET_ADDRESS,
            amount="500000",  # V2 uses 'amount'
            pay_to="PayToAddress11111111111111111111111111",
            max_timeout_seconds=3600,
            extra={"feePayer": "FeePayer1111111111111111111111111111"},
        )

        assert requirements.amount == "500000"
        assert client.scheme == "exact"

    def test_requirements_must_have_fee_payer(self):
        """Requirements must have feePayer in extra."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer)

        requirements = PaymentRequirements(
            scheme="exact",
            network=SOLANA_DEVNET_CAIP2,
            asset=USDC_DEVNET_ADDRESS,
            amount="100000",
            pay_to="PayToAddress11111111111111111111111111",
            max_timeout_seconds=3600,
            extra={},  # Missing feePayer
        )

        # The method should exist and handle this error scenario
        assert client.create_payment_payload is not None
        assert requirements.extra is not None
        assert requirements.extra.get("feePayer") is None

    def test_uses_valid_supplied_blockhash_without_blockhash_rpc(self):
        """A valid challenge blockhash should be used without fetching another."""
        client = ExactSvmClientScheme(KeypairSigner(Keypair.from_seed(bytes([1] * 32))))
        rpc_client = self._mock_rpc_client()
        requirements = self._requirements({"recentBlockhash": FIXED_BLOCKHASH})

        with patch.object(client, "_get_client", return_value=rpc_client):
            payload = client.create_payment_payload(requirements)

        assert self._payload_blockhash(payload) == FIXED_BLOCKHASH
        rpc_client.get_latest_blockhash.assert_not_called()

    @pytest.mark.parametrize(
        "recent_blockhash",
        [None, "", "not-a-blockhash", 123],
        ids=["absent", "empty", "malformed", "wrong-type"],
    )
    def test_falls_back_to_rpc_for_unusable_supplied_blockhash(self, recent_blockhash: object):
        """Missing or invalid challenge hints should fall back to RPC."""
        client = ExactSvmClientScheme(KeypairSigner(Keypair.from_seed(bytes([1] * 32))))
        rpc_client = self._mock_rpc_client()
        extra = {} if recent_blockhash is None else {"recentBlockhash": recent_blockhash}
        requirements = self._requirements(extra)

        with patch.object(client, "_get_client", return_value=rpc_client):
            payload = client.create_payment_payload(requirements)

        assert self._payload_blockhash(payload) == FIXED_BLOCKHASH_ALT
        rpc_client.get_latest_blockhash.assert_called_once_with()


class TestMintMetadataCache:
    """Test mint metadata caching during payload creation."""

    def _mock_rpc_client(self):
        mock_client = MagicMock()

        blockhashes = [
            Hash.from_string(FIXED_BLOCKHASH),
            Hash.from_string(FIXED_BLOCKHASH_ALT),
        ]

        def get_latest_blockhash():
            mock_resp = MagicMock()
            mock_resp.value.blockhash = blockhashes.pop(0)
            return mock_resp

        mock_client.get_latest_blockhash.side_effect = get_latest_blockhash

        mock_account_info = MagicMock()
        mock_account_info.value = MagicMock()
        mock_account_info.value.owner = Pubkey.from_string(TOKEN_PROGRAM_ADDRESS)
        mock_account_info.value.data = bytes(44) + bytes([6]) + bytes(37)
        mock_client.get_account_info.return_value = mock_account_info

        return mock_client

    def test_v2_reuses_cached_mint_metadata(self):
        """V2 should fetch mint metadata once for repeated same-network same-mint payments."""
        signer = KeypairSigner(Keypair.from_seed(bytes([1] * 32)))
        fee_payer = Keypair.from_seed(bytes([2] * 32))
        pay_to = Keypair.from_seed(bytes([3] * 32))

        client = ExactSvmClientScheme(signer)
        rpc_client = self._mock_rpc_client()

        requirements = PaymentRequirements(
            scheme="exact",
            network=SOLANA_DEVNET_CAIP2,
            asset=USDC_DEVNET_ADDRESS,
            amount="100000",
            pay_to=str(pay_to.pubkey()),
            max_timeout_seconds=3600,
            extra={"feePayer": str(fee_payer.pubkey())},
        )

        with patch.object(client, "_get_client", return_value=rpc_client):
            client.create_payment_payload(requirements)
            client.create_payment_payload(requirements)

        assert rpc_client.get_account_info.call_count == 1
        assert rpc_client.get_latest_blockhash.call_count == 2

    def test_v1_reuses_cached_mint_metadata(self):
        """V1 should fetch mint metadata once for repeated same-network same-mint payments."""
        signer = KeypairSigner(Keypair.from_seed(bytes([1] * 32)))
        fee_payer = Keypair.from_seed(bytes([2] * 32))
        pay_to = Keypair.from_seed(bytes([3] * 32))

        client = ExactSvmSchemeV1(signer)
        rpc_client = self._mock_rpc_client()

        requirements = PaymentRequirementsV1(
            scheme="exact",
            network="solana-devnet",
            resource="https://example.com",
            asset=USDC_DEVNET_ADDRESS,
            max_amount_required="100000",
            pay_to=str(pay_to.pubkey()),
            max_timeout_seconds=3600,
            extra={"feePayer": str(fee_payer.pubkey())},
        )

        with patch.object(client, "_get_client", return_value=rpc_client):
            client.create_payment_payload(requirements)
            client.create_payment_payload(requirements)

        assert rpc_client.get_account_info.call_count == 1
        assert rpc_client.get_latest_blockhash.call_count == 2


class TestClientSchemeAttributes:
    """Test client scheme attributes and methods."""

    def test_scheme_attribute_is_exact(self):
        """scheme attribute should be 'exact'."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer)

        assert client.scheme == "exact"

    def test_client_stores_signer_reference(self):
        """Client should store signer reference."""
        keypair = Keypair()
        signer = KeypairSigner(keypair)

        client = ExactSvmClientScheme(signer)

        # Client should have access to signer (internal attribute)
        assert client._signer is signer


def _decode(transaction: str) -> VersionedTransaction:
    return VersionedTransaction.from_bytes(base64.b64decode(transaction))


def _set_compute_unit_price(transaction: str) -> int | None:
    """The SetComputeUnitPrice microlamports, when that instruction is present."""
    tx = _decode(transaction)
    compute_budget = Pubkey.from_string(COMPUTE_BUDGET_PROGRAM_ADDRESS)
    found: int | None = None
    for instruction in tx.message.instructions:
        data = bytes(instruction.data)
        program = tx.message.account_keys[instruction.program_id_index]
        if program == compute_budget and len(data) == 9 and data[0] == 3:
            found = int.from_bytes(data[1:9], "little")
    return found


class TestComputeUnitPrice:
    """The exact client prices the transaction it builds."""

    @staticmethod
    def _transaction(scheme: type, price: object, version: int) -> str:
        signer = KeypairSigner(Keypair.from_seed(bytes([1] * 32)))
        kwargs = {}
        if price is not None:
            kwargs["compute_unit_price_micro_lamports"] = price
        client = scheme(signer, **kwargs)
        fee_payer = str(Keypair.from_seed(bytes([2] * 32)).pubkey())
        pay_to = str(Keypair.from_seed(bytes([3] * 32)).pubkey())
        extra: dict[str, object] = {"feePayer": fee_payer}
        if version == 1:
            extra["transactionVersions"] = [1]
        if scheme is ExactSvmSchemeV1:
            requirements = PaymentRequirementsV1(
                scheme="exact",
                network="solana-devnet",
                resource="https://example.com",
                asset=USDC_DEVNET_ADDRESS,
                max_amount_required="100000",
                pay_to=pay_to,
                max_timeout_seconds=3600,
                extra=extra,
            )
        else:
            requirements = PaymentRequirements(
                scheme="exact",
                network=SOLANA_DEVNET_CAIP2,
                asset=USDC_DEVNET_ADDRESS,
                amount="100000",
                pay_to=pay_to,
                max_timeout_seconds=3600,
                extra=extra,
            )
        with patch.object(
            client, "_get_client", return_value=TestCreatePaymentPayload._mock_rpc_client()
        ):
            payload = client.create_payment_payload(requirements)
        return payload["transaction"]

    @pytest.mark.parametrize("scheme", [ExactSvmClientScheme, ExactSvmSchemeV1])
    @pytest.mark.parametrize(
        ("price", "want"),
        [
            (None, 1),
            (10_000, 10_000),
            (0, 0),
            (MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS, MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS),
        ],
    )
    def test_version_0_carries_the_configured_price(self, scheme, price, want):
        assert _set_compute_unit_price(self._transaction(scheme, price, 0)) == want

    @pytest.mark.parametrize("scheme", [ExactSvmClientScheme, ExactSvmSchemeV1])
    def test_version_1_configured_price_is_the_total_lamport_fee(self, scheme):
        transaction = self._transaction(scheme, 10_000, 1)
        tx = _decode(transaction)
        assert isinstance(tx.message, MessageV1)
        assert tx.message.config.priority_fee == (20_000 * 10_000) // 1_000_000
        assert _set_compute_unit_price(transaction) is None

    @pytest.mark.parametrize("scheme", [ExactSvmClientScheme, ExactSvmSchemeV1])
    def test_version_1_zero_price_omits_the_priority_fee(self, scheme):
        tx = _decode(self._transaction(scheme, 0, 1))
        assert isinstance(tx.message, MessageV1)
        assert tx.message.config.priority_fee is None

    @pytest.mark.parametrize("scheme", [ExactSvmClientScheme, ExactSvmSchemeV1])
    @pytest.mark.parametrize("version", [0, 1])
    def test_rejects_a_price_above_the_ceiling(self, scheme, version):
        with pytest.raises(ValueError, match=r"must be in \[0, 5000000\], received 5000001"):
            self._transaction(scheme, MAX_COMPUTE_UNIT_PRICE_MICROLAMPORTS + 1, version)

    @pytest.mark.parametrize("price", [True, False, 1.5, "10000"])
    def test_rejects_a_non_integer_price(self, price):
        with pytest.raises(ValueError, match="must be an integer"):
            self._transaction(ExactSvmClientScheme, price, 0)

    def test_rejects_a_negative_price(self):
        with pytest.raises(ValueError, match=r"must be in \[0, 5000000\], received -1"):
            self._transaction(ExactSvmClientScheme, -1, 0)
