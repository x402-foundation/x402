"""SVM server implementation for the Exact payment scheme (V2)."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from ....schemas import AssetAmount, Network, PaymentRequirements, Price, SupportedKind
from ....schemas.helpers import convert_to_token_amount, parse_money, resolve_percent_amount
from ..constants import SCHEME_EXACT
from ..default_assets import find_default_asset, get_default_asset
from .splits import (
    CANONICAL_AMOUNT,
    assert_within_capabilities,
    get_split_capabilities,
    parse_payment_legs,
    uses_split_terms,
)

if TYPE_CHECKING:
    from ..rpc import SvmRpcClient

# Type alias for money parser (sync)
MoneyParser = Callable[[str | int | float, str], AssetAmount | None]


class ExactSvmScheme:
    """SVM server implementation for the Exact payment scheme (V2).

    Parses prices and enhances payment requirements with feePayer info.

    Note: parse_price orchestrates shared helpers plus scheme asset/extra.

    Attributes:
        scheme: The scheme identifier ("exact").
    """

    scheme = SCHEME_EXACT
    default_asset_transfer_method = "default"
    payment_flows = {
        "default": {"supported": ("authorization", "upfront"), "default": "authorization"},
    }
    dynamic_extra_fields = ["recentBlockhash", "lastValidBlockHeight"]

    def __init__(self, rpc_url: str | None = None):
        """Create ExactSvmScheme.

        Args:
            rpc_url: Optional RPC URL used to add blockhash construction hints.
        """
        self._money_parsers: list[MoneyParser] = []
        self._rpc_client: SvmRpcClient | None = None
        if rpc_url:
            from ..rpc import SvmRpcClient

            self._rpc_client = SvmRpcClient(rpc_url)

    def register_money_parser(self, parser: MoneyParser) -> ExactSvmScheme:
        """Register custom money parser in the parser chain.

        Multiple parsers can be registered - tried in registration order.
        Each parser receives a decimal string (e.g., "1.50" for $1.50).
        If parser returns None, next parser is tried.
        Default parser is always the final fallback.

        Args:
            parser: Custom function to convert amount to AssetAmount.

        Returns:
            Self for chaining.
        """
        self._money_parsers.append(parser)
        return self

    def get_asset_decimals(self, asset: str, network: Network) -> int | None:
        found = find_default_asset(asset, str(network))
        return found["decimals"] if found is not None else None

    def parse_price(self, price: Price, network: Network) -> AssetAmount:
        """Parse price into asset amount.

        If price is already AssetAmount, returns it directly.
        If price is Money (str|float), parses and tries custom parsers.
        Falls back to default USDC conversion.

        Args:
            price: Price to parse (string, number, or AssetAmount dict).
            network: Network identifier.

        Returns:
            AssetAmount with amount, asset, and extra fields.

        Raises:
            ValueError: If asset address is missing for AssetAmount input.
        """
        # Already an AssetAmount (dict with 'amount' key)
        if isinstance(price, dict) and "amount" in price:
            if not price.get("asset"):
                raise ValueError(f"Asset address required for AssetAmount on {network}")
            return AssetAmount(
                amount=price["amount"],
                asset=price["asset"],
                extra=price.get("extra", {}),
            )

        # Already an AssetAmount object
        if isinstance(price, AssetAmount):
            if not price.asset:
                raise ValueError(f"Asset address required for AssetAmount on {network}")
            return price

        parsed = parse_money(price)
        decimal_amount = parsed["amount"]
        symbol = parsed.get("symbol")

        # Try custom parsers (sync)
        for parser in self._money_parsers:
            result = parser(decimal_amount, str(network))
            if result is not None:
                return result

        return self._default_money_conversion(decimal_amount, str(network), symbol)

    def enhance_payment_requirements(
        self,
        requirements: PaymentRequirements,
        supported_kind: SupportedKind,
        extension_keys: list[str],
    ) -> PaymentRequirements:
        """Add scheme-specific enhancements to payment requirements.

        For SVM, adds feePayer from facilitator's supported kind and converts a
        dotted default-asset amount to atomic units.

        Args:
            requirements: Base payment requirements.
            supported_kind: Supported kind from facilitator (contains feePayer).
            extension_keys: Extension keys being used.

        Returns:
            Enhanced payment requirements with feePayer in extra.

        Raises:
            ValueError: If the amount is dotted and the asset is not a known default,
                or if a positive amount is below one atomic unit.
            SplitsError: If ``extra.splits`` / ``extra.ataCreationRequired`` are
                invalid or exceed what the facilitator advertises (§5.5).
        """
        # Mark unused parameters to satisfy linter
        _ = extension_keys

        if not requirements.asset:
            requirements.asset = get_default_asset(str(requirements.network))["asset"]

        if "." in requirements.amount:
            asset_info = find_default_asset(requirements.asset, str(requirements.network))
            if asset_info is None:
                raise ValueError(
                    f"Token {requirements.asset} is not a registered asset for network "
                    f"{requirements.network}; provide amount in atomic units"
                )
            atomic = convert_to_token_amount(requirements.amount, asset_info["decimals"])
            if atomic == "0" and requirements.amount.strip("0."):
                raise ValueError(
                    f"Amount {requirements.amount} is below the smallest unit of "
                    f"{asset_info['symbol']}"
                )
            requirements.amount = atomic

        # Add feePayer from supportedKind.extra to payment requirements
        # The facilitator provides its address as the fee payer for transaction fees
        if requirements.extra is None:
            requirements.extra = {}

        extra = supported_kind.extra or {}
        if "feePayer" in extra:
            requirements.extra["feePayer"] = extra["feePayer"]

        splits = requirements.extra.get("splits")
        if isinstance(splits, list):
            requirements.extra["splits"] = self._resolve_split_amounts(splits, requirements)

        # Requirements are built before the client signs, so unsupported splits fail here.
        if uses_split_terms(requirements):
            assert_within_capabilities(
                parse_payment_legs(requirements), get_split_capabilities(extra)
            )

        # Copy the transaction message versions the facilitator advertises so
        # the client builds one of them (absent means version 0).
        if "transactionVersions" in extra:
            versions = extra["transactionVersions"]
            requirements.extra["transactionVersions"] = (
                list(versions) if isinstance(versions, list) else versions
            )

        if self._rpc_client:
            try:
                blockhash = self._rpc_client.get_latest_blockhash().value
                requirements.extra["recentBlockhash"] = str(blockhash.blockhash)
                requirements.extra["lastValidBlockHeight"] = str(blockhash.last_valid_block_height)
            except Exception:
                requirements.extra.pop("recentBlockhash", None)
                requirements.extra.pop("lastValidBlockHeight", None)

        return requirements

    def _resolve_split_amounts(
        self, splits: list[Any], requirements: PaymentRequirements
    ) -> list[Any]:
        """Resolve each split amount to base units.

        Malformed entries pass through for ``parse_payment_legs`` to reject.

        Args:
            splits: The route's configured splits.
            requirements: Requirements whose ``amount`` is the total the splits carve from.

        Returns:
            The splits with base-unit amounts.
        """
        return [
            split
            if not isinstance(split, dict) or split.get("amount") is None
            else {**split, "amount": self._resolve_split_amount(split["amount"], requirements)}
            for split in splits
        ]

    def _resolve_split_amount(self, amount: Price, requirements: PaymentRequirements) -> str:
        """Resolve one split amount to base units. A price must be in the requirements' asset.

        Args:
            amount: Configured split amount.
            requirements: Requirements carrying the total amount, asset and network.

        Returns:
            The amount in base units.

        Raises:
            ValueError: If a price resolves to an asset other than the payment asset.
        """
        if isinstance(amount, str) and CANONICAL_AMOUNT.fullmatch(amount):
            return amount

        percent_amount = (
            resolve_percent_amount(amount, int(requirements.amount))
            if isinstance(amount, str)
            else None
        )
        if percent_amount is not None:
            return str(percent_amount)

        parsed = self.parse_price(amount, requirements.network)
        if parsed.asset != requirements.asset:
            raise ValueError(
                f"Split amount asset {parsed.asset} does not match "
                f"the payment asset {requirements.asset}"
            )
        return parsed.amount

    def _default_money_conversion(
        self, amount: str, network: str, symbol: str | None = None
    ) -> AssetAmount:
        asset = get_default_asset(network, symbol)
        token_amount = convert_to_token_amount(amount, asset["decimals"])

        return AssetAmount(
            amount=str(token_amount),
            asset=asset["asset"],
            extra={},
        )
