"""Delegated caller-identity checks for the batch-settlement facilitator."""

from __future__ import annotations

import logging
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from enum import Enum

try:
    from eth_utils import is_address, is_same_address, keccak
except ImportError as e:
    raise ImportError(
        "EVM mechanism requires ethereum packages. Install with: pip install x402[evm]"
    ) from e

from .....interfaces import FacilitatorContext
from .....schemas import PaymentPayload, PaymentRequirements, SettleResponse
from ...constants import ERR_SETTLEMENT_PENDING
from ..errors import (
    ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
    ERR_RECEIPT_LOGS_UNAVAILABLE,
    ERR_VOUCHER_STORE_UNAVAILABLE,
)
from ..storage.delegated_auth import (
    DelegatedAuthBatchGetter,
    DelegatedAuthBinding,
    DelegatedAuthIdentityConflictError,
    DelegatedAuthStore,
)
from ..types import AuthorizerSigner, ChannelConfig, DepositPayload

logger = logging.getLogger(__name__)

MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS = 16


class DelegatedSettleStep(str, Enum):
    """Facilitator step that requests a caller identity."""

    DEPOSIT = "deposit"
    REFUND = "refund"
    VERIFY = "verify"
    VOUCHER = "voucher"
    CLAIM = "claim"


@dataclass(frozen=True)
class DelegatedSettleContext:
    """Context passed to :data:`ResolveCallerIdentity`."""

    step: DelegatedSettleStep
    channel_id: str
    network: str
    payer: str
    amount: str
    payload: PaymentPayload
    requirements: PaymentRequirements
    facilitator_context: FacilitatorContext | None = None


ResolveCallerIdentity = Callable[[DelegatedSettleContext], str]
"""Resolves a stable caller identity for a delegated verify or settle request.

Raising or returning an empty identity means the caller could not be authenticated.
"""

OnDelegatedAuthStorageError = Callable[[Exception, str, str], None]
"""Called with ``(error, network, channel_id)`` when reverting a binding fails."""


@dataclass
class DelegatedDepositBinding:
    """Caller identity bound before a deposit is broadcast."""

    store: DelegatedAuthStore
    caller_identity: str
    on_storage_error: OnDelegatedAuthStorageError | None = None


def failed_settle_response(
    error_reason: str, error_message: str, network: str, payer: str
) -> SettleResponse:
    """Build the failed settle response for a delegated-auth rejection."""
    return SettleResponse(
        success=False,
        error_reason=error_reason,
        error_message=error_message,
        transaction="",
        network=network,
        payer=payer,
    )


def uses_delegated_authorizer(
    authorizer_signer: AuthorizerSigner | None, config: ChannelConfig
) -> bool:
    """Whether the channel delegates ``receiverAuthorizer`` to this facilitator's signer."""
    if (
        authorizer_signer is None
        or not is_address(config.receiver_authorizer)
        or not is_address(authorizer_signer.address)
    ):
        return False
    return is_same_address(config.receiver_authorizer, authorizer_signer.address)


def resolve_delegated_caller(
    resolve: ResolveCallerIdentity,
    dctx: DelegatedSettleContext,
    require_identity: bool,
) -> tuple[str, str | None]:
    """Resolve a delegated caller identity, failing closed when ``require_identity`` is set.

    Returns:
        ``(identity, error_reason)``. The identity is empty when it could not be resolved and
        ``require_identity`` is false.
    """
    try:
        identity = resolve(dctx)
    except Exception:
        identity = ""
    if identity:
        return identity, None
    if require_identity:
        return "", ERR_DELEGATED_SETTLE_UNAUTHENTICATED
    return "", None


def _validate_delegated_channel_binding(
    binding: DelegatedAuthBinding | None,
    identity: str,
    require_identity: bool,
    require_existing: bool,
) -> str | None:
    if binding is None:
        if require_existing or (require_identity and not identity):
            return ERR_DELEGATED_SETTLE_UNAUTHENTICATED
        return None
    if not identity or binding.caller_identity != identity:
        return ERR_DELEGATED_SETTLE_UNAUTHENTICATED
    return None


def check_delegated_channel_binding_with_status(
    store: DelegatedAuthStore,
    channel_id: str,
    network: str,
    identity: str,
    require_identity: bool,
    require_existing: bool,
) -> tuple[bool, str | None]:
    """Check an identity against the stored channel binding.

    Returns:
        ``(has_binding, error_reason)``. A store failure fails closed with
        ``ERR_VOUCHER_STORE_UNAVAILABLE``.
    """
    try:
        binding = store.get(channel_id, network)
    except Exception:
        return False, ERR_VOUCHER_STORE_UNAVAILABLE
    return binding is not None, _validate_delegated_channel_binding(
        binding, identity, require_identity, require_existing
    )


def check_delegated_channel_binding(
    store: DelegatedAuthStore,
    channel_id: str,
    network: str,
    identity: str,
    require_identity: bool,
    require_existing: bool,
) -> str | None:
    """Like :func:`check_delegated_channel_binding_with_status`, returning only the error."""
    _, error_reason = check_delegated_channel_binding_with_status(
        store, channel_id, network, identity, require_identity, require_existing
    )
    return error_reason


def check_delegated_channel_bindings(
    store: DelegatedAuthStore,
    channel_ids: list[str],
    network: str,
    identity: str,
) -> str | None:
    """Require every channel to be bound to ``identity``.

    Uses ``get_many`` when the store implements it, otherwise bounded-concurrency ``get``
    calls that stop scheduling after the first rejection.
    """
    if not channel_ids:
        return None
    if len(channel_ids) == 1:
        return check_delegated_channel_binding(store, channel_ids[0], network, identity, True, True)

    if isinstance(store, DelegatedAuthBatchGetter):
        try:
            bindings = store.get_many(channel_ids, network)
        except Exception:
            return ERR_VOUCHER_STORE_UNAVAILABLE
        by_lower = {key.lower(): binding for key, binding in bindings.items()}
        for channel_id in channel_ids:
            error_reason = _validate_delegated_channel_binding(
                by_lower.get(channel_id.lower()), identity, True, True
            )
            if error_reason:
                return error_reason
        return None

    workers = min(MAX_CONCURRENT_DELEGATED_BINDING_LOOKUPS, len(channel_ids))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for error_reason in pool.map(
            lambda channel_id: check_delegated_channel_binding(
                store, channel_id, network, identity, True, True
            ),
            channel_ids,
        ):
            if error_reason:
                pool.shutdown(wait=False, cancel_futures=True)
                return error_reason
    return None


def check_delegated_channel_caller_with_status(
    resolve: ResolveCallerIdentity,
    store: DelegatedAuthStore,
    dctx: DelegatedSettleContext,
    require_identity: bool,
    require_existing: bool,
) -> tuple[bool, str | None]:
    """Resolve the caller identity and check it against the stored channel binding.

    Returns:
        ``(has_binding, error_reason)``.
    """
    identity, error_reason = resolve_delegated_caller(
        resolve, dctx, require_identity or require_existing
    )
    if error_reason:
        return False, error_reason
    return check_delegated_channel_binding_with_status(
        store, dctx.channel_id, dctx.network, identity, require_identity, require_existing
    )


def check_delegated_channel_caller(
    resolve: ResolveCallerIdentity,
    store: DelegatedAuthStore,
    dctx: DelegatedSettleContext,
    require_identity: bool,
    require_existing: bool,
) -> str | None:
    """Like :func:`check_delegated_channel_caller_with_status`, returning only the error."""
    _, error_reason = check_delegated_channel_caller_with_status(
        resolve, store, dctx, require_identity, require_existing
    )
    return error_reason


def resolve_deposit_delegated_binding(
    resolve: ResolveCallerIdentity,
    store: DelegatedAuthStore,
    on_storage_error: OnDelegatedAuthStorageError | None,
    payment: PaymentPayload,
    deposit: DepositPayload,
    requirements: PaymentRequirements,
    context: FacilitatorContext | None = None,
) -> DelegatedDepositBinding | SettleResponse:
    """Resolve the delegated deposit caller. An empty identity or a failure fails closed."""
    assert deposit.channel_config is not None and deposit.voucher is not None
    assert deposit.deposit is not None
    network = str(requirements.network)
    payer = deposit.channel_config.payer
    identity, error_reason = resolve_delegated_caller(
        resolve,
        DelegatedSettleContext(
            step=DelegatedSettleStep.DEPOSIT,
            channel_id=deposit.voucher.channel_id,
            network=network,
            payer=payer,
            amount=deposit.deposit.amount,
            payload=payment,
            requirements=requirements,
            facilitator_context=context,
        ),
        True,
    )
    if error_reason:
        return failed_settle_response(
            error_reason, "delegated deposit settle is unauthenticated", network, payer
        )
    return DelegatedDepositBinding(
        store=store, caller_identity=identity, on_storage_error=on_storage_error
    )


def deposit_open_token(cache_key: str) -> str:
    """Token that lets only this deposit authorization revert the binding it created.

    A reconcile call recomputes the same token from the same authorization.
    """
    return "0x" + keccak(text=f"x402-open|{cache_key}").hex()


def bind_delegated_auth_for_deposit(
    binding: DelegatedDepositBinding,
    open_token: str,
    channel_id: str,
    network: str,
    payer: str,
    receiver: str,
) -> bool | SettleResponse:
    """Write the binding before any chain transaction. Conflicts and store errors fail closed.

    Returns:
        Whether this call created the binding, or a failed settle response.
    """
    try:
        return binding.store.bind(
            DelegatedAuthBinding(
                channel_id=channel_id,
                network=network,
                caller_identity=binding.caller_identity,
                receiver=receiver,
                open_token=open_token,
            )
        )
    except DelegatedAuthIdentityConflictError:
        return failed_settle_response(
            ERR_DELEGATED_SETTLE_UNAUTHENTICATED,
            "delegated deposit settle is unauthenticated",
            network,
            payer,
        )
    except Exception as e:
        return failed_settle_response(
            ERR_VOUCHER_STORE_UNAVAILABLE, f"delegated auth bind failed: {e}", network, payer
        )


def revert_delegated_binding(
    binding: DelegatedDepositBinding, channel_id: str, network: str, open_token: str
) -> None:
    """Revert a binding created by a deposit that definitively failed.

    A store failure goes to ``on_storage_error`` (or the log) and never replaces the deposit
    result.
    """
    try:
        binding.store.revert_bind(channel_id, network, open_token)
    except Exception as e:
        if binding.on_storage_error is not None:
            binding.on_storage_error(e, network, channel_id)
            return
        logger.error(
            "batch-settlement: delegated auth store operation failed",
            exc_info=e,
            extra={"network": network, "channel_id": channel_id},
        )


def deposit_may_have_landed(response: SettleResponse) -> bool:
    """Whether a failed deposit may still have landed onchain, so its binding must be kept."""
    if response.error_reason in (ERR_SETTLEMENT_PENDING, ERR_RECEIPT_LOGS_UNAVAILABLE):
        return True
    return "failed to persist for retry" in (response.error_message or "")
