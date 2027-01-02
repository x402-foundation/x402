"""Tests for UptoEvmScheme server."""

from decimal import Decimal

import pytest

from x402.mechanisms.evm import DEFAULT_ASSETS, get_default_asset
from x402.mechanisms.evm.upto import UptoEvmServerScheme
from x402.schemas import AssetAmount, PaymentRequirements, SupportedKind
from x402.schemas.helpers import convert_to_token_amount

FACILITATOR = "0x1111111111111111111111111111111111111111"


class TestParsePrice:
    class TestBaseMainnetNetwork:
        def test_should_parse_dollar_string_prices(self):
            server = UptoEvmServerScheme()
            network = "eip155:8453"
            result = server.parse_price("$0.10", network)
            assert result.amount == "100000"
            assert result.asset == get_default_asset(network)["asset"]

        def test_should_parse_number_prices(self):
            server = UptoEvmServerScheme()
            network = "eip155:8453"
            result = server.parse_price(0.1, network)
            assert result.amount == "100000"

        def test_default_conversion_includes_permit2(self):
            server = UptoEvmServerScheme()
            network = "eip155:8453"
            result = server.parse_price("$1.00", network)
            assert result.extra.get("assetTransferMethod") == "permit2"

    class TestPreParsedPriceObjects:
        def test_should_handle_pre_parsed_price_objects_with_asset(self):
            server = UptoEvmServerScheme()
            network = "eip155:8453"
            result = server.parse_price(
                {"amount": "123456", "asset": "0x1234567890123456789012345678901234567890"},
                network,
            )
            assert result.amount == "123456"

        def test_should_raise_for_price_objects_without_asset(self):
            server = UptoEvmServerScheme()
            network = "eip155:8453"
            with pytest.raises(ValueError, match="Asset address required"):
                server.parse_price({"amount": "123456"}, network)


class TestEnhancePaymentRequirements:
    def test_should_always_set_permit2_and_facilitator_address(self):
        server = UptoEvmServerScheme()
        network = "eip155:8453"

        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset=get_default_asset(network)["asset"],
            amount="100000",
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra={},
        )

        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={"facilitatorAddress": FACILITATOR},
        )

        result = server.enhance_payment_requirements(requirements, supported_kind, [])

        assert result.extra is not None
        assert result.extra["assetTransferMethod"] == "permit2"
        assert result.extra["facilitatorAddress"] == FACILITATOR
        assert result.extra["name"]
        assert result.extra["version"]

    def test_should_fill_the_eip712_domain_missing_from_extra_for_a_default_asset(self):
        server = UptoEvmServerScheme()
        network = "eip155:84532"
        asset = DEFAULT_ASSETS[network][0]

        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset=asset["asset"],
            amount="100000",
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra={"version": "custom"},
        )
        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={"facilitatorAddress": FACILITATOR},
        )

        result = server.enhance_payment_requirements(requirements, supported_kind, [])

        assert result.extra == {
            "name": asset["name"],
            "version": "custom",
            "assetTransferMethod": "permit2",
            "facilitatorAddress": FACILITATOR,
        }

    @pytest.mark.parametrize("kind", ["$0.01", "asset amount"])
    def test_should_omit_the_eip712_domain_for_a_default_asset_without_eip2612(self, kind):
        server = UptoEvmServerScheme()
        network, asset = next(
            (network, assets[0])
            for network, assets in DEFAULT_ASSETS.items()
            if assets[0].get("asset_transfer_method") == "permit2"
            and not assets[0].get("supports_eip2612")
        )

        price = server.parse_price(
            {"amount": "10000", "asset": asset["asset"]} if kind == "asset amount" else kind,
            network,
        )
        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset=price.asset,
            amount=price.amount,
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra=price.extra,
        )
        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={"facilitatorAddress": FACILITATOR},
        )

        result = server.enhance_payment_requirements(requirements, supported_kind, [])

        assert result.extra == {"assetTransferMethod": "permit2", "facilitatorAddress": FACILITATOR}

    def test_should_convert_decimal_amounts_to_smallest_unit(self):
        server = UptoEvmServerScheme()
        network = "eip155:8453"

        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset=get_default_asset(network)["asset"],
            amount="1.5",
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra={},
        )

        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={"facilitatorAddress": FACILITATOR},
        )

        result = server.enhance_payment_requirements(requirements, supported_kind, [])
        assert result.amount == "1500000"

    def test_should_set_default_asset_if_not_specified(self):
        server = UptoEvmServerScheme()
        network = "eip155:8453"

        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset="",
            amount="100000",
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra={},
        )

        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={"facilitatorAddress": FACILITATOR},
        )

        result = server.enhance_payment_requirements(requirements, supported_kind, [])

        assert result.asset == get_default_asset(network)["asset"]

    def test_should_copy_extension_keys_from_supported_kind_extra(self):
        server = UptoEvmServerScheme()
        network = "eip155:8453"
        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset=get_default_asset(network)["asset"],
            amount="100000",
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra={},
        )
        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={
                "facilitatorAddress": FACILITATOR,
                "erc20ApprovalGasSponsoring": {"version": "1"},
            },
        )

        result = server.enhance_payment_requirements(
            requirements, supported_kind, ["erc20ApprovalGasSponsoring"]
        )
        assert result.extra is not None
        assert result.extra["erc20ApprovalGasSponsoring"] == {"version": "1"}

    def test_should_fail_without_facilitator_address(self):
        server = UptoEvmServerScheme()
        network = "eip155:8453"
        requirements = PaymentRequirements(
            scheme="upto",
            network=network,
            asset=get_default_asset(network)["asset"],
            amount="100000",
            pay_to="0x1234567890123456789012345678901234567890",
            max_timeout_seconds=3600,
            extra={},
        )
        supported_kind = SupportedKind(
            x402_version=2,
            scheme="upto",
            network=network,
            extra={},
        )

        with pytest.raises(ValueError, match="facilitatorAddress"):
            server.enhance_payment_requirements(requirements, supported_kind, [])


class TestRegisterMoneyParser:
    def test_should_use_custom_parser_for_money_values(self):
        server = UptoEvmServerScheme()
        network = "eip155:8453"

        def custom_parser(amount: str | int | float, network: str) -> AssetAmount | None:
            if Decimal(str(amount)) > 100:
                return AssetAmount(
                    amount=convert_to_token_amount(str(amount), 9),
                    asset="0xCustomToken123456789012345678901234567890",
                    extra={"token": "CUSTOM"},
                )
            return None

        server.register_money_parser(custom_parser)

        result = server.parse_price(150, network)
        assert result.asset == "0xCustomToken123456789012345678901234567890"

        result2 = server.parse_price(50, network)
        assert result2.asset == get_default_asset(network)["asset"]

    def test_should_return_self_for_chaining(self):
        server = UptoEvmServerScheme()
        result = server.register_money_parser(lambda a, n: None)
        assert result is server
