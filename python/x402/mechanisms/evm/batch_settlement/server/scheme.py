"""Server-side `BatchSettlementEvmScheme` for EVM batch settlement."""

from __future__ import annotations

import inspect
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, fields
from typing import Any

try:
    from eth_utils import to_checksum_address
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from .....interfaces import SchemePaymentRequiredContext
from .....schemas import (
    AssetAmount,
    Network,
    PaymentPayload,
    PaymentRequirements,
    Price,
    SettleResultContext,
    SupportedKind,
)
from .....schemas.helpers import convert_to_token_amount, parse_money
from .....schemas.hooks import (
    AbortResult,
    RecoveredSettleResult,
    RecoveredVerifyResult,
    SettleContext,
    SettleFailureContext,
    SkipHandlerResult,
    SkipSettleResult,
    SkipVerifyResult,
    VerifiedPaymentCanceledContext,
    VerifyContext,
    VerifyFailureContext,
    VerifyResultContext,
)
from ...default_assets import find_default_asset, get_default_asset
from ...utils import get_asset_info, parse_amount
from ..constants import (
    DEFAULT_SERVER_MIN_DEPOSIT_MULTIPLIER,
    MAX_WITHDRAW_DELAY,
    MIN_WITHDRAW_DELAY,
    SCHEME_BATCH_SETTLEMENT,
)
from ..errors import ERR_VOUCHER_STORE_MODE_MISMATCH
from ..storage import (
    Channel,
    ChannelLockStorage,
    ChannelStorage,
    InMemoryChannelStorage,
    is_channel_lock_storage,
    rethrow_lock_implementation_error,
)
from ..types import AuthorizerSigner
from ..voucher_store import (
    VoucherStoreMode,
    advertised_voucher_managers,
    default_onchain_state_ttl_ms,
    request_context_ttl_ms,
    voucher_store_mode,
)
from . import managed, settle, verify
from .channel_manager import BatchSettlementChannelManager
from .channel_manager_common import ChannelManagerConfig, ChannelManagerConfigSync
from .channel_manager_sync import BatchSettlementChannelManagerSync

MoneyParser = Callable[[str | int | float, str], AssetAmount | None]

_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"
_DIGITS = re.compile(r"^\d+$")
_REFUND_CONSENT_UNAVAILABLE = (
    "Facilitator-managed mode needs a refund consent path: configure a refund_authorizer_signer "
    "or use a facilitator that advertises delegatedRefund: true"
)


@dataclass
class BatchSettlementEvmSchemeServerConfig:
    """Server scheme config.

    ``voucher_store_mode="self"`` (default): ``storage`` is authoritative and admission runs
    through ``lock_storage`` (defaulting to ``storage`` when it implements
    :class:`ChannelLockStorage`, else an in-memory lock store).

    ``voucher_store_mode="facilitator"``: ``storage`` is a replica written after successful
    ``/settle`` and never read on the hot path. ``refund_authorizer_signer`` is the optional
    server-owned refund key announced as ``extra.refundAuthorizer`` and packed into the channel
    salt; without it refunds require the facilitator to advertise ``delegatedRefund: true``.
    ``receiver_authorizer_signer``, ``withdraw_delay`` and ``lock_storage`` are self-managed only.
    """

    storage: ChannelStorage | None = None
    receiver_authorizer_signer: AuthorizerSigner | None = None
    withdraw_delay: int | None = None
    onchain_state_ttl_ms: int | None = None
    enforce_min_deposit: bool | None = None
    voucher_store_mode: VoucherStoreMode = "self"
    lock_storage: ChannelLockStorage | None = None
    refund_authorizer_signer: AuthorizerSigner | None = None


@dataclass
class BatchSettlementRequestContext:
    channel_id: str | None = None
    pending_id: str | None = None
    channel_snapshot: Channel | None = None
    local_verify: bool = False
    reservation_committed: bool = False
    verify_started_at: int | None = None
    corrective_channel_state: dict[str, Any] | None = None
    corrective_voucher_state: dict[str, Any] | None = None


_REQUEST_CONTEXT_FIELDS = frozenset(f.name for f in fields(BatchSettlementRequestContext))


@dataclass
class _RequestContextEntry:
    payload: PaymentPayload
    context: BatchSettlementRequestContext
    expires_at: int


@dataclass(frozen=True)
class _VoucherStoreHandlers:
    before_verify: Callable[..., Any]
    after_verify: Callable[..., Any]
    before_settle: Callable[..., Any]
    after_settle: Callable[..., Any]
    verify_failure: Callable[..., Any]
    settle_failure: Callable[..., Any]
    verified_payment_canceled: Callable[..., Any]
    enrich_payment_required_response: Callable[..., Any]
    enrich_settlement_payload: Callable[..., Any]
    enrich_settlement_response: Callable[..., Any]


_HANDLERS: dict[VoucherStoreMode, _VoucherStoreHandlers] = {
    "self": _VoucherStoreHandlers(
        before_verify=verify.handle_before_verify,
        after_verify=verify.handle_after_verify,
        before_settle=settle.handle_before_settle,
        after_settle=settle.handle_after_settle,
        verify_failure=verify.handle_verify_failure,
        settle_failure=settle.handle_settle_failure,
        verified_payment_canceled=verify.handle_verified_payment_canceled,
        enrich_payment_required_response=verify.handle_enrich_payment_required_response,
        enrich_settlement_payload=settle.handle_enrich_settlement_payload,
        enrich_settlement_response=settle.handle_enrich_settlement_response,
    ),
    "facilitator": _VoucherStoreHandlers(
        before_verify=managed.handle_managed_before_verify,
        after_verify=managed.handle_managed_after_verify,
        before_settle=managed.handle_managed_before_settle,
        after_settle=managed.handle_managed_after_settle,
        verify_failure=managed.handle_managed_verify_failure,
        settle_failure=managed.handle_managed_settle_failure,
        verified_payment_canceled=managed.handle_managed_verified_payment_canceled,
        enrich_payment_required_response=managed.handle_managed_enrich_payment_required_response,
        enrich_settlement_payload=managed.handle_managed_enrich_settlement_payload,
        enrich_settlement_response=managed.handle_managed_enrich_settlement_response,
    ),
}


def _mode_mismatch() -> AbortResult:
    return AbortResult(
        reason=ERR_VOUCHER_STORE_MODE_MISMATCH,
        message="Payment requirements voucherManager does not match the server voucherStoreMode",
    )


def _now_ms() -> int:
    return int(time.time() * 1000)


def _is_non_zero_address(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return to_checksum_address(value) != _ZERO_ADDRESS
    except ValueError:
        return False


class BatchSettlementEvmScheme:
    """Server-side `batch-settlement` scheme for EVM networks.

    Implements both `SchemeNetworkServer` (price parsing + requirements
    enhancement) and the scheme-side `before_verify` / `after_verify` /
    `before_settle` / `after_settle` / `on_*_failure` lifecycle hooks the
    Python framework dispatches via attribute lookup. Hooks dispatch to the
    self-managed or facilitator-managed handlers by `voucher_store_mode`.
    """

    scheme = SCHEME_BATCH_SETTLEMENT
    default_asset_transfer_method = "eip3009"
    payment_flows = {
        "eip3009": {"supported": ("authorization",), "default": "authorization"},
        "permit2": {"supported": ("authorization",), "default": "authorization"},
    }

    def __init__(
        self,
        receiver_address: str,
        config: BatchSettlementEvmSchemeServerConfig | None = None,
    ):
        self._receiver_address = to_checksum_address(receiver_address)
        cfg = config or BatchSettlementEvmSchemeServerConfig()
        self._storage: ChannelStorage = cfg.storage or InMemoryChannelStorage()
        self._enforce_min_deposit = bool(cfg.enforce_min_deposit)
        self._lock_storage: ChannelLockStorage | None
        self._receiver_authorizer_signer: AuthorizerSigner | None
        self._refund_authorizer_signer: AuthorizerSigner | None

        if cfg.voucher_store_mode == "facilitator":
            if (
                cfg.receiver_authorizer_signer is not None
                or cfg.withdraw_delay is not None
                or cfg.lock_storage is not None
            ):
                raise ValueError(
                    "receiver_authorizer_signer, withdraw_delay and lock_storage are "
                    'self-managed only; omit them with voucher_store_mode="facilitator"'
                )
            self._configured_mode: VoucherStoreMode = "facilitator"
            self._receiver_authorizer_signer = None
            self._refund_authorizer_signer = cfg.refund_authorizer_signer
            self._lock_storage = None
            self._withdraw_delay = MIN_WITHDRAW_DELAY
        elif cfg.voucher_store_mode == "self":
            if cfg.refund_authorizer_signer is not None:
                raise ValueError(
                    'refund_authorizer_signer requires voucher_store_mode="facilitator"; '
                    "self-managed refunds use receiver_authorizer_signer"
                )
            self._configured_mode = "self"
            self._receiver_authorizer_signer = cfg.receiver_authorizer_signer
            self._refund_authorizer_signer = None
            if cfg.lock_storage is not None:
                self._lock_storage = cfg.lock_storage
            elif is_channel_lock_storage(self._storage):
                self._lock_storage = self._storage  # type: ignore[assignment]
            else:
                self._lock_storage = InMemoryChannelStorage()
            self._withdraw_delay = (
                cfg.withdraw_delay if cfg.withdraw_delay is not None else MIN_WITHDRAW_DELAY
            )
        else:
            raise ValueError(f"unsupported voucher_store_mode: {cfg.voucher_store_mode!r}")

        self._onchain_state_ttl_ms = (
            cfg.onchain_state_ttl_ms
            if cfg.onchain_state_ttl_ms is not None
            else default_onchain_state_ttl_ms(self._withdraw_delay)
        )
        self._money_parsers: list[MoneyParser] = []

        self._request_lock = threading.Lock()
        self._request_contexts: dict[int, _RequestContextEntry] = {}

    # --- accessors ------------------------------------------------------------------

    def get_storage(self) -> ChannelStorage:
        return self._storage

    def get_lock_storage(self) -> ChannelLockStorage | None:
        """Admission lock store; ``None`` in facilitator-managed mode (the facilitator holds it)."""
        return self._lock_storage

    def get_receiver_address(self) -> str:
        return self._receiver_address

    def get_withdraw_delay(self) -> int:
        return self._withdraw_delay

    def get_onchain_state_ttl_ms(self) -> int:
        return self._onchain_state_ttl_ms

    def get_enforce_min_deposit(self) -> bool:
        """Return whether deposits below the announced ``extra.minDeposit`` hint are rejected."""
        return self._enforce_min_deposit

    def get_receiver_authorizer_signer(self) -> AuthorizerSigner | None:
        return self._receiver_authorizer_signer

    def get_refund_authorizer_signer(self) -> AuthorizerSigner | None:
        """Refund consent signer: ``receiver_authorizer_signer`` when self-managed,
        ``refund_authorizer_signer`` when facilitator-managed."""
        if self._configured_mode == "self":
            return self._receiver_authorizer_signer
        return self._refund_authorizer_signer

    def get_voucher_store_mode(self) -> VoucherStoreMode:
        return self._configured_mode

    def is_facilitator_managed_voucher_store(self, network: Network | None = None) -> bool:
        """Whether this scheme was constructed with ``voucher_store_mode="facilitator"``.

        ``network`` is accepted for API parity; the mode is instance-wide.
        """
        return self._configured_mode == "facilitator"

    def register_money_parser(self, parser: MoneyParser) -> BatchSettlementEvmScheme:
        self._money_parsers.append(parser)
        return self

    def get_asset_decimals(self, asset: str, network: Network) -> int | None:
        found = find_default_asset(asset, str(network))
        return found["decimals"] if found is not None else None

    # --- request context ---------------------------------------------------------------

    def merge_request_context(
        self,
        payload: PaymentPayload,
        *,
        ttl_ms: int | None = None,
        **updates: Any,
    ) -> None:
        """Merge batch-settlement state into the current request context.

        Each keyword overwrites the matching :class:`BatchSettlementRequestContext` field.
        ``ttl_ms`` sets the lifetime of a new entry; merges keep the existing expiry.
        """
        unknown = set(updates) - _REQUEST_CONTEXT_FIELDS
        if unknown:
            raise TypeError(f"unknown request context fields: {sorted(unknown)}")
        now = _now_ms()
        key = id(payload)
        with self._request_lock:
            self._prune_expired_locked(now)
            entry = self._request_contexts.get(key)
            if entry is None or entry.payload is not payload:
                entry = _RequestContextEntry(
                    payload=payload,
                    context=BatchSettlementRequestContext(),
                    expires_at=now
                    + (ttl_ms if ttl_ms is not None else request_context_ttl_ms(None)),
                )
                self._request_contexts[key] = entry
            for name, value in updates.items():
                setattr(entry.context, name, value)

    def read_request_context(self, payload: PaymentPayload) -> BatchSettlementRequestContext | None:
        """Read batch-settlement state for the current request without clearing it."""
        with self._request_lock:
            entry = self._live_entry_locked(payload, _now_ms())
            return entry.context if entry else None

    def take_request_context(self, payload: PaymentPayload) -> BatchSettlementRequestContext | None:
        """Read and clear batch-settlement state for the current request."""
        with self._request_lock:
            entry = self._live_entry_locked(payload, _now_ms())
            if entry is not None:
                del self._request_contexts[id(payload)]
            return entry.context if entry else None

    def _live_entry_locked(self, payload: PaymentPayload, now: int) -> _RequestContextEntry | None:
        key = id(payload)
        entry = self._request_contexts.get(key)
        if entry is None or entry.payload is not payload:
            return None
        if now >= entry.expires_at:
            del self._request_contexts[key]
            return None
        return entry

    def _prune_expired_locked(self, now: int) -> None:
        expired = [k for k, e in self._request_contexts.items() if now >= e.expires_at]
        for k in expired:
            del self._request_contexts[k]

    def remember_channel_snapshot(self, payload: PaymentPayload, channel: Channel) -> None:
        self.merge_request_context(payload, channel_id=channel.channel_id, channel_snapshot=channel)

    def take_channel_snapshot(self, payload: PaymentPayload) -> Channel | None:
        ctx = self.take_request_context(payload)
        return ctx.channel_snapshot if ctx else None

    def release_pending_request(self, payload: PaymentPayload) -> None:
        """Release this request's admission lock without touching a newer holder or
        deleting the request-context entry."""
        ctx = self.read_request_context(payload)
        if not ctx or not ctx.reservation_committed or not ctx.channel_id or not ctx.pending_id:
            return
        if self._lock_storage is not None:
            try:
                self._lock_storage.release(ctx.channel_id, ctx.pending_id)
            except Exception as err:
                rethrow_lock_implementation_error(err)
                # Lock-store I/O loss is optimistic: the charge CAS still serializes commits.
        self.merge_request_context(payload, reservation_committed=False)

    def clear_pending_request(self, payload: PaymentPayload) -> None:
        """Release this request's admission lock, then delete the request-context entry."""
        self.release_pending_request(payload)
        self.take_request_context(payload)

    # --- SchemeNetworkServer -------------------------------------------------------------

    def parse_price(self, price: Price, network: Network) -> AssetAmount:
        if isinstance(price, dict) and "amount" in price:
            if not price.get("asset"):
                raise ValueError(f"Asset address required for AssetAmount on {network}")
            return AssetAmount(
                amount=price["amount"],
                asset=price["asset"],
                extra=price.get("extra", {}),
            )
        if isinstance(price, AssetAmount):
            if not price.asset:
                raise ValueError(f"Asset address required for AssetAmount on {network}")
            return price

        parsed = parse_money(price)
        decimal_amount = parsed["amount"]
        symbol = parsed.get("symbol")
        for parser in self._money_parsers:
            result = parser(decimal_amount, str(network))
            if result is not None:
                return result
        return self._default_money_conversion(decimal_amount, str(network), symbol)

    def enhance_payment_requirements(
        self,
        requirements: PaymentRequirements,
        supported_kind: SupportedKind,
        _extension_keys: list[str],
    ) -> PaymentRequirements:
        if not requirements.asset:
            requirements.asset = get_default_asset(str(requirements.network))["asset"]

        try:
            asset_info = get_asset_info(str(requirements.network), requirements.asset)
        except ValueError:
            asset_info = None

        if "." in requirements.amount:
            if asset_info is None:
                raise ValueError(
                    f"Token {requirements.asset} is not a registered asset for "
                    f"network {requirements.network}; provide amount in atomic units"
                )
            requirements.amount = str(parse_amount(requirements.amount, asset_info["decimals"]))

        supported_extra = supported_kind.extra if isinstance(supported_kind.extra, dict) else {}
        managers = advertised_voucher_managers(supported_extra)
        extra = dict(requirements.extra or {})

        if self._configured_mode == "facilitator":
            if "facilitator" not in managers:
                raise ValueError(
                    "Facilitator-managed mode requires advertised extra.voucherManager to "
                    'include "facilitator"'
                )
            advertised_authorizer = supported_extra.get("receiverAuthorizer")
            if not _is_non_zero_address(advertised_authorizer):
                raise ValueError(
                    "Payment requirements must include a non-zero extra.receiverAuthorizer"
                )
            advertised_delay = supported_extra.get("withdrawDelay")
            if not isinstance(advertised_delay, int) or isinstance(advertised_delay, bool):
                raise ValueError("Facilitator-managed mode requires advertised extra.withdrawDelay")
            # extra.refundAuthorizer is set only for a server-owned refund key. Otherwise the
            # 402 omits it and refunds rely on the facilitator's delegatedRefund.
            if (
                self._refund_authorizer_signer is None
                and supported_extra.get("delegatedRefund") is not True
            ):
                raise ValueError(_REFUND_CONSENT_UNAVAILABLE)
            extra.pop("refundAuthorizer", None)
            extra["receiverAuthorizer"] = to_checksum_address(advertised_authorizer)
            extra["withdrawDelay"] = advertised_delay
            extra["voucherManager"] = "facilitator"
            if self._refund_authorizer_signer is not None:
                extra["refundAuthorizer"] = to_checksum_address(
                    self._refund_authorizer_signer.address
                )
        else:
            if "server" not in managers:
                raise ValueError(
                    'Self-managed mode requires advertised extra.voucherManager to include "server"'
                )
            receiver_authorizer = None
            if self._receiver_authorizer_signer is not None:
                receiver_authorizer = self._receiver_authorizer_signer.address
            elif isinstance(supported_extra.get("receiverAuthorizer"), str):
                receiver_authorizer = supported_extra["receiverAuthorizer"]
            if not _is_non_zero_address(receiver_authorizer):
                raise ValueError(
                    "Payment requirements must include a non-zero extra.receiverAuthorizer"
                )
            extra["receiverAuthorizer"] = to_checksum_address(receiver_authorizer)
            extra["withdrawDelay"] = self._withdraw_delay

        if asset_info is not None:
            extra.setdefault("name", asset_info["name"])
            extra.setdefault("version", asset_info["version"])
            atm = asset_info.get("asset_transfer_method")
            if "assetTransferMethod" not in extra and atm:
                extra["assetTransferMethod"] = atm

        extra["minDeposit"] = self.resolve_min_deposit_hint(requirements)

        requirements.extra = extra
        return requirements

    def resolve_min_deposit_hint(self, payment_requirements: PaymentRequirements) -> str:
        """Resolve the ``extra.minDeposit`` hint written on every 402."""
        amount = int(payment_requirements.amount)
        extra = payment_requirements.extra or {}
        route_override = extra.get("minDeposit")

        configured_min: int | None = None
        if isinstance(route_override, str):
            if _DIGITS.fullmatch(route_override):
                configured_min = self._parse_atomic_min_deposit(route_override)
            else:
                configured_min = self._resolve_route_money_min_deposit(
                    route_override, payment_requirements
                )

        if configured_min is None:
            return str(amount * DEFAULT_SERVER_MIN_DEPOSIT_MULTIPLIER)

        return str(amount if amount > configured_min else configured_min)

    def _resolve_route_money_min_deposit(self, money: str, requirement: PaymentRequirements) -> int:
        """Convert a route-level Money ``extra.minDeposit`` override to atomic units."""
        default_asset = find_default_asset(requirement.asset, str(requirement.network))
        if not default_asset:
            raise ValueError(
                "extra.minDeposit money values are only supported for default assets; "
                f"use an integer atomic string for {requirement.asset} on {requirement.network}."
            )

        parsed = parse_money(money)
        return self._parse_atomic_min_deposit(
            convert_to_token_amount(parsed["amount"], default_asset["decimals"])
        )

    def _parse_atomic_min_deposit(self, amount: str) -> int:
        """Validate and normalize an atomic min deposit amount."""
        if not _DIGITS.fullmatch(amount):
            raise ValueError("minDeposit must resolve to a positive integer")
        value = int(amount)
        if value <= 0:
            raise ValueError("minDeposit must resolve to a positive integer")
        return value

    def validate_facilitator_support(
        self,
        network: Network,
        supported_kind: SupportedKind,
        _facilitator_extensions: list[str],
    ) -> str | None:
        """Reject startup when the facilitator cannot serve this scheme's voucher-store mode.

        Returns:
            A problem message when the configuration cannot work, or None when valid.
        """
        extra = supported_kind.extra if isinstance(supported_kind.extra, dict) else {}
        has_valid_authorizer = _is_non_zero_address(extra.get("receiverAuthorizer"))
        managers = advertised_voucher_managers(extra)

        if self._configured_mode == "facilitator":
            if "facilitator" not in managers:
                return (
                    'voucher_store_mode "facilitator" is configured but the facilitator does not '
                    f'advertise voucherManager "facilitator" on {network}.'
                )
            if not has_valid_authorizer:
                return (
                    "voucherStore mode requires a non-zero advertised receiverAuthorizer on "
                    f"{network}."
                )
            delay = extra.get("withdrawDelay")
            if (
                not isinstance(delay, int)
                or isinstance(delay, bool)
                or delay < MIN_WITHDRAW_DELAY
                or delay > MAX_WITHDRAW_DELAY
            ):
                return (
                    f"voucherStore mode requires an in-range advertised withdrawDelay on {network}."
                )
            if self._refund_authorizer_signer is None and extra.get("delegatedRefund") is not True:
                return (
                    "no refund_authorizer_signer is configured and the facilitator does not "
                    f"advertise delegatedRefund: true on {network}. Configure a "
                    "refund_authorizer_signer or use a facilitator that advertises "
                    "delegatedRefund: true."
                )
            return None

        if "server" not in managers:
            return (
                f'the facilitator advertises voucherManager without "server" on {network}, '
                "so a self-managed server cannot use it."
            )
        if self._receiver_authorizer_signer is not None:
            return None
        if not has_valid_authorizer:
            return (
                "no receiver_authorizer_signer is configured and the facilitator does not "
                f"advertise a receiverAuthorizer on {network}. Configure a "
                "receiver_authorizer_signer or use a facilitator that advertises one."
            )
        # Delegated receiverAuthorizer: refunds rely on the facilitator honoring unsigned
        # caller-identity refunds. An absent field is a legacy facilitator and passes.
        if extra.get("delegatedRefund") is False:
            return (
                f"the facilitator explicitly advertises delegatedRefund: false on {network}, so "
                "refunds on channels with a delegated receiverAuthorizer cannot work. Configure "
                "a receiver_authorizer_signer or use a facilitator that supports delegated "
                "refunds."
            )
        return None

    def _default_money_conversion(
        self, amount: str, network: str, symbol: str | None = None
    ) -> AssetAmount:
        asset = get_default_asset(network, symbol)
        token_amount = convert_to_token_amount(amount, asset["decimals"])
        atm = asset.get("asset_transfer_method")
        extra: dict[str, Any] = {"name": asset["name"], "version": asset["version"]}
        if atm:
            extra["assetTransferMethod"] = atm
        return AssetAmount(amount=str(token_amount), asset=asset["asset"], extra=extra)

    # --- lifecycle hooks -------------------------------------------------------------

    def _handlers_for(
        self, requirements: PaymentRequirements | None
    ) -> _VoucherStoreHandlers | None:
        """Handlers when the requirements' ``voucherManager`` matches this scheme's mode."""
        extra = requirements.extra if requirements is not None else None
        if voucher_store_mode(extra) != self._configured_mode:
            return None
        return _HANDLERS[self._configured_mode]

    def before_verify(self, context: VerifyContext) -> AbortResult | SkipVerifyResult | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is None:
            return _mode_mismatch()
        return handlers.before_verify(self, context)

    def after_verify(self, context: VerifyResultContext) -> AbortResult | SkipHandlerResult | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is None:
            return _mode_mismatch()
        return handlers.after_verify(self, context)

    def on_verify_failure(self, context: VerifyFailureContext) -> RecoveredVerifyResult | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is not None:
            handlers.verify_failure(self, context)
        return None

    def on_verified_payment_canceled(self, context: VerifiedPaymentCanceledContext) -> None:
        handlers = self._handlers_for(context.requirements)
        if handlers is not None:
            handlers.verified_payment_canceled(self, context)

    def before_settle(self, context: SettleContext) -> AbortResult | SkipSettleResult | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is None:
            return _mode_mismatch()
        return handlers.before_settle(self, context)

    def after_settle(self, context: SettleResultContext) -> None:
        handlers = self._handlers_for(context.requirements)
        if handlers is not None:
            handlers.after_settle(self, context)

    def on_settle_failure(self, context: SettleFailureContext) -> RecoveredSettleResult | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is not None:
            handlers.settle_failure(self, context)
        return None

    def settle_on_cancel(
        self, context: VerifiedPaymentCanceledContext
    ) -> PaymentRequirements | None:
        """Managed cancel: settle so the facilitator can drop the admission lock.

        Enrichment stamps ``cancel: True``; the facilitator must not charge, deposit, or
        refund. Self-managed cleanup stays on ``on_verified_payment_canceled``.
        """
        if self._configured_mode == "facilitator":
            return managed.handle_managed_settle_on_cancel(self, context)
        return None

    def enrich_payment_required_response(
        self, context: SchemePaymentRequiredContext
    ) -> list[PaymentRequirements] | None:
        if (
            context.payment_payload is not None
            and self._handlers_for(context.payment_payload.accepted) is None
        ):
            return None
        return _HANDLERS[self._configured_mode].enrich_payment_required_response(self, context)

    def enrich_settlement_payload(self, context: SettleContext) -> dict[str, Any] | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is None:
            raise ValueError(ERR_VOUCHER_STORE_MODE_MISMATCH)
        return handlers.enrich_settlement_payload(self, context)

    def enrich_settlement_response(self, context: SettleResultContext) -> dict[str, Any] | None:
        handlers = self._handlers_for(context.requirements)
        if handlers is None:
            return None
        return handlers.enrich_settlement_response(self, context)

    # --- channel managers ------------------------------------------------------------

    def create_channel_manager(
        self,
        facilitator: Any,
        network: Network,
    ) -> BatchSettlementChannelManager:
        """Create an async `BatchSettlementChannelManager` for this scheme."""
        settle_method = getattr(facilitator, "settle", None)
        if settle_method is not None and not inspect.iscoroutinefunction(settle_method):
            raise TypeError(
                "create_channel_manager requires an async facilitator client "
                f"(got {type(facilitator).__name__} with sync settle). "
                "Use create_channel_manager_sync with a sync facilitator client."
            )

        token = get_default_asset(str(network))["asset"]
        if not token:
            raise ValueError(f"No default asset configured for network {network}")
        return BatchSettlementChannelManager(
            ChannelManagerConfig(
                scheme=self,
                facilitator=facilitator,
                receiver=self._receiver_address,
                token=token,
                network=str(network),
            )
        )

    def create_channel_manager_sync(
        self,
        facilitator: Any,
        network: Network,
    ) -> BatchSettlementChannelManagerSync:
        """Create a sync `BatchSettlementChannelManagerSync` for this scheme."""
        settle_method = getattr(facilitator, "settle", None)
        if settle_method is not None and inspect.iscoroutinefunction(settle_method):
            raise TypeError(
                "create_channel_manager_sync requires a sync facilitator client "
                f"(got {type(facilitator).__name__} with async settle). "
                "Use create_channel_manager with an async facilitator client."
            )

        token = get_default_asset(str(network))["asset"]
        if not token:
            raise ValueError(f"No default asset configured for network {network}")
        return BatchSettlementChannelManagerSync(
            ChannelManagerConfigSync(
                scheme=self,
                facilitator=facilitator,
                receiver=self._receiver_address,
                token=token,
                network=str(network),
            )
        )


__all__ = [
    "BatchSettlementEvmScheme",
    "BatchSettlementEvmSchemeServerConfig",
    "BatchSettlementRequestContext",
    "VoucherStoreMode",
]
