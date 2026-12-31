"""Canton server implementation for the Exact payment scheme (V2)."""

from __future__ import annotations

from ....schemas import AssetAmount, PaymentRequirements, Price, SupportedKind
from ..constants import ASSET_TRANSFER_METHOD, SCHEME_EXACT
from ..default_assets import find_default_asset
from ..types import InstrumentId


class ExactCantonScheme:
    """Price resources in Canton Coin or registry tokens."""

    scheme = SCHEME_EXACT
    default_asset_transfer_method = ASSET_TRANSFER_METHOD
    # Settling verifies the payment in full, so it may also run before the handler.
    payment_flows = {
        ASSET_TRANSFER_METHOD: {
            "supported": ("authorization", "upfront"),
            "default": "authorization",
        }
    }
    dynamic_extra_fields = ["feePayer", "synchronizerId"]

    def get_asset_decimals(self, asset: str, network: str) -> int | None:
        """Return the decimals of Canton Coin, None for any other asset."""
        found = find_default_asset(asset, network)
        return found["decimals"] if found is not None else None

    def parse_price(self, price: Price, network: str) -> AssetAmount:
        """Return the explicit amount of a price.

        Raises:
            ValueError: The price names no asset, or is a dollar price. Canton Coin has no
                fixed exchange rate to convert it at.
        """
        if isinstance(price, dict) and "amount" in price:
            price = AssetAmount(
                amount=price["amount"],
                asset=price.get("asset") or "",
                extra=price.get("extra") or {},
            )
        if not isinstance(price, AssetAmount):
            raise ValueError(
                f"Canton prices must be an AssetAmount in atomic units, not {price!r} on {network}"
            )
        if not price.asset:
            raise ValueError(f"Asset must be specified for AssetAmount on {network}")
        return price

    def enhance_payment_requirements(
        self,
        requirements: PaymentRequirements,
        supported_kind: SupportedKind,
        extension_keys: list[str],
    ) -> PaymentRequirements:
        """Add the transfer method and the facilitator's fee payer and synchronizer.

        Args:
            requirements: Requirements built from the route.
            supported_kind: The facilitator's kind, whose extra carries both.
            extension_keys: Extensions of the facilitator, unused here.

        Raises:
            ValueError: The asset names another token than extra.instrumentId, the one that is
                paid.
        """
        extra = {"assetTransferMethod": ASSET_TRANSFER_METHOD, **requirements.extra}
        advertised = supported_kind.extra or {}
        if "feePayer" in advertised:
            extra["feePayer"] = advertised["feePayer"]
        if "synchronizerId" in advertised:
            extra.setdefault("synchronizerId", advertised["synchronizerId"])
        asset, instrument = requirements.asset, extra.get("instrumentId")
        if (
            instrument is not None
            and "::" in asset
            and asset != str(InstrumentId.from_extra(extra))
        ):
            raise ValueError(f"asset {asset!r} does not name extra.instrumentId {instrument}")
        return requirements.model_copy(update={"extra": extra})
